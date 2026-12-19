"""End-to-end test of the pure-CDP Browser Recall architecture:
  - Built-in Chrome CDP records EVERYTHING losslessly (HTML pages with resp_size > 0, 2.82 MB JSON,
    real wire cookies, DOM events, live cookie jar) with ZERO extension recording code.
  - Thin Chrome extension provides ONLY the UI (floating overlay, History, Tasks, Settings).
  - `/mcp` serves the 2 minimal tools (`query`, `request`) directly over SQLite + CDP.
"""
from __future__ import annotations

import json
import socket
import tempfile
import threading
import time
import urllib.request
from pathlib import Path

import pytest
import uvicorn
from playwright.sync_api import sync_playwright

import capture
import providers
import server as bridge_server

EXT = Path(__file__).resolve().parents[2] / "extension"


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def _start_test_site():
    import secrets
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    orders = []
    targets = {
        2417: ("Maya Lin", "pending", 62000),
        3891: ("Maya Lin", "pending", 74550),
        4612: ("Maya Lin", "pending", 51000),
        1205: ("Maya Lin", "pending", 29000),
    }
    for i in range(1001, 2501):
        cname, status, total = targets.get(i, (f"Customer {i}", ("pending", "shipped")[i % 2], 1500 + (i * 31) % 60000))
        orders.append({
            "id": i, "status": status, "total_cents": total,
            "customer": {"name": cname, "email": f"u{i}@example.org"},
            "items": [{"sku": f"SKU-{i % 50}", "qty": 1}],
        })
    by_id = {o["id"]: o for o in orders}
    sess = "hub_sess=cdp_live_" + secrets.token_hex(6)
    valid_csrfs: set[str] = set()
    cancelled: list[dict] = []

    def new_csrf():
        t = "csrf_" + secrets.token_hex(8)
        valid_csrfs.add(t)
        return t

    class H(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def _authed(self):
            return sess in (self.headers.get("cookie") or "")

        def _send(self, code, body: bytes, ctype="text/html; charset=utf-8", extra=()):
            self.send_response(code)
            self.send_header("content-type", ctype)
            self.send_header("content-length", str(len(body)))
            for k, v in extra:
                self.send_header(k, v)
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            if self.path == "/login":
                return self._send(
                    200,
                    b"<!doctype html><html><head><title>OrderHub Login</title></head><body><h1>Logged in</h1><a id='go' href='/admin/orders'>Orders</a></body></html>",
                    extra=[("set-cookie", f"{sess}; Path=/; HttpOnly; SameSite=Lax")],
                )
            if not self._authed():
                return self._send(401, b'{"error":"unauthorized"}', "application/json")
            if self.path.startswith("/api/orders"):
                return self._send(200, json.dumps({"meta": {"total": len(orders)}, "orders": orders}).encode(), "application/json")
            if self.path == "/admin/orders":
                tok = new_csrf()
                html = f"""<!doctype html><html><head><title>OrderHub Orders</title><meta name="csrf-token" content="{tok}"></head>
                <body><h1>Orders</h1><div id="status">loading</div>
                <form><input name="note" id="note" value=""><button type="button" id="cancel">Cancel Order</button></form>
                <script>
                  fetch('/api/orders?limit=2000').then(r => r.json()).then(d => {{
                    document.getElementById('status').textContent = 'loaded ' + d.orders.length;
                    document.title = 'Orders Ready';
                  }});
                  document.getElementById('cancel').onclick = async () => {{
                    const note = document.getElementById('note').value;
                    const r = await fetch('/api/orders/1001/cancel', {{
                      method: 'POST', headers: {{'content-type': 'application/json', 'x-csrf-token': '{tok}'}},
                      body: JSON.stringify({{reason: 'customer_request', note}})
                    }});
                    const j = await r.json();
                    document.getElementById('status').textContent = 'cancelled ' + j.id;
                  }};
                </script></body></html>"""
                return self._send(200, html.encode())
            return self._send(404, b"not found", "text/plain")

        def do_POST(self):
            if not self._authed():
                return self._send(401, b'{"error":"unauthorized"}', "application/json")
            raw = self.rfile.read(int(self.headers.get("content-length") or 0)).decode()
            if self.path.startswith("/api/orders/") and self.path.endswith("/cancel"):
                if (self.headers.get("x-csrf-token") or "") not in valid_csrfs:
                    return self._send(403, b'{"error":"missing x-csrf-token"}', "application/json")
                oid = int(self.path.split("/")[3])
                data = json.loads(raw or "{}")
                by_id[oid]["status"] = "cancelled"
                cancelled.append({"id": oid, "reason": data.get("reason"), "note": data.get("note")})
                return self._send(200, json.dumps({"ok": True, "id": oid, "status": "cancelled"}).encode(), "application/json")
            return self._send(404, b"not found", "text/plain")

    srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv, f"http://127.0.0.1:{srv.server_address[1]}", cancelled


def test_pure_cdp_capture_mcp_and_thin_ui():
    site_srv, site_url, cancelled = _start_test_site()
    cdp_port = _free_port()
    srv_port = _free_port()
    tmp = Path(tempfile.mkdtemp(prefix="recall_cdp_e2e_"))
    store = capture.Store(tmp / "capture.db")
    r_srv = bridge_server.RecallServer(
        store=store,
        settings=providers.Settings(tmp / "settings.json"),
        cdp_endpoint=f"http://127.0.0.1:{cdp_port}",
        cache_dir=tmp / "cache",
        start_cdp=True,
    )
    uv = uvicorn.Server(uvicorn.Config(bridge_server.create_app(r_srv), host="127.0.0.1", port=srv_port, log_level="warning"))
    threading.Thread(target=uv.run, daemon=True).start()
    while not uv.started:
        time.sleep(0.05)

    try:
        with sync_playwright() as p:
            ctx = p.chromium.launch_persistent_context(
                tempfile.mkdtemp(prefix="recall_cdp_prof_"),
                channel="chromium",
                headless=True,
                args=[
                    f"--remote-debugging-port={cdp_port}",
                    f"--disable-extensions-except={EXT}",
                    f"--load-extension={EXT}",
                ],
            )
            # Wait for CDPRecorder to auto-attach
            end = time.time() + 15
            while time.time() < end and not r_srv.cdp.connected:
                time.sleep(0.2)
            assert r_srv.cdp.connected, f"CDP did not connect: {r_srv.cdp.status()}"

            # Verify thin extension has ZERO webRequest/cookies permissions
            sw = ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event("serviceworker")
            ext_id = sw.url.split("/")[2]
            ext = ctx.new_page()
            ext.goto(f"chrome-extension://{ext_id}/options.html")
            perms = ext.evaluate("chrome.runtime.getManifest().permissions")
            assert "webRequest" not in perms and "cookies" not in perms and "declarativeNetRequest" not in perms
            ext.evaluate("u => chrome.storage.local.set({bridgeUrl: u})", f"ws://127.0.0.1:{srv_port}/ws")

            # Browse site normally (recorded 100% by CDP, NOT the extension!)
            tab = ctx.new_page()
            time.sleep(0.5)
            tab.goto(site_url + "/login")
            tab.click("#go")
            tab.wait_for_function("document.title === 'Orders Ready'", timeout=15000)
            tab.fill("#note", "cdp captured note")
            tab.click("#cancel")
            tab.wait_for_function("document.getElementById('status').textContent === 'cancelled 1001'", timeout=10000)

            # Wait for CDP Network.getResponseBody saves
            end = time.time() + 10
            while time.time() < end:
                reqs = store.db.execute("SELECT method, url, resp_size, req_cookies FROM requests ORDER BY id").fetchall()
                if any("/api/orders/1001/cancel" in r[1] for r in reqs) and any("/api/orders?limit=2000" in r[1] and r[2] > 50000 for r in reqs):
                    break
                time.sleep(0.25)

            reqs = store.db.execute("SELECT method, url, kind, resp_size, req_cookies, req_headers FROM requests ORDER BY id").fetchall()
            # 1. Lossless capture: even document GETs have full HTML resp_size > 0, plus indexed path & query_string!
            doc_orders = [r for r in reqs if r[1].endswith("/admin/orders")]
            assert doc_orders and doc_orders[0][3] > 500, f"Document HTML resp_size should be > 500: {reqs}"
            pq = store.db.execute("SELECT path, query_string FROM requests WHERE path = '/api/orders'").fetchall()
            assert pq and pq[0] == ("/api/orders", "limit=2000"), pq
            # 2. Full large JSON captured!
            api_orders = [r for r in reqs if "/api/orders?limit=2000" in r[1]]
            assert api_orders and api_orders[0][3] > 100_000, api_orders
            # 3. Real wire HttpOnly cookie + x-csrf-token captured on POST!
            post_cancel = [r for r in reqs if "/api/orders/1001/cancel" in r[1]]
            assert post_cancel and "hub_sess=cdp_live_" in post_cancel[0][4] and "x-csrf-token" in post_cancel[0][5].lower(), post_cancel
            # 4. DOM events, pages (incl. SPA pushState), + HttpOnly cookie captured via CDP!
            tab.evaluate("history.pushState({}, '', '/admin/orders?spa=1')")
            end_p = time.time() + 5
            while time.time() < end_p:
                pg_urls = [r[0] for r in store.db.execute("SELECT url FROM pages").fetchall()]
                if any("/admin/orders?spa=1" in u for u in pg_urls):
                    break
                time.sleep(0.15)
            pg_urls = [r[0] for r in store.db.execute("SELECT url FROM pages").fetchall()]
            assert any("/admin/orders" in u for u in pg_urls) and any("spa=1" in u for u in pg_urls), pg_urls
            evs = store.db.execute("SELECT type, target, value FROM events ORDER BY id").fetchall()
            assert any(e[0] == "input" and e[2] == "cdp captured note" for e in evs), evs
            assert any(e[0] == "click" and e[1] == "Cancel Order" for e in evs), evs
            cks = store.db.execute("SELECT name, http_only FROM cookies WHERE name='hub_sess'").fetchall()
            assert cks and cks[0][1] == 1, cks

            # 5. Test /mcp query & live request via CDP
            mcp_url = f"http://127.0.0.1:{srv_port}/mcp"
            def rpc(method, params=None):
                req = urllib.request.Request(mcp_url, data=json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params or {}}).encode(),
                                             headers={"content-type": "application/json"})
                with urllib.request.urlopen(req, timeout=20) as r:
                    return json.loads(r.read())

            assert [t["name"] for t in rpc("tools/list")["result"]["tools"]] == ["query", "request"]
            assert rpc("tools/call", {"name": "query", "arguments": {"sql": "DELETE FROM requests"}})["result"].get("isError") is True
            r_get = rpc("tools/call", {"name": "request", "arguments": {"method": "GET", "url": site_url + "/api/orders?limit=2000"}})
            txt = r_get["result"]["content"][0]["text"]
            assert txt.startswith("request_id:") and "json_schema:" in txt and "saved_to:" in txt, txt

            # 6. Verify CDP browser_snapshot + browser_type + browser_click (data-ref) work end-to-end
            import asyncio
            async def _drive_cdp():
                r_srv.cdp.set_active_tab(site_url + "/admin/orders")
                snap = await r_srv.cdp.browser_snapshot()
                assert "Cancel Order" in snap and "[e" in snap, snap
                # Find refs for input #note and button #cancel
                import re
                note_ref = re.search(r"\[(e\d+)\][^\n]*#note", snap)
                cancel_ref = re.search(r"\[(e\d+)\][^\n]*#cancel", snap)
                assert note_ref and cancel_ref, snap
                snap2 = await r_srv.cdp.browser_act("type", note_ref.group(1), "from cdp act")
                assert "from cdp act" in snap2, snap2
                snap3 = await r_srv.cdp.browser_act("click", cancel_ref.group(1))
                assert "cancelled 1001" in snap3, snap3
            fut = asyncio.run_coroutine_threadsafe(_drive_cdp(), r_srv.cdp._loop_task.get_loop())
            fut.result(timeout=15)
            assert any(c["note"] == "from cdp act" for c in cancelled), cancelled

            # 7. Thin extension UI pages: Settings shows CDP connected, expandable Models collapsed by default,
            #    live toolbar badge REC <-> OFF, and Stop/Enable Recording truly halts & resumes DB writes!
            ext.reload()
            ext.wait_for_function("() => document.querySelector('#cdp-status')?.textContent.includes('tabs')", timeout=10000)
            assert ext.evaluate("() => document.querySelector('#models-details').open") is False
            ext.wait_for_function("() => (document.querySelector('#models-current')?.textContent || '').trim().length > 0", timeout=10000)
            assert "Stop Recording" in ext.inner_text("#rec-toggle")
            assert ext.evaluate("() => chrome.action.getBadgeText({})") == "REC"

            # Expand Models section and verify provider cards appear
            ext.click("#models-details summary")
            assert ext.evaluate("() => document.querySelector('#models-details').open") is True
            ext.wait_for_selector("#provs .prov", timeout=10000)

            # Click Stop Recording -> badge becomes OFF and browsing writes ZERO new rows to SQLite
            ext.click("#rec-toggle")
            ext.wait_for_function("() => document.querySelector('#rec-toggle')?.textContent.includes('Enable Recording')", timeout=10000)
            ext.wait_for_function("async () => (await chrome.action.getBadgeText({})) === 'OFF'", timeout=10000)
            before_pause = (store.stats()["requests"], store.stats()["events"])
            tab.evaluate("fetch('/api/orders?paused_probe=1').then(r => r.text())")
            tab.fill("#note", "paused note should not save")
            tab.click("#cancel")
            time.sleep(0.6)
            after_pause = (store.stats()["requests"], store.stats()["events"])
            assert after_pause == before_pause, f"DB changed while paused: {before_pause} -> {after_pause}"

            # Click Enable Recording -> badge returns to REC and new traffic automatically saves again
            ext.click("#rec-toggle")
            ext.wait_for_function("() => document.querySelector('#rec-toggle')?.textContent.includes('Stop Recording')", timeout=10000)
            ext.wait_for_function("async () => (await chrome.action.getBadgeText({})) === 'REC'", timeout=10000)
            tab.evaluate("fetch('/api/orders?resumed_probe=1').then(r => r.text())")
            end_r = time.time() + 8
            while time.time() < end_r:
                if store.db.execute("SELECT 1 FROM requests WHERE url LIKE '%resumed_probe=1%'").fetchone():
                    break
                time.sleep(0.2)
            assert store.db.execute("SELECT 1 FROM requests WHERE url LIKE '%resumed_probe=1%'").fetchone(), "Resumed traffic was not recorded"
            assert not store.db.execute("SELECT 1 FROM requests WHERE url LIKE '%paused_probe=1%'").fetchone(), "Paused traffic leaked into DB"

            hist = ctx.new_page()
            hist.goto(f"chrome-extension://{ext_id}/history.html")
            hist.wait_for_selector(".host-item", timeout=10000)
            assert "127.0.0.1" in hist.inner_text("#host-list")
            assert hist.inner_text("#dom-title").strip() == "Activity Timeline"
            hist.wait_for_selector(".tl-row", timeout=10000)
            # Verify 12-hour AM/PM timestamps on timeline rows
            first_time = hist.inner_text(".tl-row .tl-time").strip()
            assert first_time.endswith("AM") or first_time.endswith("PM"), f"Expected 12-hour AM/PM time, got {first_time!r}"
            # Clicking a request row directly in Timeline opens the DevTools inspector
            hist.locator(".tl-row.clickable").first.click()
            hist.wait_for_selector("#req-inspector:not([hidden]) .insp-url", timeout=10000)
            insp_meta = hist.inner_text("#req-inspector .muted")
            assert "AM" in insp_meta or "PM" in insp_meta, f"Expected 12h AM/PM in inspector metadata: {insp_meta!r}"
            # Toggle chronological sort order
            hist.click("#sort-toggle")
            assert "Oldest" in hist.inner_text("#sort-toggle")
            # Filter to a specific site and then clear back to All Activity
            hist.locator(".host-item").first.click()
            hist.wait_for_selector("#clear-host-filter:not([hidden])", timeout=10000)
            hist.click("#clear-host-filter")
            hist.wait_for_function("() => document.querySelector('#dom-title')?.textContent.trim() === 'Activity Timeline'", timeout=10000)
            hist.close()
            ctx.close()
    finally:
        uv.should_exit = True
        site_srv.shutdown()


