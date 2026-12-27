"""Unit tests for the unified SQLite store and 2-tool Recall MCP (query, request)."""
from __future__ import annotations

import asyncio
import json
from pathlib import Path

from browser_recall.mcp_tools import RecallService, json_outline, reduce_html
from browser_recall.store import Store


def test_store_dedupe_and_static_filter(tmp_path: Path):
    st = Store(tmp_path / "c.db")
    ids = st.requests([
        {"url": "http://a.test/api/x", "method": "GET", "kind": "fetch", "status": 200, "resp": "ok"},
        {"url": "http://a.test/api/x", "method": "GET", "kind": "fetch", "status": 200, "resp": "ok"},
        {"url": "http://a.test/api/x", "method": "POST", "kind": "fetch", "status": 200, "body": "a=1", "resp": "ok"},
        {"url": "http://a.test/api/x", "method": "POST", "kind": "fetch", "status": 200, "body": "a=1", "resp": "ok"},
        {"url": "http://a.test/bundle.js", "method": "GET", "kind": "fetch", "status": 200, "resp": "js"},
    ])
    assert len(ids) == 4
    assert ids[0] == ids[1]  # identical user GET folds
    assert ids[2] != ids[3]  # writes never fold
    assert st.db.execute("SELECT count FROM requests WHERE id = ?", (ids[0],)).fetchone()[0] == 2


def test_mcp_query_readonly_and_json_schema_offload(tmp_path: Path):
    st = Store(tmp_path / "c.db")
    big = json.dumps({"meta": {"total": 200}, "items": [{"id": i, "name": f"Item {i}"} for i in range(200)]})
    ids = st.requests([{"url": "http://a.test/api/items", "method": "GET", "kind": "fetch", "status": 200, "resp_type": "application/json", "resp": big}])

    async def fake_http(method, url, headers, body):
        return {"request_id": 99, "status": 200, "final_url": url, "resp_type": "application/json", "resp_headers": {}, "body": big}

    svc = RecallService(st, fake_http, cache_dir=tmp_path / "cache", display_cache_prefix=".recall_cache")
    for bad in ("DELETE FROM requests", "UPDATE requests SET status=0", "INSERT INTO requests(t) VALUES(1)"):
        assert asyncio.run(svc.query(bad)).startswith("error:")
    out = asyncio.run(svc.query(f"SELECT resp_body FROM requests WHERE id = {ids[0]}"))
    assert "json_schema:" in out and "saved_to: .recall_cache/" in out
    req_out = asyncio.run(svc.request("GET", "http://a.test/api/items", headers={"Cookie": "a=1"}))
    assert "request_id: 99" in req_out and "dropped_browser_headers: Cookie" in req_out and "json_schema:" in req_out


def test_html_reducer_preserves_forms_hidden_and_csrf():
    html = '''<html><head><title>Edit</title><meta name="csrf-token" content="T123"></head>
    <body><form method="post" action="/save"><input type="hidden" name="rev" value="7">
    <select name="role"><option value="u">User</option><option value="a" selected>Admin</option></select></form></body></html>'''
    out = reduce_html(html)
    assert "csrf: csrf-token=T123" in out and 'hidden name="rev" [7]' in out and "*a (Admin)" in out


def test_settings_endpoint_key_isolation_and_providers(tmp_path: Path, monkeypatch):
    import providers

    monkeypatch.setenv("OPENAI_API_KEY", "sk-test-openai")
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-ant-test")
    monkeypatch.setenv("MISTRAL_API_KEY", "sk-mistral-test")
    monkeypatch.delenv("RECALL_BASE_URL", raising=False)

    st = providers.Settings(tmp_path / "settings.json")
    assert st.selected["provider"] == "openai"
    assert st.endpoint("openai")["key_source"] == "env"
    assert st.endpoint("anthropic")["key_source"] == "env"
    assert st.endpoint("api")["base_url"] == "https://api.mistral.ai/v1"
    assert st.endpoint("api")["api_key"] == "sk-mistral-test"

    # Changing api base_url to another host must not leak MISTRAL_API_KEY
    st.set_endpoint("api", "https://openrouter.ai/api/v1", None, "openai/gpt-4o-mini")
    assert st.endpoint("api")["api_key"] == ""
    assert st.endpoint("api")["key_source"] == ""

    # make_client selects native adapters for OpenAI GPT-5+ and Anthropic
    st.select("openai", "gpt-5.4-mini")
    cli, mod, _ = providers.make_client(st)
    assert isinstance(cli, providers.OpenAIResponsesClient) and mod == "gpt-5.4-mini"

    st.select("anthropic", "claude-sonnet-5-5")
    cli, mod, _ = providers.make_client(st)
    assert isinstance(cli, providers.AnthropicMessagesClient) and mod == "claude-sonnet-5-5"


