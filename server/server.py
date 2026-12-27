"""Recall Server (Browser Recall): pure-CDP recorder, 2-tool MCP (/mcp), and thin UI hub (/ws).

Architecture (first principles):
  1. Built-in Chrome/Brave CDP (`brave://inspect/#remote-debugging` or `chrome://inspect/#remote-debugging`)
     fills the SQLite recordings DB (`capture.db`) directly and executes live requests/browser actions.
     Zero Chrome extension capture hacks, zero webRequest, zero content-script recording.
  2. `/mcp` exposes our 2 minimal Recall MCP tools (`query`, `request`) to any agent (`pi`, Codex, Antigravity,
     Cursor) AND to tasks started from the Chrome extension overlay.
  3. `/ws` connects to the thin Chrome extension UI (command bar overlay, voice mic, History, Tasks, Settings).

Run:  uv run python server.py
env:  CDP_ENDPOINT (optional; auto-discovers Chrome/Brave remote debugging if omitted)
      BROWSER_RECALL_DB (default ~/.local/share/browser-recall/capture.db)
      STT_BASE_URL, STT_MODEL, STT_API_KEY (voice transcription in Brave)
      BRIDGE_HOST (127.0.0.1), BRIDGE_PORT (8765)
"""
from __future__ import annotations

import asyncio
import base64
import json
import os
import subprocess
import time
from contextlib import asynccontextmanager
from pathlib import Path
from urllib.parse import urlsplit

from fastapi import FastAPI, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse, Response
from openai import AsyncOpenAI

import capture
import providers
from browser_recall.recorder import CDPRecorder
from browser_recall.mcp_tools import RECALL_PROMPT_NOTE, RecallService, tool_defs as recall_tool_defs

MAX_TURNS = int(os.environ.get("RECALL_MAX_TURNS", "25"))
MAX_TOKENS = int(os.environ["RECALL_MAX_TOKENS"]) if os.environ.get("RECALL_MAX_TOKENS") else None
MAX_RESULT_CHARS = int(os.environ.get("RECALL_MAX_RESULT_CHARS", "16000"))
MAX_CONTEXT_CHARS = int(os.environ.get("RECALL_MAX_CONTEXT_CHARS", "110000"))
KEEP_RECENT_RESULTS = 2
EPISODE_TIMEOUT_S = 600


def _shell_argv(cmd: str) -> list[str]:
    """argv for the agent's `bash` tool: /bin/bash on Linux/macOS; Git Bash, else PowerShell, on Windows."""
    if os.name != "nt":
        return ["/bin/bash", "-c", cmd]
    import shutil

    git = shutil.which("git")
    if git:
        for cand in (Path(git).parents[1] / "bin" / "bash.exe", Path(git).parents[1] / "usr" / "bin" / "bash.exe"):
            if cand.is_file():
                return [str(cand), "-c", cmd]
    return ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", cmd]


def _cap_tool_result(text: str, limit: int = MAX_RESULT_CHARS) -> str:
    """Mirror pi-harness/extension/halo.ts single-result cap."""
    if len(text) <= limit:
        return text
    return text[:limit] + f"\n… [output cut to fit the context window: {len(text) - limit} of {len(text)} chars not shown]"


def _trim_context_messages(messages: list[dict], max_chars: int = MAX_CONTEXT_CHARS, keep_results: int = KEEP_RECENT_RESULTS) -> list[dict]:
    """Mirror pi-harness/extension/halo.ts context guard: elide oldest tool outputs first while preserving
    `request_id:` / `saved_to:` / `columns:` first lines so the model can still reference offloaded files."""
    out = [dict(m) for m in messages]
    total = sum(len(json.dumps(m, ensure_ascii=False, default=str)) for m in out)
    if total <= max_chars:
        return out
    tool_idxs = [i for i, m in enumerate(out) if m.get("role") == "tool"]
    elidable = tool_idxs[:-keep_results] if keep_results > 0 else tool_idxs
    for i in elidable:
        if total <= max_chars:
            break
        content = str(out[i].get("content") or "")
        if len(content) < 300:
            continue
        first_line = content.split("\n", 1)[0]
        if first_line.startswith(("request_id:", "saved_to:", "columns:")):
            note = f"{first_line} [older tool output removed to fit the context window]"
        else:
            note = "[older tool output removed to fit the context window]"
        total -= len(content) - len(note)
        out[i]["content"] = note
    return out


