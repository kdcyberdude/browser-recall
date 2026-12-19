"""browser-recall as the recall layer: a client for its MCP HTTP endpoint (JSON-RPC over POST /mcp) and a launcher
for its daemon against a Chromium with a remote-debugging port. The daemon records the browser over CDP, builds the
endpoint cards and serves recall_lookup / recall_replay (same schemas and output strings as tools.py's Python path).

One MCP session = one episode: `bind` gives it the page's CDP target id, the site-name -> origin map and the card
stores it reads / writes; `record` turns the traffic since the last bind/record into cards in the write store.

The browser-recall checkout is found at $BROWSER_RECALL_DIR, inside the project, or beside the project checkout. It also
holds the in-page JS shared by both sides (daemon/replay-page-js.json, see `page_js`).

The daemon runs under $PI_NODE (the Node pi runs on), else `node` on PATH: its native addon (better-sqlite3) only works
under the Node it was built with, so install browser-recall's node_modules with that same Node.
"""
from __future__ import annotations

import asyncio
import json
import os
import shutil
import socket
import subprocess
import tempfile
import time
import urllib.request
from functools import lru_cache
from pathlib import Path

LIVE_RECALL_VERSION = "episode-v1"
_PROJECT_ROOT = Path(__file__).resolve().parents[3]
_BUNDLED_RECALL = _PROJECT_ROOT / "browser-recall"


def _find_browser_recall() -> Path:
    """$BROWSER_RECALL_DIR, else the first checkout holding daemon/replay-page-js.json: inside the project, the project
    itself (this package vendored as browser-recall/server/recall_agent), or beside the project."""
    if os.environ.get("BROWSER_RECALL_DIR"):
        return Path(os.environ["BROWSER_RECALL_DIR"])
    for cand in (_BUNDLED_RECALL, _PROJECT_ROOT, _PROJECT_ROOT.parent / "browser-recall"):
        if (cand / "daemon" / "replay-page-js.json").is_file():
            return cand
    return _BUNDLED_RECALL if _BUNDLED_RECALL.exists() else _PROJECT_ROOT.parent / "browser-recall"


BROWSER_RECALL = _find_browser_recall()


@lru_cache(maxsize=None)
def page_js() -> dict[str, str]:
    """The in-page JS shared with the daemon's replay: PAGE_JS (snapshot/render text rules), TOKEN_JS, FORM_JS,
    FETCH_JS, RENDER_JS (PAGE_JS embedded) and CSP, from the one source file in browser-recall."""
    d = json.loads((BROWSER_RECALL / "daemon" / "replay-page-js.json").read_text(encoding="utf-8"))
    d["RENDER_JS"] = d["RENDER_JS"].replace("__PAGE_JS__", d["PAGE_JS"])
    return d


def free_port() -> int:
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    p = s.getsockname()[1]
    s.close()
    return p


class RecallMCP:
    """One MCP session (one episode / agent). Blocking HTTP calls run in a thread from async code."""

    def __init__(self, url: str, timeout: float = 120.0):
        self.url, self.timeout, self.sid, self._id = url, timeout, None, 0

    def _rpc(self, method: str, params: dict | None = None):
        self._id += 1
        body = json.dumps({"jsonrpc": "2.0", "id": self._id, "method": method, "params": params or {}}).encode()
        headers = {"content-type": "application/json", **({"mcp-session-id": self.sid} if self.sid else {})}
        req = urllib.request.Request(self.url, data=body, method="POST", headers=headers)
        with urllib.request.urlopen(req, timeout=self.timeout) as r:
            if method == "initialize":
                self.sid = r.headers.get("mcp-session-id")
            msg = json.loads(r.read())
        if "error" in msg:
            raise RuntimeError(msg["error"]["message"])
        return msg["result"]

    async def rpc(self, method: str, params: dict | None = None):
        return await asyncio.to_thread(self._rpc, method, params)

    async def initialize(self) -> "RecallMCP":
        await self.rpc("initialize", {"protocolVersion": "2025-03-26", "capabilities": {},
                                      "clientInfo": {"name": "recall-agent", "version": "0"}})
        return self

    async def tools(self) -> list[dict]:
        return (await self.rpc("tools/list"))["tools"]

    async def call(self, name: str, args: dict) -> str:
        r = await self.rpc("tools/call", {"name": name, "arguments": args})
        return r["content"][0]["text"]

    async def bind(self, *, target_id: str | None = None, sites: dict[str, str] | None = None,
                   stores: list[str] | None = None, write_store: str | None = None,
                   max_resp_get: int | None = None, live: bool | None = None) -> dict:
        """Bind this session to a page (CDP target id), sites and card stores; starts a recording window. live: every
        recall_lookup first records the page's traffic so far, so the episode's own requests are cards (real use)."""
        args = {"target_id": target_id, "sites": sites, "stores": stores, "write_store": write_store,
                "max_resp_get": max_resp_get, "live": live}
        r = await self.rpc("recall/bind", {k: v for k, v in args.items() if v is not None})
        if not r.get("ok"):
            raise RuntimeError(f"recall/bind failed: {r.get('error')}")
        if live and (r.get("live") is not True or r.get("live_version") != LIVE_RECALL_VERSION):
            raise RuntimeError(f"Recall daemon did not enable live recording {LIVE_RECALL_VERSION} for this episode")
        return r

    async def record(self, note: str = "", store: str | None = None) -> dict:
        """Cards from the bound page's traffic since the last bind/record, written to `store` (default: write_store)."""
        r = await self.rpc("recall/record", {"note": note, **({"store": store} if store else {})})
        if not r.get("ok"):
            raise RuntimeError(f"recall/record failed: {r.get('error')}")
        return r

    async def cards(self, site: str | None = None) -> list[dict]:
        """[{card, text}] visible to this session (its stores, latest per id)."""
        return await self.rpc("recall/cards", {"site": site} if site else {})

    async def close(self):
        """End the session (drops its binding in the daemon)."""
        if self.sid:
            req = urllib.request.Request(self.url, method="DELETE", headers={"mcp-session-id": self.sid})
            try:
                await asyncio.to_thread(urllib.request.urlopen, req, None, 10)
            except Exception:
                pass