def test_anthropic_client_message_translation(monkeypatch):
    import providers

    captured = {}

    class FakeResp:
        status_code = 200
        def json(self):
            return {
                "content": [
                    {"type": "text", "text": "Checking."},
                    {"type": "tool_use", "id": "toolu_1", "name": "recall_query", "input": {"sql": "SELECT 1"}},
                ],
                "usage": {"input_tokens": 120, "output_tokens": 30},
            }

    class FakeAsyncClient:
        def __init__(self, **kw): pass
        async def __aenter__(self): return self
        async def __aexit__(self, *a): pass
        async def post(self, url, headers=None, json=None):
            captured["url"] = url
            captured["headers"] = headers
            captured["json"] = json
            return FakeResp()

    monkeypatch.setattr(providers.httpx, "AsyncClient", FakeAsyncClient)
    cli = providers.AnthropicMessagesClient("https://api.anthropic.com", "sk-ant-key")
    msgs = [
        {"role": "system", "content": "Be concise."},
        {"role": "user", "content": "Run two tools."},
        {"role": "assistant", "content": "Calling.", "tool_calls": [
            {"id": "tc1", "type": "function", "function": {"name": "t1", "arguments": '{"a": 1}'}},
            {"id": "tc2", "type": "function", "function": {"name": "t2", "arguments": '{"b": 2}'}},
        ]},
        {"role": "tool", "tool_call_id": "tc1", "content": "r1"},
        {"role": "tool", "tool_call_id": "tc2", "content": "r2"},
    ]
    tools = [{"type": "function", "function": {"name": "recall_query", "description": "SQL", "parameters": {"type": "object", "properties": {"sql": {"type": "string"}}}}}]
    res = asyncio.run(cli.chat.completions.create(model="claude-sonnet-5-5", messages=msgs, tools=tools))
    assert captured["url"] == "https://api.anthropic.com/v1/messages"
    # Consecutive tool results must merge into a single user message for Anthropic API
    ant_msgs = captured["json"]["messages"]
    assert len(ant_msgs) == 3 and ant_msgs[2]["role"] == "user" and len(ant_msgs[2]["content"]) == 2
    assert ant_msgs[2]["content"][0]["type"] == "tool_result" and ant_msgs[2]["content"][1]["tool_use_id"] == "tc2"
    assert res.choices[0].message.tool_calls[0].function.name == "recall_query"
    assert res.usage.prompt_tokens == 120 and res.usage.completion_tokens == 30


def test_cdp_approval_mode_never_retries_on_cancel_or_stacks(tmp_path: Path, monkeypatch):
    from browser_recall import recorder as cdp_recorder

    st = Store(tmp_path / "c.db")
    rec = cdp_recorder.CDPRecorder(st)

    async def fake_discover(_explicit=None):
        return "ws://127.0.0.1:9222/devtools/browser/test", "Brave (remote debugging, port 9222)", True

    monkeypatch.setattr(cdp_recorder, "_discover_cdp", fake_discover)

    dials = []
    gate = asyncio.Event()

    class FakeConnect:
        def __init__(self, url, **kw):
            dials.append((url, kw))
        async def __aenter__(self):
            if len(dials) == 1:
                raise RuntimeError("server rejected WebSocket connection: HTTP 403")
            await gate.wait()
            raise asyncio.CancelledError()
        async def __aexit__(self, *a):
            pass

    monkeypatch.setattr(cdp_recorder.websockets, "connect", lambda url, **kw: FakeConnect(url, **kw))

    async def run():
        rec.start()
        await asyncio.sleep(0.25)
        # 1. Declined (403) must dial ONCE and stop completely — never auto-retry!
        assert len(dials) == 1
        assert dials[0][1].get("open_timeout") is None
        assert dials[0][1].get("ping_interval") is None
        assert "declined" in rec.hint.lower()

        # 2. Explicit reconnect opens ONE fresh attempt; calling reconnect again while awaiting must NOT stack!
        t = asyncio.create_task(rec.reconnect(timeout=0.15))
        await asyncio.sleep(0.05)
        assert rec._awaiting_approval is True
        await rec.reconnect(timeout=0.05)
        await t
        assert len(dials) == 2

        await rec.stop()

    asyncio.run(run())


def test_store_path_query_string_and_migration_and_delete_journal(tmp_path: Path):
    import sqlite3

    # 1. Fresh store populates path + query_string with DELETE journal (zero -wal/-shm files)
    db_path = tmp_path / "ro_test" / "capture.db"
    st = Store(db_path, journal_mode="DELETE", file_mode=0o644)
    st.requests([
        {"url": "http://shop.test/api/orders?status=pending&limit=50", "method": "GET", "kind": "fetch", "status": 200, "resp": '{"ok":1}'},
        {"url": "http://shop.test", "method": "GET", "kind": "document", "status": 200, "resp": "<html>hi</html>"},
    ])
    rows = st.db.execute("SELECT path, query_string FROM requests ORDER BY id").fetchall()
    assert rows == [("/api/orders", "status=pending&limit=50"), ("/", "")]
    assert not Path(str(db_path) + "-wal").exists()
    assert not Path(str(db_path) + "-shm").exists()

    # Verify strictly read-only sqlite3 URI works cleanly under DELETE journal
    ro = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    assert ro.execute("SELECT COUNT(*) FROM requests WHERE path = '/api/orders'").fetchone()[0] == 1
    ro.close()
    st.close()

    # 2. Legacy DB (existing schema without path/query_string) auto-migrates and backfills existing rows
    old_db = tmp_path / "legacy.db"
    c = sqlite3.connect(old_db)
    c.execute(
        "CREATE TABLE requests (id INTEGER PRIMARY KEY, t REAL NOT NULL, origin TEXT, host TEXT, "
        "method TEXT, url TEXT, task_id TEXT, fp TEXT)"
    )
    c.execute("INSERT INTO requests (t, origin, host, method, url) VALUES (1.0, 'https://example.org', 'example.org', 'GET', 'https://example.org/v2/items?page=3')")
    c.commit()
    c.close()

    migrated = Store(old_db)
    assert migrated.db.execute("SELECT path, query_string FROM requests WHERE id = 1").fetchone() == ("/v2/items", "page=3")
    migrated.close()