def _agent_tools(db_path: str) -> list[dict]:
    """Tool list for tasks started directly from the overlay: 2 Recall tools + bash + minimal CDP browser tools."""
    out = [{"type": "function", "function": {"name": f"recall_{t['name']}", "description": t["description"], "parameters": t["inputSchema"]}}
           for t in recall_tool_defs(db_path)]
    s = {"type": "string"}
    extras = [
        ("bash", "Run a shell command (jq, python3, sqlite3, grep, curl) to filter large cached JSON/HTML files or $RECALL_DB.",
         {"command": s}, ["command"]),
        ("browser_open", "Open a URL in the active browser tab (absolute or relative). Returns a compact snapshot.",
         {"url": s}, ["url"]),
        ("browser_snapshot", "Read the current browser tab (title, url, interactive elements with refs, text).",
         {"part": {"type": "integer"}}, []),
        ("browser_click", "Click element ref (e.g. e12) from the latest snapshot. Returns a snapshot.",
         {"ref": s}, ["ref"]),
        ("browser_type", "Type text into element ref; submit=true presses Enter. Returns a snapshot.",
         {"ref": s, "text": s, "submit": {"type": "boolean"}}, ["ref", "text"]),
        ("browser_select", "Select an option (by value or label) in select ref. Returns a snapshot.",
         {"ref": s, "value": s}, ["ref", "value"]),
    ]
    for name, desc, props, req in extras:
        out.append({"type": "function", "function": {
            "name": name, "description": desc,
            "parameters": {"type": "object", "properties": props, "required": req, "additionalProperties": False},
        }})
    return out


class UIConn:
    """One connected extension UI WebSocket."""

    def __init__(self, ws: WebSocket):
        self.ws = ws
        self.task: asyncio.Task | None = None
        self.task_id: str | None = None
        self.closed = False

    async def send(self, msg: dict):
        if self.closed:
            return
        try:
            await self.ws.send_text(json.dumps(msg, ensure_ascii=False, default=str))
        except Exception:
            self.closed = True

    async def emit(self, kind: str, **fields):
        await self.send({"type": "event", "kind": kind, **fields})

    def close(self):
        self.closed = True
        if self.task and not self.task.done():
            self.task.cancel()