def test_panel_persistent_answer_and_followup_e2e(monkeypatch):
    """Verify panel.html keeps full completed answers visible (no empty black screen / no auto-fade)
    and supports multi-turn follow-up questions end-to-end, plus run.html multi-turn rendering."""
    import types

    seen_calls: list[list[dict]] = []

    class FakeCompletions:
        async def create(self, **kw):
            seen_calls.append([dict(m) for m in kw["messages"]])
            n = len(seen_calls)
            if n == 1:
                text = "Here is the complete answer for turn 1:\n- Checked **orders** table\n- Found `order #1001` pending"
            else:
                text = "Follow-up confirmed: **2 items** matched your second question."
            msg = types.SimpleNamespace(content=text, tool_calls=None)
            usage = types.SimpleNamespace(prompt_tokens=20, completion_tokens=15)
            return types.SimpleNamespace(choices=[types.SimpleNamespace(message=msg)], usage=usage)

    fake_client = types.SimpleNamespace(chat=types.SimpleNamespace(completions=FakeCompletions()))
    monkeypatch.setattr(providers, "make_client", lambda _settings: (fake_client, "fake-model", "Fake Model"))

    srv_port = _free_port()
    tmp = Path(tempfile.mkdtemp(prefix="recall_panel_e2e_"))
    store = capture.Store(tmp / "capture.db")
    r_srv = bridge_server.RecallServer(
        store=store,
        settings=providers.Settings(tmp / "settings.json"),
        cache_dir=tmp / "cache",
        start_cdp=False,
    )
    uv = uvicorn.Server(uvicorn.Config(bridge_server.create_app(r_srv), host="127.0.0.1", port=srv_port, log_level="warning"))
    threading.Thread(target=uv.run, daemon=True).start()
    while not uv.started:
        time.sleep(0.05)

    try:
        with sync_playwright() as p:
            ctx = p.chromium.launch_persistent_context(
                tempfile.mkdtemp(prefix="recall_panel_prof_"),
                channel="chromium",
                headless=True,
                args=[
                    f"--disable-extensions-except={EXT}",
                    f"--load-extension={EXT}",
                ],
            )
            sw = ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event("serviceworker")
            ext_id = sw.url.split("/")[2]

            panel = ctx.new_page()
            panel.goto(f"chrome-extension://{ext_id}/panel.html")
            panel.evaluate("u => chrome.storage.local.set({bridgeUrl: u})", f"ws://127.0.0.1:{srv_port}/ws")
            # Wait for WebSocket connected state inside closed shadow root
            panel.wait_for_function("() => globalThis.__recallUI?.state?.connected === true", timeout=10000)

            # Submit Turn 1
            panel.evaluate("""() => {
              const r = globalThis.__recallUI.root();
              const q = r.querySelector('.q');
              q.value = 'What orders are pending?';
              q.dispatchEvent(new Event('input'));
              r.querySelector('.hint').click();
            }""")

            # Wait for full answer to appear in the conversation thread
            panel.wait_for_function("""() => {
              const r = globalThis.__recallUI.root();
              const th = r.querySelector('.thread');
              return th && !th.hidden && th.textContent.includes('Here is the complete answer for turn 1');
            }""", timeout=10000)

            # Verify bar stays visible (not hidden into empty screen!) and pill is hidden
            state_after_1 = panel.evaluate("""() => {
              const r = globalThis.__recallUI.root();
              return {
                barHidden: r.querySelector('.bar').hidden,
                pillHidden: r.querySelector('.pill').hidden,
                placeholder: r.querySelector('.q').placeholder,
                qTime: r.querySelector('.q-time')?.textContent || '',
                threadText: r.querySelector('.thread').textContent,
              };
            }""")
            assert state_after_1["barHidden"] is False
            assert state_after_1["pillHidden"] is True
            assert "follow-up" in state_after_1["placeholder"].lower()
            assert "AM" in state_after_1["qTime"] or "PM" in state_after_1["qTime"], state_after_1
            assert "order #1001" in state_after_1["threadText"]

            # Submit Turn 2 (follow-up question)
            panel.evaluate("""() => {
              const r = globalThis.__recallUI.root();
              const q = r.querySelector('.q');
              q.value = 'How many matched?';
              q.dispatchEvent(new Event('input'));
              r.querySelector('.hint').click();
            }""")

            panel.wait_for_function("""() => {
              const r = globalThis.__recallUI.root();
              return r.querySelectorAll('.turn').length === 2 &&
                     r.querySelector('.thread').textContent.includes('Follow-up confirmed');
            }""", timeout=10000)

            # Verify server received Turn 1 context on Turn 2!
            assert len(seen_calls) == 2
            assert any(m["role"] == "assistant" and "order #1001" in m["content"] for m in seen_calls[1])

            # Verify Tasks page (run.html) displays both turns, 12h AM/PM time, and follow-up bar
            tasks = ctx.new_page()
            tasks.goto(f"chrome-extension://{ext_id}/run.html")
            tasks.wait_for_selector(".turn-block", timeout=10000)
            assert tasks.locator(".turn-block").count() == 2
            assert "Follow-up confirmed" in tasks.inner_text("#main")
            eye = tasks.locator(".eyebrow").first.inner_text()
            assert "AM" in eye or "PM" in eye, eye
            assert tasks.locator("#followup-form:not([hidden])").count() == 1
            tasks.close()
            panel.close()
            ctx.close()
    finally:
        uv.should_exit = True
        store.close()