def test_mcp_blocks_episodes_allows_cte_and_json_each_and_counts(tmp_path: Path):
    st = Store(tmp_path / "c.db")
    st.requests([{"url": "http://a.test/api/x?a=1", "method": "GET", "kind": "fetch", "status": 200, "resp": '[{"id":1},{"id":2}]'}])
    st.episode("t1", "http://a.test", "gpt", {"task": "secret task", "answer": "SECRET_ANS"})

    async def fake_http(method, url, headers, body):
        if "fail" in url:
            return {"request_id": 2, "status": 500, "final_url": url, "resp_type": "text/plain", "resp_headers": {}, "body": "err"}
        return {"request_id": 1, "status": 200, "final_url": url, "resp_type": "application/json", "resp_headers": {}, "body": '{"ok":true}'}

    svc = RecallService(st, fake_http, cache_dir=tmp_path / "cache")

    # episodes table must be denied by authorizer
    ep_res = asyncio.run(svc.query("SELECT * FROM episodes"))
    assert ep_res.startswith("error:") and "SECRET_ANS" not in ep_res

    # CTE + json_each must remain allowed
    cte_res = asyncio.run(svc.query(
        "WITH r AS (SELECT resp_body FROM requests WHERE path = '/api/x') "
        "SELECT json_extract(je.value, '$.id') AS item_id FROM r, json_each(r.resp_body) je"
    ))
    assert not cte_res.startswith("error:") and "[1]" in cte_res and "[2]" in cte_res

    # request counters track successes & failures accurately
    assert not asyncio.run(svc.request("GET", "http://a.test/api/ok")).startswith("error:")
    asyncio.run(svc.request("GET", "http://a.test/api/fail"))
    assert svc.n_requests == 2 and svc.n_request_failures == 1 and svc.n_queries == 2
    st.close()


def test_bridge_context_window_trimming():
    import server as bridge_server

    capped = bridge_server._cap_tool_result("x" * 20000, limit=16000)
    assert len(capped) < 16200 and "output cut to fit the context window" in capped

    msgs = [
        {"role": "system", "content": "sys"},
        {"role": "user", "content": "task"},
        {"role": "tool", "tool_call_id": "1", "content": "request_id: 10\n" + ("A" * 1000)},
        {"role": "tool", "tool_call_id": "2", "content": "columns: [\"id\"]\n" + ("B" * 1000)},
        {"role": "tool", "tool_call_id": "3", "content": "plain output " + ("C" * 1000)},
        {"role": "tool", "tool_call_id": "4", "content": "newest_1 " + ("D" * 1000)},
        {"role": "tool", "tool_call_id": "5", "content": "newest_2 " + ("E" * 1000)},
    ]
    trimmed = bridge_server._trim_context_messages(msgs, max_chars=2600, keep_results=2)
    assert trimmed[2]["content"] == "request_id: 10 [older tool output removed to fit the context window]"
    assert trimmed[3]["content"] == 'columns: ["id"] [older tool output removed to fit the context window]'
    assert trimmed[4]["content"] == "[older tool output removed to fit the context window]"
    # Newest 2 tool results stay intact
    assert "D" * 1000 in trimmed[5]["content"]
    assert "E" * 1000 in trimmed[6]["content"]