class RecallServer:
    def __init__(
        self,
        *,
        store: capture.Store | None = None,
        settings: providers.Settings | None = None,
        cdp_endpoint: str | None = None,
        cache_dir: Path | None = None,
        start_cdp: bool = True,
    ):
        self.store = store or capture.Store()
        self.settings = settings or providers.Settings()
        self.cdp = CDPRecorder(
            self.store,
            cdp_endpoint=cdp_endpoint,
            on_status=self._on_cdp_status,
            record_incognito=self.settings.record_incognito,
            paused=self.settings.recording_paused,
            declined=self.settings.cdp_declined,
            on_declined=self.settings.set_cdp_declined,
        )
        self.start_cdp = start_cdp
        self.cache_dir = Path(cache_dir or os.environ.get("BROWSER_RECALL_CACHE", Path.home() / ".cache/browser-recall/responses"))
        self.cache_dir.mkdir(parents=True, exist_ok=True)
        self.recall_service = RecallService(
            self.store,
            self._send_http,
            cache_dir=self.cache_dir,
            get_base_url=self.cdp.active_tab_url,
            before_query=self.cdp.flush,
        )
        self.stt = None
        self.episodes: list[dict] = []
        self.threads: dict[str, list[dict]] = {}
        self.conns: set[UIConn] = set()
        self._current_task_id: str | None = None

    def _save_thread(self, thread_id: str | None, messages: list[dict]):
        if not thread_id or not messages:
            return
        # Trim any incomplete trailing tool-call exchange so a subsequent follow-up never sends orphaned tool_calls.
        clean = [dict(m) for m in messages]
        while clean and clean[-1].get("role") == "tool":
            clean.pop()
        if clean and clean[-1].get("role") == "assistant" and clean[-1].get("tool_calls"):
            clean.pop()
        if len(clean) < 2:
            return
        self.threads[thread_id] = _trim_context_messages(clean)
        if len(self.threads) > 30:
            oldest = next(iter(self.threads))
            if oldest != thread_id:
                self.threads.pop(oldest, None)

    def _on_cdp_status(self, status: dict):
        msg = {"type": "pong", "cdp": status, "selected": self.settings.selected}
        for c in list(self.conns):
            try:
                asyncio.get_running_loop().create_task(c.send(msg))
            except RuntimeError:
                pass

    async def _send_http(self, method: str, url: str, headers: dict[str, str], body: str | None) -> dict:
        return await self.cdp.http_request(method, url, headers, body, task_id=self._current_task_id)

    async def transcribe(self, audio: bytes, mime: str) -> str:
        """Voice input for browsers without the Web Speech service (Brave): STT_* env, else an OpenAI key from the
        environment, else the OpenAI key saved in Settings (installer / extension)."""
        if self.stt is None:
            base = os.environ.get("STT_BASE_URL")
            key = os.environ.get("STT_API_KEY") or os.environ.get("OPENAI_API_KEY")
            if not base and not key:
                ep = self.settings.endpoint("openai")
                if ep.get("api_key"):
                    base, key = ep.get("base_url") or "https://api.openai.com/v1", ep["api_key"]
            if not base and key:
                base = "https://api.openai.com/v1"
            if not base:
                raise RuntimeError("voice input needs speech-to-text: add an OpenAI API key in Settings, or set "
                                   "STT_BASE_URL / STT_API_KEY in ~/.config/browser-recall/service.env")
            self.stt = AsyncOpenAI(base_url=base, api_key=key or "EMPTY")
        ext = {"audio/webm": "webm", "audio/ogg": "ogg", "audio/wav": "wav"}.get(mime.split(";")[0], "webm")
        r = await self.stt.audio.transcriptions.create(
            model=os.environ.get("STT_MODEL", "whisper-1"),
            file=(f"speech.{ext}", audio, mime),
        )
        return getattr(r, "text", "") or ""

    async def _exec_tool(self, name: str, args: dict) -> str:
        if name == "recall_query":
            return await self.recall_service.query(args.get("sql", ""), args.get("max_rows", 30))
        if name == "recall_request":
            return await self.recall_service.request(
                args.get("method", "GET"), args.get("url", ""), args.get("headers"), args.get("body"), args.get("max_chars")
            )
        if name == "bash":
            cmd = str(args.get("command") or "")
            env = os.environ.copy()
            env["RECALL_DB"] = str(self.store.path)
            proc = await asyncio.create_subprocess_exec(
                *_shell_argv(cmd), cwd=str(self.cache_dir.parent), env=env,
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
            )
            try:
                out_b, err_b = await asyncio.wait_for(proc.communicate(), 30.0)
            except asyncio.TimeoutError:
                proc.kill()
                return "error: command timed out after 30s"
            out = (out_b.decode("utf-8", "replace") + ("\nSTDERR:\n" + err_b.decode("utf-8", "replace") if err_b else "")).strip()
            return out[:8000] if len(out) > 8000 else (out or "(no output)")
        if name == "browser_open":
            return await self.cdp.browser_open(args["url"])
        if name == "browser_snapshot":
            return await self.cdp.browser_snapshot(int(args.get("part") or 1))
        if name == "browser_click":
            return await self.cdp.browser_act("click", args["ref"])
        if name == "browser_type":
            return await self.cdp.browser_act("type", args["ref"], str(args.get("text") or ""), bool(args.get("submit")))
        if name == "browser_select":
            return await self.cdp.browser_act("select", args["ref"], str(args.get("value") or ""))
        return f"error: unknown tool {name!r}"

    async def run_task(
        self,
        conn: UIConn,
        text: str,
        tab_info: dict | None = None,
        *,
        thread_id: str | None = None,
        followup: bool = False,
        prior_turns: list[dict] | None = None,
    ):
        t0 = time.monotonic()
        await conn.emit("start")
        await conn.emit("user", text=text)
        self._current_task_id = conn.task_id
        tid = thread_id or conn.task_id
        ep: dict = {"task": text, "answer": None, "error": None}
        origin, label = "", ""
        n_calls = n_browser = n_replays = prompt_tok = comp_tok = 0
        model_s = 0.0
        trajectory: list[dict] = []
        messages: list[dict] = []
        try:
            client, model, label = providers.make_client(self.settings)
            await conn.emit("model", text=label)
            if tab_info:
                self.cdp.set_active_tab(tab_info.get("url"), tab_info.get("title"))
            active_url = await self.cdp.active_tab_url() or (tab_info or {}).get("url") or ""
            if active_url.startswith("http"):
                u = urlsplit(active_url)
                origin = f"{u.scheme}://{u.netloc}"
            tools = _agent_tools(str(self.store.path))
            sys_prompt = (
                RECALL_PROMPT_NOTE
                .replace("mcp__recall__query", "recall_query")
                .replace("mcp__recall__request", "recall_request")
                .replace("mcp__browser__*", "browser_open / browser_snapshot / browser_click / browser_type / browser_select")
            )
            if followup and tid and tid in self.threads:
                messages = [dict(m) for m in self.threads[tid]]
                if not messages or messages[0].get("role") != "system":
                    messages.insert(0, {"role": "system", "content": sys_prompt})
                messages.append({
                    "role": "user",
                    "content": f"Active browser tab: {active_url or '(none)'}\nFollow-up: {text}",
                })
            elif followup and prior_turns:
                messages = [{"role": "system", "content": sys_prompt}]
                for pt in prior_turns[-12:]:
                    q = str(pt.get("question") or "").strip()
                    a = str(pt.get("answer") or "").strip()
                    if q:
                        messages.append({"role": "user", "content": q})
                    if a:
                        messages.append({"role": "assistant", "content": a})
                messages.append({
                    "role": "user",
                    "content": (
                        f"Active browser tab: {active_url or '(none)'}\n"
                        f"Recordings SQLite DB ($RECALL_DB): {self.store.path}\n"
                        f"Follow-up: {text}"
                    ),
                })
            else:
                user_msg = (f"Active browser tab: {active_url or '(none)'}\n"
                            f"Recordings SQLite DB ($RECALL_DB): {self.store.path}\n"
                            f"Task: {text}")
                messages = [{"role": "system", "content": sys_prompt}, {"role": "user", "content": user_msg}]
            call_id_n = 0
            answer = None

            for _ in range(MAX_TURNS):
                mt0 = time.monotonic()
                kw = {"model": model, "messages": _trim_context_messages(messages), "tools": tools}
                if MAX_TOKENS:
                    kw["max_tokens"] = MAX_TOKENS
                resp = await asyncio.wait_for(client.chat.completions.create(**kw), EPISODE_TIMEOUT_S)
                model_s += time.monotonic() - mt0
                if getattr(resp, "usage", None):
                    prompt_tok += getattr(resp.usage, "prompt_tokens", 0) or 0
                    comp_tok += getattr(resp.usage, "completion_tokens", 0) or 0
                msg = resp.choices[0].message
                content = msg.content or ""
                if content.strip() and msg.tool_calls:
                    await conn.emit("thinking", text=content.strip()[:600])
                am: dict = {"role": "assistant", "content": content}
                if msg.tool_calls:
                    am["tool_calls"] = [{"id": tc.id, "type": "function",
                                         "function": {"name": tc.function.name, "arguments": tc.function.arguments}}
                                        for tc in msg.tool_calls]
                messages.append(am)
                trajectory.append(am)
                if not msg.tool_calls:
                    answer = content.strip() or "Done."
                    break
                for tc in msg.tool_calls:
                    call_id_n += 1
                    n_calls += 1
                    tname = tc.function.name
                    if tname.startswith("browser_"):
                        n_browser += 1
                    elif tname == "recall_request":
                        n_replays += 1
                    try:
                        targs = json.loads(tc.function.arguments or "{}")
                    except Exception:
                        targs = {}
                    await conn.emit("tool_call", id=call_id_n, name=tname, args=targs)
                    tt0 = time.monotonic()
                    try:
                        res_text = await self._exec_tool(tname, targs)
                    except Exception as e:
                        res_text = f"error: {type(e).__name__}: {e}"
                    ms = round((time.monotonic() - tt0) * 1000)
                    await conn.emit("tool_result", id=call_id_n, name=tname, text=res_text, ms=ms, error=res_text.startswith("error:"))
                    tm = {"role": "tool", "tool_call_id": tc.id, "content": _cap_tool_result(res_text)}
                    messages.append(tm)
                    trajectory.append({"role": "tool", "tool_call_id": tc.id, "content": res_text})

            self._save_thread(tid, messages)
            wall = round(time.monotonic() - t0, 2)
            stats = {"tool_calls": n_calls, "browser_actions": n_browser, "replays": n_replays,
                     "replay_failures": 0, "wall_s": wall, "model_s": round(model_s, 2), "tokens": prompt_tok + comp_tok}
            ep.update(answer=answer or "Stopped before finishing.", stats=stats, trajectory=trajectory)
            await conn.emit("answer", text=ep["answer"])
            await conn.emit("summary", stats=stats, baseline=None, cards_added=0)
        except asyncio.CancelledError:
            self._save_thread(tid, messages)
            ep["error"] = "stopped by user"
            await conn.emit("error", text="Stopped.")
        except Exception as e:
            self._save_thread(tid, messages)
            ep["error"] = f"{type(e).__name__}: {e}"
            await conn.emit("error", text=ep["error"])
        finally:
            self._current_task_id = None
            self.episodes.append(ep)
            await conn.emit("end")
            try:
                await asyncio.to_thread(self.store.episode, conn.task_id, origin, label, ep)
            except Exception:
                pass

    async def handle_request(self, conn: UIConn, msg: dict):
        reply = {"type": "reply", "id": msg.get("id"), "ok": True}
        try:
            t = msg["type"]
            if t == "cdp_status":
                reply["cdp"] = self.cdp.status()
            elif t == "cdp_reconnect":
                reply["cdp"] = await self.cdp.reconnect(timeout=3.0)
            elif t == "pause":
                paused = self.settings.set_recording_paused(bool(msg.get("paused")))
                reply["cdp"] = self.cdp.set_paused(paused)
            elif t == "set_incognito":
                enabled = self.settings.set_record_incognito(bool(msg.get("enabled")))
                reply["cdp"] = await self.cdp.set_record_incognito(enabled)
            elif t == "models":
                reply.update(providers=await providers.catalog(self.settings), selected=self.settings.selected)
            elif t == "select_model":
                self.settings.select(msg["provider"], msg["model"])
                reply["selected"] = self.settings.selected
                self._on_cdp_status(self.cdp.status())
            elif t == "save_endpoint":
                self.settings.set_endpoint(msg["provider"], msg.get("base_url"), msg.get("api_key"), msg.get("model"))
            elif t == "clear_key":
                self.settings.clear_key(msg["provider"])
            elif t == "login":
                reply["note"] = await providers.start_login(msg["provider"])
            elif t == "logout":
                await providers.logout(msg["provider"])
            elif t == "history_domains":
                if self.cdp.connected and not self.cdp.paused:
                    self.cdp._spawn(self.cdp._sync_cookies())
                stats, domains = await asyncio.to_thread(
                    lambda: (self.store.stats(), self.store.domains(msg.get("search") or ""))
                )
                reply.update(stats=stats, domains=domains, cdp=self.cdp.status())
            elif t == "history_timeline":
                host = msg.get("host") or ""
                search = msg.get("search") or ""
                host_search = msg.get("host_search") or ""
                since = float(msg.get("since") or 0)
                order = "asc" if msg.get("order") == "asc" else "desc"
                req_limit = int(msg.get("limit") or 60)
                req_offset = int(msg.get("req_offset") or 0)
                event_limit = int(msg.get("event_limit") or 60)
                event_offset = int(msg.get("event_offset") or 0)
                include_meta = bool(msg.get("include_meta", True))
                if include_meta and self.cdp.connected and not self.cdp.paused:
                    self.cdp._spawn(self.cdp._sync_cookies())

                def _fetch():
                    tl = self.store.timeline(
                        search=search, host=host, since=since, order=order,
                        req_limit=req_limit, req_offset=req_offset,
                        event_limit=event_limit, event_offset=event_offset,
                    )
                    if not include_meta:
                        return None, None, tl, None
                    return (
                        self.store.stats(),
                        self.store.domains(host_search),
                        tl,
                        self.store.all_cookies(host=host, search=search),
                    )

                stats, domains, tl, cookies = await asyncio.to_thread(_fetch)
                reply.update(
                    requests=tl["requests"],
                    events=tl["events"],
                    has_more_requests=tl["has_more_requests"],
                    has_more_events=tl["has_more_events"],
                    has_more=tl["has_more"],
                )
                if include_meta:
                    reply.update(stats=stats, domains=domains, cookies=cookies, cdp=self.cdp.status())
            elif t == "history_domain_detail":
                host = msg.get("host") or ""
                search = msg.get("search") or ""
                lim = int(msg.get("limit") or 100)
                off = int(msg.get("offset") or 0)
                elim = int(msg.get("event_limit") or 150)
                reqs, evs, cks = await asyncio.to_thread(
                    lambda: (
                        self.store.domain_requests(host, search, lim, off),
                        self.store.domain_events(host, elim),
                        self.store.domain_cookies(host),
                    )
                )
                reply.update(requests=reqs, events=evs, cookies=cks)
            elif t == "history_request_detail":
                rid = int(msg["req_id"])
                reply["request"] = await asyncio.to_thread(self.store.request_detail, rid)
            elif t == "history_clear":
                self.store.clear(msg.get("host") or None)
                reply["stats"] = self.store.stats()
            elif t == "transcribe":
                reply["text"] = await self.transcribe(base64.b64decode(msg["audio"]), msg.get("mime") or "audio/webm")
        except Exception as e:
            reply.update(ok=False, error=f"{type(e).__name__}: {str(e)[:300]}")
        await conn.send(reply)