def test_browser_pool_cdp_context_isolation():
    """Verify two concurrent BrowserPool(recall_backend='cdp') episodes in one Chromium stay 100% isolated."""
    import asyncio
    import shutil
    from recall_agent.harness.browser import BrowserPool

    site_srv, site_url, _ = _start_test_site()

    async def run():
        pool = await BrowserPool(headless=True, recall_backend="cdp").start()
        s1 = s2 = st1 = st2 = r1 = r2 = d1 = d2 = None
        try:
            s1 = await pool.new_session()
            s2 = await pool.new_session()
            st1, r1, svc1, d1 = await pool.cdp_recall_session(s1)
            st2, r2, svc2, d2 = await pool.cdp_recall_session(s2)

            await s1.page.goto(site_url + "/login")
            await s1.page.click("#go")
            await s1.page.wait_for_function("document.title === 'Orders Ready'", timeout=10000)

            await s2.page.goto(site_url + "/login")
            await asyncio.sleep(0.4)
            await r1.flush()
            await r2.flush()

            paths1 = {r[0] for r in st1.db.execute("SELECT path FROM requests").fetchall()}
            paths2 = {r[0] for r in st2.db.execute("SELECT path FROM requests").fetchall()}
            assert "/admin/orders" in paths1 and "/api/orders" in paths1, paths1
            assert "/admin/orders" not in paths2 and "/api/orders" not in paths2, f"Context 2 leaked Context 1 traffic: {paths2}"
            assert "/login" in paths2, paths2

            # RecallService.query + request work on isolated context 1
            q_out = await svc1.query("SELECT path, status FROM requests WHERE path = '/api/orders'")
            assert "/api/orders" in q_out, q_out
            req_out = await svc1.request("GET", "/api/orders?limit=5")
            assert req_out.startswith("request_id:") and "status: 200" in req_out, req_out
            assert svc1.n_queries == 1 and svc1.n_requests == 1 and svc1.n_request_failures == 0
        finally:
            for r in (r1, r2):
                if r:
                    await r.stop()
            for st in (st1, st2):
                if st:
                    st.close()
            for d in (d1, d2):
                if d:
                    shutil.rmtree(d, ignore_errors=True)
            for s in (s1, s2):
                if s:
                    await s.close()
            await pool.stop()

    try:
        asyncio.run(run())
    finally:
        site_srv.shutdown()