class Daemon:
    """A browser-recall daemon recording the Chromium on `cdp_port`, with its own temp DB and MCP HTTP port.
    profile "network" records what the cards need (network + navigation); "full" also AX snapshots, interactions,
    WebSockets and the knowledge extractor."""

    def __init__(self, cdp_port: int, profile: str = "network", workdir: str | None = None):
        self.cdp_port, self.profile = cdp_port, profile
        self._own_dir = workdir is None
        self.dir = workdir or tempfile.mkdtemp(prefix="recall_daemon_")
        self.db = os.path.join(self.dir, "recall.db")
        self.mcp_port, self.health_port = free_port(), free_port()
        self.proc: subprocess.Popen | None = None

    def config(self) -> dict:
        capture = {"captureIncognito": True,  # Playwright contexts are non-default browser contexts
                   "dedupeIdenticalNetworkMs": 0, "dedupeApiMs": 0, "dedupeDocMs": 0, "dedupeStaticMs": 0}
        if self.profile == "network":
            capture.update(captureAx=False, captureInteractions=False, captureWebSockets=False)
        return {"browsers": [{"name": "pw", "port": self.cdp_port, "enabled": True}],
                "storage": {"dbPath": self.db}, "health": {"port": self.health_port},
                "capture": capture, "knowledge": {"enabled": self.profile == "full"},
                "mcp": {"enabled": True, "httpPort": self.mcp_port, "stdioChild": False},
                "observability": {"logLevel": "warn"}}

    def start(self, timeout: float = 30.0) -> "Daemon":
        if not (BROWSER_RECALL / "node_modules").is_dir():
            raise RuntimeError(f"browser-recall not installed at {BROWSER_RECALL} (run npm install there, "
                               "or set BROWSER_RECALL_DIR)")
        cfg = os.path.join(self.dir, "config.json")
        Path(cfg).write_text(json.dumps(self.config()))
        env = {**os.environ, "RECALL_CONFIG_PATH": cfg, "RECALL_DB_PATH": self.db}
        self._log = open(os.path.join(self.dir, "daemon.log"), "w")
        node = os.environ.get("PI_NODE") or shutil.which("node") or "node"
        self.proc = subprocess.Popen([node, "daemon/index.js"], cwd=BROWSER_RECALL, env=env, stdout=self._log,
                                     stderr=subprocess.STDOUT)
        end = time.time() + timeout
        while time.time() < end:
            if self.proc.poll() is not None:
                break
            try:
                h = json.loads(urllib.request.urlopen(f"http://127.0.0.1:{self.health_port}/health", timeout=1).read())
                if (h.get("metrics") or h).get("connected_browsers", 0) >= 1 or h.get("connected_browsers", 0) >= 1:
                    return self
            except Exception:
                pass
            time.sleep(0.2)
        code = self.proc.poll()
        self.stop(keep_dir=True)  # keep the log the error points to
        tail = Path(self._log.name).read_text(errors="replace")[-2000:]
        if code is None:
            raise RuntimeError(f"browser-recall daemon did not connect to the browser in {timeout:.0f}s; see "
                               f"{self._log.name}:\n{tail}")
        hint = (f" (crashed: is browser-recall's better-sqlite3 built for {node}? `npm rebuild` there with it)"
                if code < 0 else "")
        raise RuntimeError(f"browser-recall daemon ({node}) exited with code {code}{hint}; see {self._log.name}:\n{tail}")

    @property
    def mcp_url(self) -> str:
        return f"http://127.0.0.1:{self.mcp_port}/mcp"

    async def session(self) -> RecallMCP:
        """A new MCP session (one per episode)."""
        return await RecallMCP(self.mcp_url).initialize()

    def stop(self, keep_dir: bool = False):
        if self.proc:
            self.proc.terminate()
            try:
                self.proc.wait(10)
            except subprocess.TimeoutExpired:
                self.proc.kill()
            self.proc = None
            self._log.close()
        if self._own_dir and not keep_dir:
            shutil.rmtree(self.dir, ignore_errors=True)
