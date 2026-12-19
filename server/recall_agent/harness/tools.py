"""Tool schemas (OpenAI function format) and their implementations."""
from __future__ import annotations

import asyncio
import json
import os
import sys
import tempfile

from .browser import BrowserSession
from .recall_client import RecallMCP
from .recorder import RecallStore, render_card
from .replay import replay


def _fn(name: str, desc: str, props: dict, required: list[str]) -> dict:
    return {"type": "function", "function": {"name": name, "description": desc, "parameters": {
        "type": "object", "properties": props, "required": required, "additionalProperties": False}}}


_S = {"type": "string"}
TOOLS = [
    _fn("browser_open", "Open a URL (absolute, or relative to the current page). Returns a compact page snapshot.",
        {"url": _S}, ["url"]),
    _fn("browser_click", "Click the element with this ref (e.g. e12) from the latest snapshot. Returns a snapshot.",
        {"ref": _S}, ["ref"]),
    _fn("browser_type", "Fill text into the input/textarea with this ref; submit=true presses Enter. Returns a snapshot.",
        {"ref": _S, "text": _S, "submit": {"type": "boolean"}}, ["ref", "text"]),
    _fn("browser_select", "Choose an option (by value or label) in the select with this ref. Returns a snapshot.",
        {"ref": _S, "value": _S}, ["ref", "value"]),
    _fn("browser_snapshot", "Snapshot of the current page: title, url, interactive elements with refs, main text. "
        "A long page comes in parts (the snapshot says so): part=2, 3, … shows the rest.",
        {"part": {"type": "integer"}}, []),
    _fn("recall_lookup", "Find up to 5 recorded endpoint cards on this site that match an intent. "
        "Each card shows method, URL pattern, params (name/source/type/example), CSRF handling, effect and success check.",
        {"site": _S, "intent": _S}, ["site", "intent"]),
    _fn("recall_replay", "Replay a recorded endpoint card with new params inside the live logged-in page "
        "(CSRF token refreshed automatically). Returns status, trimmed response and whether the success check passed. "
        "A page response is its main text, one line per row, links as `text [/path]`, field values as [value].",
        {"card_id": _S, "params": {"type": "object"}}, ["card_id", "params"]),
    _fn("python", "Run Python code in a sandboxed subprocess (20 s timeout, no network). Returns stdout/stderr.",
        {"code": _S}, ["code"]),
]
TOOL_NAMES = [t["function"]["name"] for t in TOOLS]
BROWSER_TOOLS = {"browser_open", "browser_click", "browser_type", "browser_select", "browser_snapshot"}

_NO_NET = ("import socket as _s\n"
           "def _blocked(*a, **k): raise OSError('network disabled in sandbox')\n"
           "_s.socket.connect = _s.socket.connect_ex = _s.create_connection = _blocked\n"
           "del _s\n")