def test_streaming_video_filter_and_incognito_toggle(tmp_path: Path):
    import providers as bridge_providers
    from browser_recall.recorder import CDPRecorder

    # 1. Streaming video manifests/segments are filtered alongside .mp4/.webm
    st = Store(tmp_path / "vid.db")
    st.requests([
        {"url": "https://cdn.example/video/playlist.m3u8?tok=1", "method": "GET", "kind": "fetch", "status": 200, "resp": "#EXTM3U"},
        {"url": "https://cdn.example/video/seg01.m4s", "method": "GET", "kind": "fetch", "status": 200, "resp": "bin"},
        {"url": "https://cdn.example/video/seg01.ts", "method": "GET", "kind": "xhr", "status": 200, "resp": "bin"},
        {"url": "https://cdn.example/video/manifest.mpd", "method": "GET", "kind": "fetch", "status": 200, "resp": "<MPD/>"},
        {"url": "https://api.example/v1/video/meta", "method": "GET", "kind": "fetch", "status": 200, "resp": '{"title":"Demo"}'},
    ])
    urls = [r[0] for r in st.db.execute("SELECT url FROM requests").fetchall()]
    assert urls == ["https://api.example/v1/video/meta"]

    # 2. Settings persists record_incognito (default False)
    s_path = tmp_path / "settings.json"
    s1 = bridge_providers.Settings(s_path)
    assert s1.record_incognito is False
    assert s1.set_record_incognito(True) is True
    assert bridge_providers.Settings(s_path).record_incognito is True

    # 3. CDPRecorder skips incognito contexts when False, attaches when True, detaches when turned back False
    rec = CDPRecorder(st, record_incognito=False)
    rec.connected = True
    rec.ws = object()  # non-None sentinel
    calls: list[tuple[str, dict | None]] = []

    async def fake_send(method: str, params: dict | None = None, *, session_id: str | None = None, timeout: float = 15.0):
        calls.append((method, params))
        if method == "Target.getBrowserContexts":
            return {"browserContextIds": ["INCOG-CTX"]}
        if method == "Target.getTargets":
            return {
                "targetInfos": [
                    {"targetId": "T-NORM", "type": "page", "url": "https://example.com", "title": "Norm", "browserContextId": "DEFAULT-CTX"},
                    {"targetId": "T-INCOG", "type": "page", "url": "https://secret.example", "title": "Secret", "browserContextId": "INCOG-CTX"},
                ]
            }
        if method == "Target.attachToTarget":
            tid = (params or {}).get("targetId")
            return {"sessionId": f"S-{tid}"}
        return {}

    rec.send = fake_send  # type: ignore[method-assign]
    asyncio.run(rec._bootstrap())
    assert set(rec._targets.keys()) == {"T-NORM"}
    assert rec.status()["record_incognito"] is False

    # Turn ON -> attaches incognito tab
    st_on = asyncio.run(rec.set_record_incognito(True))
    assert st_on["record_incognito"] is True
    assert set(rec._targets.keys()) == {"T-NORM", "T-INCOG"}

    # Turn OFF -> detaches incognito tab while keeping normal tab attached
    st_off = asyncio.run(rec.set_record_incognito(False))
    assert st_off["record_incognito"] is False
    assert set(rec._targets.keys()) == {"T-NORM"}
    assert any(m == "Target.detachFromTarget" and p == {"sessionId": "S-T-INCOG"} for m, p in calls)
    st.close()


def test_store_timeline_and_all_cookies(tmp_path: Path):
    st = Store(tmp_path / "tl.db")
    st.requests([
        {"t": 1000.0, "url": "https://x.com/home", "method": "GET", "kind": "document", "status": 200, "resp": "<html>x</html>"},
        {"t": 1010.0, "url": "https://jobs.example.com/apply", "method": "POST", "kind": "fetch", "status": 201, "resp": '{"ok":true}'},
        {"t": 1020.0, "url": "https://x.com/api/notifications", "method": "GET", "kind": "fetch", "status": 200, "resp": "[]"},
    ])
    st.events([
        {"t": 1005.0, "type": "click", "url": "https://x.com/home", "target": "Apply Now"},
        {"t": 1015.0, "type": "navigate", "url": "https://jobs.example.com/thanks", "target": "Thanks"},
    ])
    st.cookies([
        {"domain": ".x.com", "name": "auth_token", "path": "/", "value": "tok1", "httpOnly": True, "secure": True},
        {"domain": "jobs.example.com", "name": "session", "path": "/", "value": "s2"},
    ])

    tl = st.timeline()
    assert [r["host"] for r in tl["requests"]] == ["x.com", "jobs.example.com", "x.com"]
    assert [e["host"] for e in tl["events"]] == ["jobs.example.com", "x.com"]

    tl_since = st.timeline(since=1008.0)
    assert len(tl_since["requests"]) == 2
    assert len(tl_since["events"]) == 1

    tl_host = st.timeline(host="jobs.example.com")
    assert all(r["host"] == "jobs.example.com" for r in tl_host["requests"])
    assert all(e["host"] == "jobs.example.com" for e in tl_host["events"])

    tl_search = st.timeline(search="apply")
    assert len(tl_search["requests"]) == 1 and tl_search["requests"][0]["path"] == "/apply"
    assert len(tl_search["events"]) == 1 and tl_search["events"][0]["target"] == "Apply Now"

    # Pagination (desc + asc, has_more flags, offsets)
    p1 = st.timeline(req_limit=2, req_offset=0, event_limit=1, event_offset=0, order="desc")
    assert len(p1["requests"]) == 2 and p1["has_more_requests"] is True
    assert len(p1["events"]) == 1 and p1["has_more_events"] is True and p1["has_more"] is True
    p2 = st.timeline(req_limit=2, req_offset=2, event_limit=1, event_offset=1, order="desc")
    assert len(p2["requests"]) == 1 and p2["has_more_requests"] is False
    assert len(p2["events"]) == 1 and p2["has_more_events"] is False and p2["has_more"] is False
    p_asc = st.timeline(req_limit=2, req_offset=0, event_limit=0, order="asc")
    assert [r["t"] for r in p_asc["requests"]] == [1000.0, 1010.0] and p_asc["has_more_requests"] is True

    all_cks = st.all_cookies()
    assert len(all_cks) == 2
    assert len(st.all_cookies(host="jobs.example.com")) == 1
    assert len(st.all_cookies(search="auth_token")) == 1
    st.close()