def create_app(srv: RecallServer | None = None) -> FastAPI:
    srv = srv or RecallServer()

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        if srv.start_cdp:
            srv.cdp.start()

        async def _maint_loop():
            while True:
                await asyncio.sleep(900)
                try:
                    await asyncio.to_thread(srv.store.maintain)
                except asyncio.CancelledError:
                    break
                except Exception:
                    pass

        maint_task = asyncio.create_task(_maint_loop())
        try:
            yield
        finally:
            maint_task.cancel()
            try:
                await maint_task
            except BaseException:
                pass
            await srv.cdp.stop()

    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan)
    app.state.server = srv

    @app.get("/health")
    def health():
        return {
            "ok": True,
            "pid": os.getpid(),
            "selected": srv.settings.selected,
            "cdp": srv.cdp.status(),
            "capture": srv.store.stats(),
            "mcp": "/mcp",
            "episodes": len(srv.episodes),
        }

    @app.api_route("/mcp", methods=["POST", "DELETE", "GET"])
    async def mcp_endpoint(request: Request):
        # Only local MCP clients (Claude Code, Codex, ...) and the extension may call /mcp. Web pages must not:
        # `request` acts with the user's browser session and `query` reads every recording. Browsers always send
        # Origin on cross-site fetches, a JSON content type forces a CORS preflight (which we never answer), and the
        # Host check defeats DNS rebinding (MCP Streamable HTTP spec: servers MUST validate Origin).
        origin = request.headers.get("origin") or ""
        host = (request.headers.get("host") or "").lower()
        host = host[1:].split("]")[0] if host.startswith("[") else host.split(":")[0]
        if (origin and not origin.startswith("chrome-extension://")) or host not in ("127.0.0.1", "localhost", "::1"):
            return JSONResponse({"error": "forbidden: /mcp only accepts local MCP clients"}, status_code=403)
        if request.method == "DELETE":
            return Response(status_code=200)
        if request.method == "GET":
            return Response(status_code=405, headers={"allow": "POST, DELETE"})
        if "application/json" not in (request.headers.get("content-type") or "").lower():
            return JSONResponse({"error": "Content-Type must be application/json"}, status_code=415)
        try:
            msg = await request.json()
        except Exception:
            return JSONResponse({"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "Parse error"}}, status_code=400)
        code, resp = await srv.recall_service.handle_jsonrpc(msg, db_path=str(srv.store.path))
        return Response(status_code=code) if resp is None else JSONResponse(resp, status_code=code)

    @app.websocket("/ws")
    async def ws_endpoint(ws: WebSocket):
        o = ws.headers.get("origin") or ""
        if not (o.startswith("chrome-extension://") or o == ""):
            await ws.close(code=1008)
            return
        await ws.accept()
        conn = UIConn(ws)
        srv.conns.add(conn)
        side: set[asyncio.Task] = set()
        await conn.send({"type": "cdp_status", "cdp": srv.cdp.status(), "selected": srv.settings.selected})
        try:
            while True:
                msg = json.loads(await ws.receive_text())
                t = msg.get("type")
                if t == "ping":
                    await conn.send({"type": "pong", "cdp": srv.cdp.status(), "selected": srv.settings.selected})
                elif t == "task":
                    if conn.task and not conn.task.done():
                        await conn.emit("error", text="A task is already running.")
                    else:
                        conn.task_id = msg.get("run_id") or hex(int(time.time() * 1000))[2:]
                        thread_id = msg.get("thread_id") or conn.task_id
                        followup = bool(msg.get("followup"))
                        prior_turns = msg.get("prior_turns") if isinstance(msg.get("prior_turns"), list) else None
                        conn.task = asyncio.create_task(
                            srv.run_task(
                                conn,
                                msg.get("text", ""),
                                msg.get("tab"),
                                thread_id=thread_id,
                                followup=followup,
                                prior_turns=prior_turns,
                            )
                        )
                elif t == "stop":
                    if conn.task and not conn.task.done():
                        conn.task.cancel()
                    else:
                        await conn.emit("end")
                elif t in (
                    "cdp_status", "cdp_reconnect", "pause", "set_incognito", "models", "select_model", "save_endpoint",
                    "clear_key", "login", "logout", "transcribe",
                    "history_domains", "history_timeline", "history_domain_detail", "history_request_detail", "history_clear",
                ):
                    job = asyncio.create_task(srv.handle_request(conn, msg))
                    side.add(job)
                    job.add_done_callback(side.discard)
                elif msg.get("id"):
                    await conn.send({"type": "reply", "id": msg["id"], "ok": False, "error": f"unsupported message type: {t}"})
        except WebSocketDisconnect:
            pass
        finally:
            srv.conns.discard(conn)
            conn.close()

    return app


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(
        create_app(),
        host=os.environ.get("BRIDGE_HOST", "127.0.0.1"),
        port=int(os.environ.get("BRIDGE_PORT", "8765")),
        log_level="info",
    )