async def run_python(code: str, timeout: float = 20.0) -> str:
    env = {k: v for k, v in os.environ.items() if k in ("PATH", "LANG", "HOME", "TMPDIR")}
    env.update(http_proxy="http://127.0.0.1:9", https_proxy="http://127.0.0.1:9", no_proxy="")
    with tempfile.TemporaryDirectory() as d:
        proc = await asyncio.create_subprocess_exec(sys.executable, "-I", "-c", _NO_NET + code, cwd=d, env=env,
                                                    stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
        try:
            out, err = await asyncio.wait_for(proc.communicate(), timeout)
        except asyncio.TimeoutError:
            proc.kill()
            await proc.wait()
            return f"error: timed out after {timeout:.0f}s"
    s = out.decode(errors="replace")[-3000:]
    if err:
        s += "\nstderr:\n" + err.decode(errors="replace")[-1500:]
    return s.strip() or "(no output)"


class ToolEnv:
    """Binds the tools to one episode's browser session and recall layer: a RecallMCP session bound to the episode's
    page (browser-recall: cards and replay served by the daemon) or a RecallStore (the Python recorder path,
    config recall_backend="python"). Both give the same tool output strings."""

    def __init__(self, session: BrowserSession, store: RecallStore | RecallMCP, sites: dict[str, str] | None = None):
        self.session, self.store, self.sites = session, store, sites or {}
        self.done, self.answer = False, None
        self.n_replays = self.n_replay_failures = 0
        self._browser_lock = asyncio.Lock()

    async def call(self, name: str, args: dict) -> str:
        # One page per episode: browser calls from one turn (pi runs a turn's tool calls in parallel) go one at a time,
        # else a second navigation aborts the first (ERR_ABORTED) and the agent concludes the page is unreachable.
        if name in BROWSER_TOOLS:
            async with self._browser_lock:
                return await self._call(name, args)
        return await self._call(name, args)

    async def _call(self, name: str, args: dict) -> str:
        s = self.session
        try:
            if name == "browser_open":
                return await s.open(args["url"])
            if name == "browser_click":
                return await s.click(args["ref"])
            if name == "browser_type":
                return await s.type(args["ref"], args["text"], bool(args.get("submit", False)))
            if name == "browser_select":
                return await s.select(args["ref"], args["value"])
            if name == "browser_snapshot":
                return await s.snapshot(part=int(args.get("part") or 1))
            if name == "recall_lookup" and isinstance(self.store, RecallMCP):
                return await self.store.call("recall_lookup", {"site": args["site"], "intent": args.get("intent", "")})
            if name == "recall_lookup":
                cards = self.store.lookup(args["site"], args.get("intent", ""))
                if cards:
                    return "\n\n".join(render_card(c) for c in cards)
                known = sorted({c["site"] for c in self.store.all()})
                return f"no cards recorded for site {args['site']!r}" + (f"; sites with cards: {', '.join(known)}" if known else "")
            if name == "recall_replay" and isinstance(self.store, RecallMCP):
                return await self._replay_mcp(args)
            if name == "recall_replay":
                self.n_replays += 1
                card = self.store.get(args["card_id"])
                if card is None:
                    self.n_replay_failures += 1
                    return f"error: unknown card_id {args['card_id']!r}"
                params = args.get("params") or {}
                if isinstance(params, str):
                    params = json.loads(params)
                keep = {p["name"] for c in self.store.all(card["site"]) for p in c["params"]}  # ids a card can take
                r = await replay(s.page, card, params, self.sites.get(card["site"]), keep_ids=keep)
                if not r.get("ok"):
                    self.n_replay_failures += 1
                if r.get("error"):
                    return f"error: {r['error']}"
                ok = "unverified" if r["ok"] is None else r["ok"]
                return (f"status: {r['status']}  check_passed: {ok}  final_url: {r['url']}  csrf_refreshed: {r['csrf_refreshed']}\n"
                        f"response: {r['response']}")
            if name == "python":
                return await run_python(args["code"])

            return f"error: unknown tool {name!r}; available: {TOOL_NAMES}"
        except KeyError as e:
            return f"error: missing argument {e}"
        except Exception as e:
            return f"error: {type(e).__name__}: {str(e).splitlines()[0][:300] if str(e) else ''}"

    async def _replay_mcp(self, args: dict) -> str:
        """recall_replay through the daemon; argument errors and the counters as on the Python path."""
        self.n_replays += 1
        card_id = args["card_id"]
        params = args.get("params") or {}
        if isinstance(params, str):
            try:
                params = json.loads(params)
            except json.JSONDecodeError:
                if not any(c["card"]["id"] == card_id for c in await self.store.cards()):
                    self.n_replay_failures += 1
                    return f"error: unknown card_id {card_id!r}"
                raise
        out = await self.store.call("recall_replay", {"card_id": card_id, "params": params})
        if out.startswith("error: ") or "  check_passed: True  " not in out.split("\n", 1)[0]:
            self.n_replay_failures += 1
        return out