def test_server_multiturn_followup_memory_and_fallback(tmp_path: Path, monkeypatch):
    import types
    import providers
    import server as bridge_server

    seen_messages: list[list[dict]] = []

    class FakeCompletions:
        async def create(self, **kw):
            seen_messages.append([dict(m) for m in kw["messages"]])
            turn_n = len(seen_messages)
            msg = types.SimpleNamespace(content=f"Answer #{turn_n}", tool_calls=None)
            usage = types.SimpleNamespace(prompt_tokens=10, completion_tokens=5)
            return types.SimpleNamespace(choices=[types.SimpleNamespace(message=msg)], usage=usage)

    fake_client = types.SimpleNamespace(chat=types.SimpleNamespace(completions=FakeCompletions()))
    monkeypatch.setattr(providers, "make_client", lambda _settings: (fake_client, "fake-model", "Fake Model"))

    class FakeConn:
        def __init__(self):
            self.task_id = "run1"
            self.events: list[dict] = []
        async def emit(self, kind: str, **fields):
            self.events.append({"kind": kind, **fields})

    st = Store(tmp_path / "mt.db")
    srv = bridge_server.RecallServer(store=st, settings=providers.Settings(tmp_path / "s.json"), cache_dir=tmp_path / "c", start_cdp=False)
    conn = FakeConn()

    # Turn 1 (fresh thread)
    asyncio.run(srv.run_task(conn, "First question?", thread_id="thr1", followup=False))
    assert "thr1" in srv.threads
    assert any(e["kind"] == "answer" and e["text"] == "Answer #1" for e in conn.events)
    assert not any(e["kind"] == "thinking" for e in conn.events)
    assert conn.events[-1]["kind"] == "end"

    # Turn 2 (in-memory follow-up preserves Turn 1 Q & A)
    conn.events.clear()
    asyncio.run(srv.run_task(conn, "Follow-up question?", thread_id="thr1", followup=True))
    assert any(e["kind"] == "answer" and e["text"] == "Answer #2" for e in conn.events)
    turn2_msgs = seen_messages[1]
    assert any(m["role"] == "assistant" and "Answer #1" in m["content"] for m in turn2_msgs)
    assert turn2_msgs[-1]["role"] == "user" and "Follow-up question?" in turn2_msgs[-1]["content"]

    # Turn 3 (fallback via prior_turns after server restart / thread eviction)
    srv.threads.clear()
    conn.events.clear()
    asyncio.run(srv.run_task(
        conn,
        "Third question?",
        thread_id="thr1",
        followup=True,
        prior_turns=[{"question": "First question?", "answer": "Answer #1"}],
    ))
    turn3_msgs = seen_messages[2]
    assert any(m["role"] == "user" and m["content"] == "First question?" for m in turn3_msgs)
    assert any(m["role"] == "assistant" and m["content"] == "Answer #1" for m in turn3_msgs)
    assert "Third question?" in turn3_msgs[-1]["content"]

    # _save_thread strips trailing incomplete tool calls so follow-ups never error
    srv._save_thread("thr_clean", [
        {"role": "system", "content": "sys"},
        {"role": "user", "content": "hi"},
        {"role": "assistant", "content": "ok"},
        {"role": "assistant", "content": "", "tool_calls": [{"id": "tc1", "type": "function", "function": {"name": "bash", "arguments": "{}"}}]},
    ])
    assert srv.threads["thr_clean"][-1] == {"role": "assistant", "content": "ok"}

    # WebSocket `stop` when no task is active still emits `end` to unblock any out-of-sync UI
    from fastapi.testclient import TestClient
    app = bridge_server.create_app(srv)
    with TestClient(app) as tc:
        with tc.websocket_connect("/ws") as ws:
            first = ws.receive_json()
            assert first["type"] == "cdp_status"
            ws.send_json({"type": "stop"})
            ev = ws.receive_json()
            assert ev == {"type": "event", "kind": "end"}
    st.close()


def test_recording_pause_blocks_all_db_writes_and_persists(tmp_path: Path):
    import providers as bridge_providers
    from browser_recall.recorder import CDPRecorder

    # 1. Settings persists recording_paused (default False)
    s_path = tmp_path / "settings.json"
    s1 = bridge_providers.Settings(s_path)
    assert s1.recording_paused is False
    assert s1.set_recording_paused(True) is True
    assert bridge_providers.Settings(s_path).recording_paused is True
    assert bridge_providers.Settings(s_path).set_recording_paused(False) is False

    # 2. CDPRecorder writes zero requests/events/pages/cookies while paused, then resumes automatically
    st = Store(tmp_path / "pause.db")
    rec = CDPRecorder(st)
    rec.connected = True
    rec.ws = object()
    rec._sessions["S1"] = {"targetId": "T1", "url": "https://shop.test/home", "title": "Shop", "last_t": 1.0, "tab_num": 1}

    async def fake_send(method: str, params: dict | None = None, *, session_id: str | None = None, timeout: float = 15.0):
        if method == "Storage.getCookies":
            return {"cookies": [{"domain": "shop.test", "name": "sid", "path": "/", "value": "v1"}]}
        if method == "Network.getResponseBody":
            return {"body": '{"ok":true}', "base64Encoded": False}
        return {}

    rec.send = fake_send  # type: ignore[method-assign]

    async def run():
        rec.set_paused(True)
        assert rec.paused is True
        # Simulate request, DOM event, and cookie sync while paused
        rec._on_req_start("S1", {"requestId": "R1", "type": "Fetch", "request": {"url": "https://shop.test/api/p1", "method": "GET", "headers": {}}})
        assert ("S1", "R1") not in rec._inflight
        rec._on_message({"sessionId": "S1", "method": "Runtime.bindingCalled", "params": {"name": "__recallEv", "payload": json.dumps({"type": "click", "url": "https://shop.test/home", "target": "Buy"})}})
        await rec._sync_cookies(force=True)
        await rec._finish_request("S1", "R1", {"t": 1.0, "tab_id": 1, "tab_url": "", "method": "GET", "url": "https://shop.test/api/p1", "final_url": "https://shop.test/api/p1", "kind": "fetch", "headers": {}, "req_cookies": "", "body": "", "referer": "", "status": 200, "location": "", "resp_headers": {}, "resp_type": "application/json", "resp": ""})

        assert st.stats()["requests"] == 0
        assert st.stats()["events"] == 0
        assert st.stats()["cookies"] == 0

        # Re-enable -> DB writes resume automatically
        rec.set_paused(False)
        await asyncio.sleep(0.05)
        rec._on_req_start("S1", {"requestId": "R2", "type": "Fetch", "request": {"url": "https://shop.test/api/p2", "method": "GET", "headers": {}}})
        assert ("S1", "R2") in rec._inflight
        await rec._finish_request("S1", "R2", rec._inflight.pop(("S1", "R2")))
        rec._on_message({"sessionId": "S1", "method": "Runtime.bindingCalled", "params": {"name": "__recallEv", "payload": json.dumps({"type": "click", "url": "https://shop.test/home", "target": "ResumeClick"})}})

        assert st.stats()["requests"] == 1
        assert st.stats()["events"] == 1
        assert st.stats()["cookies"] == 1

    asyncio.run(run())
    st.close()


def test_store_auto_optimization_folding_polling_cap_and_covering_index(tmp_path: Path):
    st = Store(tmp_path / "opt.db", max_per_url=3, max_per_path=4, max_pages_per_url=2)

    # 1. Covering index check: domains() must use COVERING INDEX on requests (never scan resp_body)
    plan = "\n".join(
        str(r) for r in st.db.execute(
            "EXPLAIN QUERY PLAN SELECT host, COUNT(*), SUM(CASE WHEN kind='document' THEN 1 ELSE 0 END), "
            "SUM(COALESCE(req_size,0) + COALESCE(resp_size,0)), MAX(last_t) FROM requests GROUP BY host"
        ).fetchall()
    )
    assert "COVERING INDEX requests_host_agg" in plan, plan

    # 2. Noise hosts, noise paths, OPTIONS preflights, and 204 telemetry beacons are skipped for user traffic
    dropped = st.requests([
        {"url": "https://one.one.one.one/", "method": "HEAD", "kind": "fetch", "status": 200},
        {"url": "https://signaler-pa.clients6.google.com/punctual/multi-watch/channel?RID=1", "method": "GET", "kind": "xhr", "status": 200, "resp": "ok"},
        {"url": "https://abc.edge.sdk.awswaf.com/abc/mp_verify", "method": "POST", "kind": "fetch", "status": 200, "resp": "{}"},
        {"url": "https://www.youtube.com/youtubei/v1/player/heartbeat?alt=json", "method": "POST", "kind": "xhr", "status": 200, "resp": "{}"},
        {"url": "https://gemini.google.com/_/BardChatUi/jserror", "method": "POST", "kind": "xhr", "status": 204},
        {"url": "https://colab.research.google.com/analytics", "method": "POST", "kind": "xhr", "status": 204},
        {"url": "https://api.example.com/v1/items", "method": "OPTIONS", "kind": "fetch", "status": 204},
    ])
    assert dropped == []
    # Agent calls are NEVER dropped by the user noise filter
    assert len(st.requests([{"url": "https://one.one.one.one/", "method": "HEAD", "kind": "fetch", "status": 200}], source="agent")) == 1

    # 3. Cross-tab GET & HEAD folding: identical responses across different tab_urls fold into 1 row
    head_ids = st.requests([
        {"t": 1.0, "url": "https://app.test/status", "method": "HEAD", "kind": "fetch", "status": 200, "tab_url": "https://a.test"},
        {"t": 2.0, "url": "https://app.test/status", "method": "HEAD", "kind": "fetch", "status": 200, "tab_url": "https://b.test"},
    ])
    assert len(set(head_ids)) == 1
    assert st.db.execute("SELECT count, last_t FROM requests WHERE id = ?", (head_ids[0],)).fetchone() == (2, 2.0)

    get_ids = st.requests([
        {"t": 3.0, "url": "https://raw.githubusercontent.com/org/repo/main/f.txt", "method": "GET", "kind": "fetch", "status": 200, "tab_url": "https://t1.test", "resp": "same-body"},
        {"t": 4.0, "url": "https://raw.githubusercontent.com/org/repo/main/f.txt", "method": "GET", "kind": "fetch", "status": 200, "tab_url": "https://t2.test", "resp": "same-body"},
    ])
    assert len(set(get_ids)) == 1
    assert st.db.execute("SELECT count, last_t FROM requests WHERE id = ?", (get_ids[0],)).fetchone() == (2, 4.0)

    # 4. Header compaction strips duplicate cookie + boilerplate/CSP while preserving req_cookies, auth, csrf, content-type
    hid = st.requests([{
        "url": "https://app.test/api/save", "method": "POST", "kind": "fetch", "status": 200,
        "headers": {
            "Cookie": "sid=secret", "X-CSRF-Token": "tok123", "Authorization": "Bearer abc",
            "Content-Type": "application/json", "Sec-CH-UA": '"Brave"', "Sec-Fetch-Mode": "cors",
            "User-Agent": "Mozilla/5.0", ":authority": "app.test",
        },
        "resp_headers": {
            "Content-Type": "application/json", "Content-Security-Policy": "default-src 'self' " + ("x" * 2000),
            "Report-To": '{"group":"csp"}', "X-Request-Id": "req-9",
        },
        "body": '{"ok":1}', "resp": '{"saved":true}',
    }])[0]
    detail = st.request_detail(hid)
    assert detail["req_cookies"] == "sid=secret"
    assert "cookie" not in detail["req_headers"] and "sec-ch-ua" not in detail["req_headers"] and "user-agent" not in detail["req_headers"]
    assert detail["req_headers"]["x-csrf-token"] == "tok123" and detail["req_headers"]["authorization"] == "Bearer abc"
    assert "content-security-policy" not in detail["resp_headers"] and "report-to" not in detail["resp_headers"]
    assert detail["resp_headers"]["x-request-id"] == "req-9"

    # 5. User media/JS/CSS XHR responses are skipped, while /api/ and source='agent' are kept
    kept = st.requests([
        {"url": "https://cdn.test/chunk/123", "method": "GET", "kind": "xhr", "status": 200, "resp_type": "video/mp4", "resp": "bin"},
        {"url": "https://cdn.test/pl/live", "method": "GET", "kind": "xhr", "status": 200, "resp_type": "application/x-mpegurl", "resp": "#EXTM3U"},
        {"url": "https://cdn.test/app", "method": "GET", "kind": "fetch", "status": 200, "resp_type": "text/javascript", "resp": "console.log(1)"},
        {"url": "https://cdn.test/api/chart", "method": "GET", "kind": "fetch", "status": 200, "resp_type": "image/png", "resp": b"\x89PNG"},
    ])
    assert len(kept) == 1
    assert len(st.requests([{"url": "https://cdn.test/banner", "method": "GET", "kind": "fetch", "status": 200, "resp_type": "image/png", "resp": b"\x89PNG"}], source="agent")) == 1

    # 6. Per-URL rolling cap (3) + Per-path XHR/fetch cap (4) while document navigations are uncapped
    for i in range(8):
        st.requests([{"t": 10.0 + i, "url": "http://rl.local/api/state", "method": "GET", "kind": "fetch", "status": 200, "resp": f'{{"step":{i}}}'}])
    poll_rows = st.db.execute("SELECT resp_body FROM requests WHERE url = 'http://rl.local/api/state' ORDER BY last_t").fetchall()
    assert [r[0] for r in poll_rows] == ['{"step":5}', '{"step":6}', '{"step":7}']

    for i in range(7):
        st.requests([{"t": 30.0 + i, "url": f"https://app.test/poll/chan?rid={i}", "method": "GET", "kind": "xhr", "status": 200, "resp": f'{{"n":{i}}}'}])
    path_rows = st.db.execute("SELECT query_string FROM requests WHERE path = '/poll/chan' ORDER BY last_t").fetchall()
    assert [r[0] for r in path_rows] == ["rid=3", "rid=4", "rid=5", "rid=6"]

    for i in range(6):
        st.requests([{"t": 50.0 + i, "url": f"https://app.test/watch?v={i}", "method": "GET", "kind": "document", "status": 200, "resp": f"<html>{i}</html>"}])
    assert st.db.execute("SELECT COUNT(*) FROM requests WHERE path = '/watch'").fetchone()[0] == 6

    # 7. Page snapshot cap keeps newest 2 distinct snapshots per URL
    for i in range(4):
        st.page("https://app.test/", f"<html><body>v{i}</body></html>", title=f"v{i}", t=20.0 + i)
    pgs = st.db.execute("SELECT title FROM pages WHERE url = 'https://app.test/' ORDER BY t").fetchall()
    assert [r[0] for r in pgs] == ["v2", "v3"]

    # 8. Historical optimize() cleans pre-existing bloat, compacts headers, enables auto_vacuum=INCREMENTAL
    st.db.execute(
        "INSERT INTO requests (t, source, origin, host, method, url, kind, status, req_headers, resp_headers, resp_type, resp_body, resp_size, last_t) "
        "VALUES (1.0, 'user', 'https://video.twimg.com', 'video.twimg.com', 'GET', 'https://video.twimg.com/seg', 'xhr', 200, '{}', '{}', 'video/mp4', '<binary 99 bytes>', 99, 1.0)"
    )
    st.db.execute(
        "INSERT INTO requests (t, source, origin, host, method, url, kind, status, req_headers, resp_headers, resp_type, resp_body, resp_size, last_t) "
        "VALUES (2.0, 'user', 'https://old.test', 'old.test', 'GET', 'https://old.test/p', 'fetch', 200, "
        "'{\"cookie\":\"c=1\",\"x-ok\":\"1\"}', '{\"content-security-policy\":\"huge\",\"content-type\":\"application/json\"}', 'application/json', '{}', 2, 2.0)"
    )
    res = st.optimize(vacuum=True)
    assert res["deleted_noise"] == 1 and res["compacted_headers"] >= 1
    assert st.db.execute("PRAGMA auto_vacuum").fetchone()[0] == 2  # INCREMENTAL
    doms = {d["host"]: d for d in st.domains()}
    assert "rl.local" in doms and doms["rl.local"]["requests"] == 3
    st.close()

    # 9. WAL-mode prune_to_budget uses exact live pages (immune to WAL growth) and never wipes newer data
    st2 = Store(tmp_path / "budget.db", max_per_url=0, max_per_path=0, max_db_mb=2)
    payload = "A" * 50_000
    for i in range(65):  # ~3.3 MB live
        st2.requests([{"t": 100.0 + i, "url": f"https://b.test/item/{i}", "method": "GET", "kind": "fetch", "status": 200, "resp": payload}])
    pruned = st2.prune_to_budget(max_mb=2)
    remaining = st2.stats()["requests"]
    assert pruned > 0 and remaining >= 20, f"pruned={pruned}, remaining={remaining}"
    newest = [r[0] for r in st2.db.execute("SELECT url FROM requests ORDER BY last_t DESC LIMIT 3").fetchall()]
    assert newest == ["https://b.test/item/64", "https://b.test/item/63", "https://b.test/item/62"]
    st2.close()


def test_cdp_periodic_reconnect_and_persisted_rejection(tmp_path: Path, monkeypatch):
    import providers as bridge_providers
    from browser_recall import recorder as cdp_recorder

    st = Store(tmp_path / "cdp_periodic.db")
    s_path = tmp_path / "settings.json"
    cfg = bridge_providers.Settings(s_path)
    assert cfg.cdp_declined is False

    async def fake_discover(_explicit=None):
        return "ws://127.0.0.1:9222/devtools/browser/test", "Brave (remote debugging, port 9222)", True

    monkeypatch.setattr(cdp_recorder, "_discover_cdp", fake_discover)

    dials: list[int] = []
    mode = {"step": 0}

    class FakeWS:
        def __init__(self, hold_evt: asyncio.Event):
            self._hold = hold_evt
        async def send(self, _raw):
            pass
        async def close(self):
            self._hold.set()
        def __aiter__(self):
            return self
        async def __anext__(self):
            await self._hold.wait()
            raise StopAsyncIteration

    hold_connected = asyncio.Event()

    class FakeConnect:
        def __init__(self, _url, **_kw):
            self.n = len(dials) + 1
            dials.append(self.n)
        async def __aenter__(self):
            # Dial 1: unanswered prompt (hangs past reconnect_interval_s -> should re-ask automatically)
            if self.n == 1:
                await asyncio.sleep(5.0)
                raise asyncio.CancelledError()
            # Dial 2: user clicks Allow -> connects, then disconnects cleanly
            if self.n == 2:
                return FakeWS(hold_connected)
            # Dial 3: automatic retry after disconnect -> user explicitly declines (403)
            if self.n == 3:
                raise RuntimeError("server rejected WebSocket connection: HTTP 403")
            # Dial 4: explicit manual reconnect after decline -> connects
            hold2 = asyncio.Event()
            return FakeWS(hold2)
        async def __aexit__(self, *a):
            pass

    monkeypatch.setattr(cdp_recorder.websockets, "connect", lambda url, **kw: FakeConnect(url, **kw))

    async def run():
        rec = cdp_recorder.CDPRecorder(
            st,
            declined=cfg.cdp_declined,
            on_declined=cfg.set_cdp_declined,
            reconnect_interval_s=0.12,
        )
        rec.start()
        # 1. Dial 1 is unanswered -> after 0.12s, re-asks automatically (Dial 2) and connects!
        for _ in range(30):
            if rec.connected and len(dials) == 2:
                break
            await asyncio.sleep(0.03)
        assert rec.connected is True and len(dials) == 2 and cfg.cdp_declined is False

        # 2. Simulate clean disconnect (e.g. Brave closed/restarted) -> auto-retries after 0.12s (Dial 3)
        hold_connected.set()
        for _ in range(30):
            if len(dials) >= 3 and cfg.cdp_declined is True:
                break
            await asyncio.sleep(0.03)
        assert len(dials) == 3
        assert rec.declined is True and bridge_providers.Settings(s_path).cdp_declined is True

        # 3. Because Dial 3 was explicitly rejected (403), waiting >2x interval must NOT auto-retry!
        await asyncio.sleep(0.30)
        assert len(dials) == 3
        await rec.stop()

        # 4. Restarting recorder with persisted cdp_declined=True must NOT dial automatically!
        rec2 = cdp_recorder.CDPRecorder(
            st,
            declined=bridge_providers.Settings(s_path).cdp_declined,
            on_declined=cfg.set_cdp_declined,
            reconnect_interval_s=0.10,
        )
        rec2.start()
        await asyncio.sleep(0.25)
        assert len(dials) == 3 and rec2.declined is True

        # 5. Manual reconnect clears persisted decline and connects (Dial 4)
        await rec2.reconnect(timeout=1.0)
        assert len(dials) == 4 and rec2.connected is True and bridge_providers.Settings(s_path).cdp_declined is False
        await rec2.stop()

    asyncio.run(run())
    st.close()
