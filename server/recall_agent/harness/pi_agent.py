"""RecallBench episodes on the pi harness (`eval --harness pi`): pi (@earendil-works/pi-coding-agent) runs the agent
loop, its context compaction and retries; our tools reach it over MCP.

Per episode:
  - The browser layer (eval --pi-browser; PLAYWRIGHT_MCP_VERSION and below): by default the official Playwright MCP
    server (stdio, started by pi) attached over CDP to the episode's own signed-in tab, through bin/cdp-scope.mjs;
    with --pi-browser halo our own browser tools on EpisodeServer's /mcp/browser endpoint (below).
  - EpisodeServer (one HTTP server in this process, started on first use) serves two MCP endpoints bound to the
    episode's ToolEnv: /mcp/browser/<tok> (browser_navigate, browser_navigate_back, browser_snapshot, browser_click,
    browser_type, browser_select_option on the episode's BrowserSession: the tuned snapshot format, parts, notices) and
    /mcp/recall/<tok> (recall_lookup, recall_replay: browser-recall's own tool definitions and outputs, relayed through
    the episode's bound daemon session). /api/<tok>/{lookup,replay,fetch} serves the `recall` CLI that bash scripts
    use: replays and any other request run inside the live tab, so the session cookies are attached by the browser.
  - pi runs in RPC mode with our extension (pi-harness/extension/halo.ts: MCP tools under their own names),
    pi's default read/write/edit/bash, pi's own default system prompt (our facts are tool snippets/guidelines in the
    extension) and pi's compaction (PI_SETTINGS).
  - The driver sends the user prompt and accepts an ordinary final reply. It nudges empty turns, stops at the step
    limit, and converts the event stream into eval rows (trajectory in OpenAI message format
    with reasoning, steps, tool calls, tokens, model/tool time).

The pi checkout is $PI_HARNESS_DIR, else halo/pi-harness (npm install there). Node >= 22.19: $PI_NODE, else `node`.
"""
from __future__ import annotations

import asyncio
import contextlib
import hashlib
import json
import os
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
import time
from collections import Counter
from pathlib import Path

from .recall_client import RecallMCP, free_port

# Bumped when the pi harness changes what an episode does without changing the prompt, tools or settings (harness_rev).
PI_HARNESS_VERSION = "8"  # 8: the browser layer is the official Playwright MCP by default (eval --pi-browser halo: ours), attached to the episode's context through bin/cdp-scope.mjs, as the episode's uid under uid-drop. 7: bash as an unprivileged uid where Landlock is missing but we are root (uid-drop); read/write/edit confined to the sandbox's paths (extension). 6: allowlisted env (no keys), per-episode HOME/TMPDIR, bash in bin/sandbox (Landlock). 5: 5: tool descriptions name other tools by their pi names (mcp__<server>__<tool>). 4: 4: pi's built-in MCP (exposure direct, tools mcp__<server>__<tool>), facts in the tool descriptions, newest image only, screenshot tool on by default when the server takes images. 3: 3: tool results capped at 16000 chars, max_tokens clamped to fit the window. 2: pi's own default system prompt; facts on the tools (extension/halo.ts)
PI_DIR = Path(os.environ.get("PI_HARNESS_DIR") or Path(__file__).resolve().parents[3] / "pi-harness")
PI_CLI = "node_modules/@earendil-works/pi-coding-agent/dist/cli.js"

# Browser layer (eval --pi-browser). "playwright", the default since harness 8: the official Microsoft Playwright MCP
# server (@playwright/mcp, pinned), unmodified: its default tools, names, descriptions and snapshot mode, as pi's
# "browser" MCP server (stdio). It attaches over CDP to the episode's own Chromium context (the signed-in tab that
# browser-recall records and `recall fetch/replay` run in) through bin/cdp-scope.mjs, which hides the other episodes'
# contexts of the shared Chromium. Where bash runs as an unprivileged uid (uid-drop) the server runs as that uid too
# (browser_run_code_unsafe runs Node in it). "halo": our own browser tools (BROWSER_TOOL_DEFS below, served by
# EpisodeServer), kept so earlier rows stay reproducible. The recall MCP server and the `recall` CLI are the same in both.
PLAYWRIGHT_MCP_VERSION = "0.0.86"
BROWSER_LAYERS = ("playwright", "halo")
DEFAULT_BROWSER = "playwright"
CDP_SCOPE = PI_DIR / "bin" / "cdp-scope.mjs"


def playwright_mcp_dir() -> Path:
    """The @playwright/mcp package: $HALO_PLAYWRIGHT_MCP_DIR (the Modal image installs it outside /root, readable by
    the episode's uid), else pi-harness/node_modules/@playwright/mcp."""
    return Path(os.environ.get("HALO_PLAYWRIGHT_MCP_DIR") or PI_DIR / "node_modules" / "@playwright" / "mcp")


def playwright_mcp_cli() -> Path:
    d = playwright_mcp_dir()
    try:
        v = json.loads((d / "package.json").read_text())["version"]
    except OSError:
        raise RuntimeError(f"@playwright/mcp not installed at {d} (npm ci in pi-harness, or set HALO_PLAYWRIGHT_MCP_DIR)")
    if v != PLAYWRIGHT_MCP_VERSION:
        raise RuntimeError(f"@playwright/mcp at {d} is {v}, the harness pins {PLAYWRIGHT_MCP_VERSION}")
    return d / "cli.js"


def browser_layer(browser: str = DEFAULT_BROWSER) -> str:
    """What a row records as its browser layer: "playwright-mcp@<version>" or "halo"."""
    if browser not in BROWSER_LAYERS:
        raise ValueError(f"browser layer must be one of {BROWSER_LAYERS}, not {browser!r}")
    return f"playwright-mcp@{PLAYWRIGHT_MCP_VERSION}" if browser == "playwright" else "halo"


def playwright_mcp_args(cdp_endpoint: str) -> list[str]:
    """Playwright MCP's command-line options: only the CDP endpoint (everything else at its defaults)."""
    return ["--cdp-endpoint", cdp_endpoint]


# System prompt: pi's own default (preamble, tools, rules, docs, cwd), the same for every model. What the model must
# know about done, the signed-in browser and the `recall` CLI is on the tools, as promptSnippet/promptGuidelines in
# extension/halo.ts; harness_rev hashes that file.
EXTENSION = PI_DIR / "extension" / "halo.ts"

# pi settings (agent-dir settings.json). Compaction: pi starts it when context tokens > contextWindow - reserveTokens,
# i.e. above 32768 - 16384 = 16384 tokens (the owner's ~16k; pi's default reserve), and keeps the newest
# keepRecentTokens unsummarized (pi's default 20000 would be above the trigger and keep everything). cacheWarming off:
# no extra requests to the server.
# Frontier rows at (near) native window (research/fair-browser-eval.md): HALO_PI_CONTEXT_WINDOW / HALO_PI_MAX_OUTPUT_TOKENS
# override both for the whole process; harness_rev hashes them, so such rows group apart from the 32k ones.
CONTEXT_WINDOW = int(os.environ.get("HALO_PI_CONTEXT_WINDOW") or 65536)
MAX_OUTPUT_TOKENS = int(os.environ.get("HALO_PI_MAX_OUTPUT_TOKENS") or 8192)
PI_SETTINGS = {"compaction": {"enabled": True, "reserveTokens": 12288, "keepRecentTokens": 2000},
               "cacheWarming": "off", "retry": {"enabled": True, "maxRetries": 3}}

NUDGE = "Continue: call a tool, or call done when the task is finished."
MAX_NUDGES = 3
# No-progress guard (owner, Dec 5: no step limit; stop only an agent that loops without progress). The episode ends
# when the last LOOP_WINDOW tool calls hold at most LOOP_DISTINCT distinct (name, arguments) pairs.
LOOP_WINDOW, LOOP_DISTINCT = 12, 3


def looping(traj: list[dict]) -> bool:
    calls = [(tc["function"]["name"], tc["function"].get("arguments"))
             for m in traj if m.get("role") == "assistant" for tc in (m.get("tool_calls") or [])]
    return len(calls) >= LOOP_WINDOW and len(set(map(str, calls[-LOOP_WINDOW:]))) <= LOOP_DISTINCT
TEXT_DONE = re.compile(r'\bdone\s*(?:\(\s*)?(\{.*?\})?\s*\)?\s*\.?\s*$', re.S)


def _tool(name: str, desc: str, props: dict, required: list[str], **extra) -> dict:
    return {"name": name, "description": desc, "inputSchema": {
        "type": "object", "properties": props, "required": required, "additionalProperties": False}, **extra}


_REF = {"type": "string", "description": "Element ref from the latest snapshot, e.g. e12."}
_SNAP = ("Returns the page as text: title, url, a notice line if the page shows a status message, the interactive "
         "elements with refs such as [e12], then the page text.")
_RO = {"annotations": {"readOnlyHint": True, "openWorldHint": False}}
BROWSER_TOOL_DEFS = [
    _tool("browser_navigate", "Load a URL in the browser tab. The browser is already signed in to the task's sites. "
          "`url` is absolute, or relative to the current page. " + _SNAP,
          {"url": {"type": "string"}}, ["url"]),
    _tool("browser_navigate_back", "Go back one entry in the tab's history. Returns the page as browser_snapshot does.",
          {}, []),
    _tool("browser_snapshot", "Read the current page. " + _SNAP + " Refs are valid until the page changes; "
          "browser_click, browser_type and browser_select_option take them. A long page is split into parts; the "
          "snapshot says how many there are, and `part` selects one.",
          {"part": {"type": "integer", "minimum": 1, "description": "Which part of a long page to read. Default 1."}}, [],
          **_RO),
    _tool("browser_click", "Click the element with this ref. Returns the page after the click as browser_snapshot does.",
          {"ref": _REF}, ["ref"]),
    _tool("browser_type", "Replace the content of a text field with `text`. With `submit` true, press Enter afterwards. "
          "Returns the page as browser_click does.",
          {"ref": {"type": "string", "description": "Ref of an input or textarea from the latest snapshot."},
           "text": {"type": "string"}, "submit": {"type": "boolean", "description": "Press Enter after typing. Default false."}},
          ["ref", "text"]),
    _tool("browser_select_option", "Choose one option of a dropdown by its label or value. Returns the page as "
          "browser_click does.",
          {"ref": {"type": "string", "description": "Ref of a dropdown from the latest snapshot."},
           "value": {"type": "string", "description": "Label or value of the option."}}, ["ref", "value"]),
]
BROWSER_TOOLS = {t["name"] for t in BROWSER_TOOL_DEFS}
RECALL_CLI_NOTE = ("In bash, the `recall` command uses the browser's signed-in session: `recall lookup` and `recall replay` "
                   "do what recall_lookup and recall_replay do, `recall fetch URL` sends any request from the open tab "
                   "(`recall --help`).")
from .recall_mcp import RECALL_PROMPT_NOTE
# pi's built-in MCP names a server's tool mcp__<server>__<tool>; rows count tools under the server's own name
_MCP_NAME = re.compile(r"^mcp__[A-Za-z0-9_]+?__(?=(?:browser_|recall_|query$|request$))")


def tool_name(name: str) -> str:
    """The tool's own name: mcp__browser__browser_click -> browser_click (rows stay comparable across harnesses)."""
    return _MCP_NAME.sub("", name or "")
_TO_TOOLENV = {"browser_navigate": "browser_open", "browser_select_option": "browser_select"}  # ToolEnv's names
# On-demand screenshot (eval --pi-screenshots; by default on when the server takes images). 1280x800 px = 640 Inkling image tokens (one token per
# 40x40 patch, research/cua-setups.md). The model must be served with images enabled (SGLang --enable-multimodal).
SCREENSHOT_W, SCREENSHOT_H = 1280, 800
SCREENSHOT_TOOL_DEF = _tool("browser_take_screenshot", f"Take a screenshot of the visible part of the page "
                            f"({SCREENSHOT_W}x{SCREENSHOT_H} pixels). Returns the image.", {}, [], **_RO)
BROWSER_TOOLS = BROWSER_TOOLS | {SCREENSHOT_TOOL_DEF["name"]}
DONE_TOOL = {"name": "done", "parameters": {"status": ["success", "infeasible"], "answer": "string|number|list"}}


def pi_settings_dict(screenshots: bool = False, provider: str | None = None, browser: str = DEFAULT_BROWSER) -> dict:
    """What harness_rev hashes for a pi run (prompt, tools, settings, versions; provider openai-codex: its settings;
    the browser layer: our tool definitions, or Playwright MCP's version, options and the CDP scope)."""
    if browser == "playwright":
        tools = {"browser": browser_layer(browser), "browser_args": playwright_mcp_args("<episode cdp-scope endpoint>"),
                 "cdp_scope": _file_sha(CDP_SCOPE), "images": screenshots}
    else:
        tools = {**({"screenshot_tool": SCREENSHOT_TOOL_DEF} if screenshots else {}), "browser_tools": BROWSER_TOOL_DEFS}
    return {**tools, **({"codex_settings": CODEX_SETTINGS} if provider == CODEX_PROVIDER else {}),
            "extension": _extension_sha(), "recall_cli_note": RECALL_CLI_NOTE, "done": DONE_TOOL,
            "settings": PI_SETTINGS, "context_window": CONTEXT_WINDOW, "max_output_tokens": MAX_OUTPUT_TOKENS,
            "pi": pi_version(), "version": PI_HARNESS_VERSION, "nudge": NUDGE}


_PNG_1PX = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="


async def server_takes_images(base_url: str, model: str, api_key_env: str = "OPENAI_API_KEY") -> bool:
    """Whether the server accepts an image part (SGLang without --enable-multimodal answers 400 "Model only supports
    text input"): one 1-token request with a 1x1 PNG."""
    import httpx

    body = {"model": model, "max_tokens": 1, "messages": [{"role": "user", "content": [
        {"type": "text", "text": "ok"}, {"type": "image_url", "image_url": {"url": f"data:image/png;base64,{_PNG_1PX}"}}]}]}
    try:
        async with httpx.AsyncClient(timeout=60) as c:
            r = await c.post(base_url.rstrip("/") + "/chat/completions", json=body,
                             headers={"Authorization": f"Bearer {os.environ.get(api_key_env) or 'EMPTY'}"})
        return r.status_code == 200
    except httpx.HTTPError:
        return False


# what pi's process may see of the caller's environment (plus LC_*, the provider key and our own settings)
_ENV_PASS = {"PATH", "LANG", "TERM", "USER", "LOGNAME", "SHELL", "NODE_OPTIONS", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE"}
_SANDBOX_RO = ["/usr", "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/libx32", "/etc"]


def sandbox_spec(episode_dir: Path, urls: list[str], uid: int | None = None, extra_ro: list[str] | None = None) -> dict:
    """bin/sandbox policy for one episode's bash: read system dirs and the recall CLI, read/write only the episode's
    own folder (work, HOME, TMPDIR) and /dev, TCP connect only to the ports of `urls` (the harness API and the
    episode's sites): not the browser's debugging port, the recall daemon, the model server or other episodes.
    `uid` (mode "uid-drop"): the unprivileged uid (and gid) bash runs as."""
    from urllib.parse import urlsplit

    ports = sorted({p for u in urls if (p := urlsplit(u).port or (443 if u.startswith("https") else 80))})
    # the interpreters bash finds on PATH (this venv's python, its base install, node): Landlock hosts denied them
    # (pyvenv.cfg, node), which broke python3, node and the recall CLI; uid-drop never restricted them
    runtimes = {sys.prefix, sys.base_prefix, str(Path(os.path.realpath(node_bin())).parent.parent)}
    spec = {"ro": _SANDBOX_RO + [str(PI_DIR / "bin"), *sorted(runtimes), *(extra_ro or [])], "rw": [str(episode_dir), "/dev"], "connect": ports}
    if uid is not None:
        spec.update(uid=uid, gid=uid)
    return spec


# uid-drop: each episode's bash gets its own uid (and gid) from this range, so concurrent episodes (cold and warm of
# one task) cannot read each other's folders; no passwd entry is needed
SANDBOX_UID_BASE, SANDBOX_UID_SPAN = 200000, 100000
_SANDBOX_UIDS: set[int] = set()


def _new_sandbox_uid() -> int:
    while (uid := SANDBOX_UID_BASE + secrets.randbelow(SANDBOX_UID_SPAN)) in _SANDBOX_UIDS:
        pass
    _SANDBOX_UIDS.add(uid)
    return uid


def _hidden_paths() -> list[str]:
    """What an episode's bash must not reach in mode uid-drop: the repo (graders, task generators), the Codex login,
    the sites' DBs, the recall daemon's DB and card stores."""
    tmp = Path(tempfile.gettempdir())
    paths = [PI_DIR.parent, Path.home() / ".codex", *[Path(p) for p in [os.environ.get("CODEX_HOME")] if p]]
    paths += [*tmp.glob("recall_sites_*"), *tmp.glob("recall_daemon_*")]
    return [str(p) for p in paths if p.exists()]


def uid_drop_leaks(uid: int) -> list[str]:
    """The hidden paths (_hidden_paths) that `uid` can still list, enter or read, checked as that uid through
    bin/sandbox itself (test -r / -x use the real uid). Empty when Unix permissions hide them all."""
    hidden = _hidden_paths()
    if not hidden:
        return []
    script = 'for p in "$@"; do if [ -r "$p" ] || { [ -d "$p" ] && [ -x "$p" ]; }; then echo "$p"; fi; done'
    r = subprocess.run([str(PI_DIR / "bin" / "sandbox"), "/bin/sh", "-c", script, "sh", *hidden], capture_output=True,
                       text=True, timeout=30, cwd="/", env={"PATH": "/usr/bin:/bin", "HALO_SANDBOX": json.dumps({"uid": uid, "gid": uid})})
    if r.returncode != 0:
        raise RuntimeError(f"sandbox uid-drop failed: {r.stderr.strip()[-300:]}")
    return r.stdout.split()


def uid_unreadable(uid: int, paths: list[str]) -> list[str]:
    """The paths `uid` cannot read (checked as that uid through bin/sandbox, as uid_drop_leaks)."""
    script = 'for p in "$@"; do [ -r "$p" ] || echo "$p"; done'
    r = subprocess.run([str(PI_DIR / "bin" / "sandbox"), "/bin/sh", "-c", script, "sh", *paths], capture_output=True,
                       text=True, timeout=30, cwd="/", env={"PATH": "/usr/bin:/bin", "HALO_SANDBOX": json.dumps({"uid": uid, "gid": uid})})
    if r.returncode != 0:
        raise RuntimeError(f"sandbox uid-drop failed: {r.stderr.strip()[-300:]}")
    return r.stdout.split()


def playwright_mcp_server(episode_dir: Path, work: Path, home: Path, etmp: Path, cdp_endpoint: str,
                          uid: int | None = None) -> dict:
    """pi's stdio MCP config for the episode's Playwright MCP: `env -i` (only PATH, HOME, TMPDIR, LANG: no provider
    key, no PI_HALO_*), then bin/sandbox wherever bash gets one (uid-drop: the episode's uid; Landlock: system dirs,
    node and the package readable, the episode's folder writable, TCP only to the CDP scope), then node cli.js with
    playwright_mcp_args. cwd is the agent's work folder: Playwright MCP's workspace root (file upload and saved
    files stay inside it)."""
    from urllib.parse import urlsplit

    node = node_bin()
    cli = playwright_mcp_cli()
    env = {"PATH": f"{Path(node).parent}:/usr/local/bin:/usr/bin:/bin", "HOME": str(home), "TMPDIR": str(etmp),
           "LANG": os.environ.get("LANG") or "C.UTF-8"}
    cmd = [node, str(cli), *playwright_mcp_args(cdp_endpoint)]
    if sandbox_mode() != "none":
        pkg_root = cli.parent.parent.parent if cli.parent.parent.name == "@playwright" else cli.parent
        spec = {"ro": _SANDBOX_RO + [str(Path(os.path.realpath(node)).parent.parent), str(pkg_root)],
                "rw": [str(episode_dir), "/dev"], "connect": [urlsplit(cdp_endpoint).port]}
        if uid is not None:
            spec.update(uid=uid, gid=uid)
        env["HALO_SANDBOX"] = json.dumps(spec)
        cmd = [str(PI_DIR / "bin" / "sandbox"), *cmd]
    return {"command": "/usr/bin/env", "args": ["-i", *(f"{k}={v}" for k, v in env.items()), *cmd], "cwd": str(work)}


async def start_cdp_scope(cdp_port: int, context_id: str, allow_dirs: list[str]) -> tuple[asyncio.subprocess.Process, str]:
    """bin/cdp-scope.mjs for one episode: a CDP endpoint showing only browser context `context_id` of the Chromium on
    cdp_port. Returns the process (ends when its stdin closes) and the endpoint URL."""
    proc = await asyncio.create_subprocess_exec(node_bin(), str(CDP_SCOPE), "--upstream", f"http://127.0.0.1:{cdp_port}",
                                                "--context", context_id, *[a for d in allow_dirs for a in ("--allow-dir", d)],
                                                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    try:
        port = json.loads(await asyncio.wait_for(proc.stdout.readline(), 30))["port"]
    except Exception:
        proc.kill()
        raise RuntimeError("cdp-scope did not start")
    return proc, f"http://127.0.0.1:{port}"


_SANDBOX_MODE: str | None = None


def sandbox_mode() -> str:
    """bin/sandbox's mode on this machine: "landlock" (Linux >= 6.7), "uid-drop" (no Landlock but root: bash runs as
    an unprivileged uid, Unix permissions hide the rest; TCP ports not restricted) or "none" (macOS, kernels before 6.7
    when not root: bash is unrestricted)."""
    global _SANDBOX_MODE
    if _SANDBOX_MODE is None:
        try:
            _SANDBOX_MODE = subprocess.run([str(PI_DIR / "bin" / "sandbox"), "--probe"], capture_output=True, text=True,
                                           timeout=30).stdout.strip() or "none"
        except (OSError, subprocess.SubprocessError):
            _SANDBOX_MODE = "none"
    return _SANDBOX_MODE


def _file_sha(path: Path) -> str:
    try:
        return hashlib.sha256(path.read_bytes()).hexdigest()[:16]
    except OSError:
        return "missing"


def _extension_sha() -> str:
    return _file_sha(EXTENSION)


def pi_version() -> str:
    try:
        return json.loads((PI_DIR / "node_modules/@earendil-works/pi-coding-agent/package.json").read_text())["version"]
    except OSError:
        return "missing"


# ---------------------------------------------------------------- episode MCP server
def _rpc_ok(mid, result) -> dict:
    return {"jsonrpc": "2.0", "id": mid, "result": result}


def _rpc_err(mid, code: int, msg: str) -> dict:
    return {"jsonrpc": "2.0", "id": mid, "error": {"code": code, "message": msg}}


class EpisodeTools:
    """One episode's tools as the MCP endpoints see them: the eval's ToolEnv (browser + recall, counters, tool time)
    plus browser_navigate_back and in-tab fetch."""

    def __init__(self, env, screenshots: bool = False):
        self.env = env
        self.n_fetches = self.n_screenshots = 0
        self.browser_defs = BROWSER_TOOL_DEFS + ([SCREENSHOT_TOOL_DEF] if screenshots else [])
        self._recall_defs: list[dict] | None = None

    async def recall_defs(self) -> list[dict]:
        if self._recall_defs is None:
            if isinstance(self.env.store, RecallMCP):
                self._recall_defs = await self.env.store.tools()
            else:  # recall_backend "python": the same two tools from the Python harness's schemas
                from .tools import TOOLS
                self._recall_defs = [{"name": f["name"], "description": f["description"], "inputSchema": f["parameters"]}
                                     for t in TOOLS for f in [t["function"]] if f["name"].startswith("recall_")]
        return self._recall_defs

    async def pi_tool_defs(self, kind: str) -> list[dict]:
        """A server's tools/list as pi shows it: every tool named in a description or schema is written as the name
        pi declares (mcp__<server>__<tool>), so the model never reads a tool name that does not exist. The shared
        definitions (and the Python harness) keep the short names."""
        browser = [d["name"] for d in self.browser_defs]
        recall = [d["name"] for d in await self.recall_defs()]
        full = {**{n: f"mcp__browser__{n}" for n in browser}, **{n: f"mcp__recall__{n}" for n in recall}}
        pat = re.compile(r"(?<!\w)(" + "|".join(sorted(map(re.escape, full), key=len, reverse=True)) + r")(?!\w)")
        defs = self.browser_defs if kind == "browser" else await self.recall_tool_defs()
        out = []
        for d in defs:
            rest = json.loads(pat.sub(lambda m: full[m.group(1)], json.dumps({k: v for k, v in d.items() if k != "name"})))
            out.append({"name": d["name"], **rest})
        return out

    async def recall_tool_defs(self) -> list[dict]:
        """The recall server's tools/list: the recall tools, with the `recall` CLI named on recall_lookup (a fact the
        model needs, given the standard way: in a tool description)."""
        return [{**d, "description": d["description"].rstrip() + " " + RECALL_CLI_NOTE} if d["name"] == "recall_lookup" else d
                for d in await self.recall_defs()]

    async def call(self, name: str, args: dict) -> str:
        if name == "browser_navigate_back":
            t = time.monotonic()
            try:
                s = self.env.session
                if await s.page.go_back() is None:
                    return "error: no earlier page in this tab"
                return await s.snapshot()
            except Exception as e:
                return f"error: {type(e).__name__}: {str(e).splitlines()[0][:300] if str(e) else ''}"
            finally:
                self.env.tool_time_s = getattr(self.env, "tool_time_s", 0.0) + time.monotonic() - t
        return await self.env.call(_TO_TOOLENV.get(name, name), args)

    async def screenshot(self) -> dict:
        """MCP content for browser_take_screenshot: the top SCREENSHOT_W x SCREENSHOT_H px of the page as PNG."""
        import base64
        t = time.monotonic()
        self.n_screenshots += 1
        try:
            png = await self.env.session.page.screenshot(clip={"x": 0, "y": 0, "width": SCREENSHOT_W, "height": SCREENSHOT_H},
                                                         timeout=10000)
            return {"content": [{"type": "image", "data": base64.b64encode(png).decode(), "mimeType": "image/png"},
                                {"type": "text", "text": f"screenshot of {self.env.session.page.url}"}]}
        except Exception as e:
            return {"content": [{"type": "text", "text": f"error: screenshot failed: {str(e).splitlines()[0][:200] if str(e) else type(e).__name__}"}],
                    "isError": True}
        finally:
            self.env.tool_time_s = getattr(self.env, "tool_time_s", 0.0) + time.monotonic() - t

    async def fetch(self, url: str, method: str = "GET", headers: dict | None = None, body: str | None = None) -> dict:
        """One request from the live tab (fetch with the page's cookies): status, final url, response text. A request
        that is not GET/HEAD also gets the page's CSRF token the usual ways, unless the caller set them: an
        X-CSRF-Token header, and for a form body the page's csrf form field (functional first: scripts need not
        scrape tokens). A body without a content type is sent as JSON if it looks like JSON, else as a form."""
        self.n_fetches += 1
        page = self.env.session.page
        try:
            r = await page.evaluate(_FETCH_JS, [url, method.upper(), headers or {}, body])
        except Exception as e:
            return {"error": True, "text": f"error: fetch failed: {str(e).splitlines()[0][:300] if str(e) else type(e).__name__}"}
        r["text"] = (f"status: {r['status']}  final_url: {r['url']}  content_type: {r['content_type']}"
                     + ("  csrf_attached: True" if r.get("csrf") else "") + f"\n{r['text']}")
        return r


_FETCH_JS = r"""async ([url, method, headers, body]) => {
  const h = new Headers(headers);
  let csrf = false;
  if (body !== null && !h.has('content-type'))
    h.set('content-type', /^\s*[\[{]/.test(body) ? 'application/json' : 'application/x-www-form-urlencoded');
  if (method !== 'GET' && method !== 'HEAD') {
    const q = s => document.querySelector(s);
    const field = q('input[name*=csrf i]');
    const el = q('meta[name*=csrf i]') || field || q('input[name*=token i][type=hidden]');
    const tok = el ? (el.content || el.value) : null;
    if (tok) {
      if (!h.has('x-csrf-token')) { h.set('x-csrf-token', tok); csrf = true; }
      if (field && body !== null && /x-www-form-urlencoded/.test(h.get('content-type') || '') && !new URLSearchParams(body).has(field.name)) {
        body += (body ? '&' : '') + encodeURIComponent(field.name) + '=' + encodeURIComponent(tok); csrf = true;
      }
    }
  }
  const r = await fetch(new URL(url, location.href), {method, headers: h, body: body === null ? undefined : body, credentials: 'include'});
  return {status: r.status, url: r.url, content_type: r.headers.get('content-type') || '', csrf, text: await r.text()};
}"""


class EpisodeServer:
    """HTTP server (in this process's event loop) for the MCP endpoints and the recall CLI of running pi episodes."""

    def __init__(self):
        self.episodes: dict[str, EpisodeTools] = {}
        self.port: int | None = None
        self._server = None
        self._task = None

    @property
    def base(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    async def start(self) -> "EpisodeServer":
        if self._task is not None:
            return self
        import uvicorn
        from starlette.applications import Starlette
        from starlette.routing import Route

        class _Server(uvicorn.Server):
            @contextlib.contextmanager
            def capture_signals(self):  # leave the eval's signal handling alone
                yield

        app = Starlette(routes=[Route("/mcp/{kind}/{tok}", self._mcp, methods=["POST", "GET", "DELETE"]),
                                Route("/api/{tok}/{op}", self._api, methods=["POST"])])
        self.port = free_port()
        self._server = _Server(uvicorn.Config(app, host="127.0.0.1", port=self.port, log_level="warning",
                                              lifespan="off", access_log=False))
        self._task = asyncio.ensure_future(self._server.serve())
        for _ in range(500):
            if self._server.started:
                return self
            if self._task.done():
                self._task.result()
            await asyncio.sleep(0.01)
        raise RuntimeError("episode MCP server did not start")

    async def stop(self):
        if self._server is not None:
            self._server.should_exit = True
            with contextlib.suppress(Exception):
                await asyncio.wait_for(self._task, 10)
        self._server = self._task = None

    def register(self, tools: EpisodeTools) -> str:
        tok = secrets.token_hex(8)
        self.episodes[tok] = tools
        return tok

    def unregister(self, tok: str):
        self.episodes.pop(tok, None)

    async def _mcp(self, request):
        from starlette.responses import JSONResponse, Response

        kind, tok = request.path_params["kind"], request.path_params["tok"]
        ep = self.episodes.get(tok)
        if kind not in ("browser", "recall") or ep is None:
            return Response(status_code=404)
        if request.method == "DELETE":
            return Response(status_code=200)
        if request.method == "GET":  # no server-to-client stream
            return Response(status_code=405, headers={"allow": "POST, DELETE"})
        try:
            msg = await request.json()
        except Exception:
            return JSONResponse(_rpc_err(None, -32700, "Parse error"), status_code=400)
        if "id" not in msg:  # a notification
            return Response(status_code=202)
        mid, method, params = msg["id"], msg.get("method"), msg.get("params") or {}
        headers = {"mcp-session-id": tok}
        rsvc = getattr(ep.env, "recall_service", None)
        if kind == "recall" and rsvc is not None:
            code, resp = await rsvc.handle_jsonrpc(msg, db_path=str(rsvc.store.path))
            return Response(status_code=code, headers=headers) if resp is None else JSONResponse(resp, status_code=code, headers=headers)
        if method == "initialize":
            return JSONResponse(_rpc_ok(mid, {"protocolVersion": params.get("protocolVersion") or "2025-03-26",
                                              "capabilities": {"tools": {}},
                                              "serverInfo": {"name": kind, "version": PI_HARNESS_VERSION}}), headers=headers)
        if method == "ping":
            return JSONResponse(_rpc_ok(mid, {}), headers=headers)
        if method == "tools/list":
            defs = await ep.pi_tool_defs(kind)
            return JSONResponse(_rpc_ok(mid, {"tools": defs}), headers=headers)
        if method == "tools/call":
            name, args = params.get("name"), params.get("arguments") or {}
            names = {d["name"] for d in (ep.browser_defs if kind == "browser" else await ep.recall_defs())}
            if name == "browser_take_screenshot" and name in names:
                return JSONResponse(_rpc_ok(mid, await ep.screenshot()), headers=headers)
            text = await ep.call(name, args) if name in names else f"error: unknown tool {name!r}; available: {sorted(names)}"
            return JSONResponse(_rpc_ok(mid, {"content": [{"type": "text", "text": text}],
                                              **({"isError": True} if text.startswith("error") else {})}), headers=headers)
        return JSONResponse(_rpc_err(mid, -32601, f"Method not found: {method}"), headers=headers)

    async def _api(self, request):
        """The recall CLI: lookup / replay (the recall tools, counted as such) and fetch (any request from the tab)."""
        from starlette.responses import JSONResponse, Response

        ep = self.episodes.get(request.path_params["tok"])
        if ep is None:
            return Response(status_code=404)
        op, body = request.path_params["op"], await request.json()
        if op == "fetch":
            return JSONResponse(await ep.fetch(str(body.get("url") or ""), str(body.get("method") or "GET"),
                                               body.get("headers") or {}, body.get("body")))
        if op not in ("lookup", "replay"):
            return Response(status_code=404)
        text = await ep.call(f"recall_{op}", body)
        out: dict = {"text": text, "error": text.startswith("error")}
        if op == "replay" and not out["error"]:
            head, _, resp = text.partition("\nresponse: ")
            m = re.match(r"status: (\S+)\s+check_passed: (\S+)\s+final_url: (\S*)", head)
            if m:
                out.update(status=None if m.group(1) == "None" else int(m.group(1)) if m.group(1).isdigit() else m.group(1),
                           check_passed={"True": True, "False": False}.get(m.group(2)), final_url=m.group(3), response=resp)
        return JSONResponse(out)


_SERVER: EpisodeServer | None = None


async def episode_server() -> EpisodeServer:
    global _SERVER
    if _SERVER is None:
        _SERVER = EpisodeServer()
    return await _SERVER.start()


async def stop_episode_server():
    global _SERVER
    if _SERVER is not None:
        await _SERVER.stop()
        _SERVER = None


# ---------------------------------------------------------------- pi process
def node_bin() -> str:
    node = os.environ.get("PI_NODE") or shutil.which("node")
    if not node:
        raise RuntimeError("node not found: pi needs Node >= 22.19 (set PI_NODE)")
    return node


def write_agent_dir(path: Path, *, base_url: str, model: str, temperature: float | None, seed: int | None,
                    max_tokens: int | None = None, api_key_env: str = "OPENAI_API_KEY", images: bool = False,
                    extra_body: dict | None = None, reasoning_effort: str | None = None) -> None:
    """pi's agent dir for one run: the model as a custom OpenAI-compatible provider and the harness settings. The API
    key is read by pi from $api_key_env (never written to the file); "EMPTY" when that is unset (SGLang/vLLM).
    extra_body (collect --extra-body: top_p, provider switches, ...) goes into samplingParams, which pi merges into
    every request body, as the OpenAI client's extra_body does in the Python loop; its keys win.
    reasoning_effort (eval --reasoning-effort, pi's --thinking level): only then does pi send reasoning_effort, the
    level's name ("off" as "none"), which SGLang hands to Inkling's chat template (none 0.0 ... high 0.9, xhigh/max
    0.99: "Thinking effort level: X"); without it nothing is sent and the template's default (0.9) applies."""
    sampling = {**({"temperature": temperature} if temperature is not None else {}), **({"seed": seed} if seed is not None else {}),
                **(extra_body or {})}
    # The OpenAI API itself (api.openai.com) through pi's Responses provider, as the Codex route is (store false, the
    # encrypted reasoning carried between calls): its Chat Completions refuses function tools with reasoning_effort
    # for the gpt-6.x models. Everything else (SGLang/vLLM) speaks Chat Completions.
    api = "openai-responses" if "api.openai.com" in base_url else "openai-completions"
    if api == "openai-responses":  # Responses takes no seed (400) and reasoning models no temperature: as the Codex route
        sampling = dict(extra_body or {})
    models = {"providers": {"halo": {
        "baseUrl": base_url, "api": api, "apiKey": f"${api_key_env}" if os.environ.get(api_key_env) else "EMPTY",
        # Inkling via SGLang: reasoning comes back as reasoning_content and pi sends it back under that field (the
        # chat template renders every earlier turn's reasoning); no reasoning_effort (the Python loop sends none).
        # The OpenAI API itself (api.openai.com): reasoning models take max_completion_tokens, not max_tokens.
        "compat": {"supportsReasoningEffort": bool(reasoning_effort), "supportsDeveloperRole": False,
                   "maxTokensField": "max_completion_tokens" if "api.openai.com" in base_url else "max_tokens"},
        "models": [{"id": model, "name": model, "reasoning": True,
                    **({"thinkingLevelMap": {"off": "none", "xhigh": "xhigh", "max": "max"}} if reasoning_effort else {}), "input": ["text", "image"] if images else ["text"], "contextWindow": CONTEXT_WINDOW,
                    "maxTokens": max_tokens or MAX_OUTPUT_TOKENS,
                    "cost": {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0},
                    **({"samplingParams": sampling} if sampling else {})}]}}}
    path.mkdir(parents=True, exist_ok=True)
    (path / "models.json").write_text(json.dumps(models, indent=1))
    (path / "settings.json").write_text(json.dumps(PI_SETTINGS, indent=1))


CODEX_PROVIDER = "openai-codex"
CODEX_SETTINGS = {"transport": "sse"}  # the credential proxy (codex_auth.CodexProxy) relays SSE, not WebSockets


def write_codex_agent_dir(path: Path, *, proxy_url: str, account_id: str, model: str,
                          max_tokens: int | None = None) -> None:
    """pi's agent dir for an OpenAI model through the ChatGPT subscription (pi's built-in openai-codex provider): the
    provider routed through the local credential proxy with a placeholder key (codex_auth: the real token stays in
    the eval process), the model's window and output cap set to the harness's (CONTEXT_WINDOW, compaction as for
    every model), the harness settings plus SSE. Sampling params are not sent (the Codex API takes none)."""
    from .codex_auth import placeholder_key

    models = {"providers": {CODEX_PROVIDER: {"baseUrl": proxy_url, "apiKey": placeholder_key(account_id), "modelOverrides": {
        model: {"contextWindow": CONTEXT_WINDOW, "maxTokens": max_tokens or MAX_OUTPUT_TOKENS}}}}}
    path.mkdir(parents=True, exist_ok=True)
    (path / "models.json").write_text(json.dumps(models, indent=1))
    (path / "settings.json").write_text(json.dumps({**PI_SETTINGS, **CODEX_SETTINGS}, indent=1))


async def _read_events(stdout, events: list, responses: dict, settled: asyncio.Event, changed: asyncio.Event, t0: float):
    buf = b""
    while True:
        chunk = await stdout.read(65536)
        if not chunk:
            break
        buf += chunk
        while b"\n" in buf:
            line, buf = buf.split(b"\n", 1)
            line = line.rstrip(b"\r")
            if not line:
                continue
            try:
                ev = json.loads(line)
            except json.JSONDecodeError:
                continue
            if ev.get("type") == "response":
                fut = responses.pop(ev.get("id"), None)
                if fut is not None and not fut.done():
                    fut.set_result(ev)
                continue
            if ev.get("type") == "message_update":  # streaming deltas: message_end has the final message
                continue
            ev["_t"] = round(time.monotonic() - t0, 4)
            events.append(ev)
            if ev.get("type") == "agent_settled":
                settled.set()
            changed.set()
    settled.set()
    changed.set()


async def run_pi_episode(env, user_prompt: str, *, base_url: str, model: str, temperature: float | None = 0.0,
                         seed: int | None = None, max_turns: int = 30, max_tokens: int | None = None,
                         keep_dir: str | None = None, api_key_env: str = "OPENAI_API_KEY", screenshots: bool = False,
                         extra_body: dict | None = None, timeout_s: float | None = None, provider: str | None = None,
                         reasoning_effort: str | None = None, browser: str = DEFAULT_BROWSER,
                         plain_browsing: bool = False) -> dict:
    """One episode with pi; returns the same fields as agent.run_episode (plus pi's: compactions, done, tools,
    model_calls, ...). After timeout_s seconds the run is aborted like at the step limit (error "episode timeout"), so
    the partial trajectory and counts are kept; so they are when anything else in the loop fails. provider
    "openai-codex": `model` is an OpenAI model through the ChatGPT subscription (base_url, api_key_env, temperature,
    seed and extra_body unused); reasoning_effort is pi's --thinking level (any provider). browser: the browser layer
    ("playwright": Playwright MCP on the episode's tab; "halo": our browser tools). plain_browsing (default off; external
    benchmarks, recall_agent/webarena.py): no recall MCP server, no `recall` CLI or RECALL_API, and bash gets no TCP
    connect at all (not the harness API, not the sites): the agent can only browse. By default a complete reply with
    text and no tool call ends the episode. An empty reply gets a continuation prompt up to MAX_NUDGES times."""
    browser_layer(browser)
    server = await episode_server()
    tools = EpisodeTools(env, screenshots=screenshots)
    tok = server.register(tools)
    # always a neutral temp path: the cwd is in pi's system prompt, so a keep_dir named after the task would leak it
    # (macOS: under /tmp, not the long $TMPDIR, so Playwright MCP's unix socket path under it fits the 104-byte limit)
    tmp = Path(tempfile.mkdtemp(prefix="pi_ep_", dir="/tmp" if sys.platform == "darwin" else None))
    agent_dir, work, home, etmp = tmp / "agent", tmp / "work", tmp / "home", tmp / "tmp"
    for d in (work, home, etmp):  # the episode's own HOME and TMPDIR (no /tmp shared with other episodes)
        d.mkdir(exist_ok=True)
    bindir, uid = PI_DIR / "bin", None
    if sandbox_mode() == "uid-drop":  # bash runs as its own uid: it owns work, HOME, TMPDIR and nothing else
        uid = _new_sandbox_uid()
        if leaks := uid_drop_leaks(uid):
            shutil.rmtree(tmp, ignore_errors=True)
            raise RuntimeError(f"sandbox uid-drop: the agent's uid could read {leaks} (make them private: chmod o-rwx)")
        os.chmod(tmp, 0o711)  # enter only: the files pi writes here stay private (below)
        for d in (work, home, etmp):
            os.chown(d, uid, uid)
            os.chmod(d, 0o700)
        os.close(os.open(tmp / "requests.jsonl", os.O_WRONLY | os.O_CREAT, 0o600))  # the extension appends to it
        bindir = tmp / "bin"  # the recall CLI where the agent's uid can run it (the repo is not readable)
        bindir.mkdir(mode=0o755)
        shutil.copy2(PI_DIR / "bin" / "recall", bindir / "recall")
        os.chmod(bindir / "recall", 0o755)
        if browser == "playwright" and (unread := uid_unreadable(uid, [str(playwright_mcp_cli())])):
            shutil.rmtree(tmp, ignore_errors=True)
            raise RuntimeError(f"sandbox uid-drop: the agent's uid cannot read {unread} (install @playwright/mcp "
                               "outside the repo and set HALO_PLAYWRIGHT_MCP_DIR)")
    codex = provider == CODEX_PROVIDER
    if codex:
        from .codex_auth import codex_proxy
        proxy = await codex_proxy()
        write_codex_agent_dir(agent_dir, proxy_url=proxy.base_url, account_id=proxy.creds.account_id(), model=model,
                              max_tokens=max_tokens)
    else:
        write_agent_dir(agent_dir, base_url=base_url, model=model, temperature=temperature, seed=seed, max_tokens=max_tokens,
                        api_key_env=api_key_env, images=screenshots, extra_body=extra_body, reasoning_effort=reasoning_effort)
    if uid is not None:
        os.chmod(agent_dir, 0o700)
    scope = None
    scope_endpoint = None
    if browser == "playwright":
        session = env.session
        if getattr(session, "cdp_port", None) is None:
            shutil.rmtree(tmp, ignore_errors=True)
            raise RuntimeError("--pi-browser playwright needs the browser's debugging port (recall_backend cdp or browser_recall)")
        ctx_id = (await session.target_info())["browserContextId"]
        scope, scope_endpoint = await start_cdp_scope(session.cdp_port, ctx_id, [str(work)])
        browser_mcp = playwright_mcp_server(tmp, work, home, etmp, scope_endpoint, uid)
    else:
        browser_mcp = f"{server.base}/mcp/browser/{tok}"

    rsvc = getattr(env, "recall_service", None)
    if rsvc is not None:
        # Place `.recall_cache/` directly inside pi's cwd (`work`), so `jq .recall_cache/...` works in bash/read.
        rsvc.cache_dir = work / ".recall_cache"
        rsvc.display_cache_prefix = ".recall_cache"
        rsvc.cache_uid = uid
        if uid is not None:
            # In uid-drop mode, restrict this episode's DB dir/file to read-only for this episode's uid (hidden from other episodes).
            try:
                os.chown(rsvc.store.path.parent, 0, uid)
                os.chmod(rsvc.store.path.parent, 0o750)
                os.chown(rsvc.store.path, 0, uid)
                os.chmod(rsvc.store.path, 0o640)
            except OSError:
                pass
        cdp_rec = getattr(env, "cdp_recorder", None)
        if cdp_rec is not None and scope_endpoint is not None:
            async def _scoped_base_url(_rec=cdp_rec, _ep=scope_endpoint) -> str:
                try:
                    import httpx
                    async with httpx.AsyncClient(timeout=1.0) as hc:
                        r = await hc.get(f"{_ep}/active-target")
                        tid = r.json().get("targetId")
                        if tid:
                            _rec.set_active_target(tid)
                except Exception:
                    pass
                return await _rec.active_tab_url()
            rsvc.get_base_url = _scoped_base_url

    # pi gets an allowlisted environment only (never the caller's other *_KEY/*_TOKEN/*_SECRET); its bash gets less
    # (extension: no provider key, no PI_HALO_*), inside the sandbox (bin/sandbox: Landlock where available)
    penv = {k: v for k, v in os.environ.items() if k in _ENV_PASS or k.startswith("LC_")}
    if os.environ.get(api_key_env) and not codex:
        penv[api_key_env] = os.environ[api_key_env]  # pi's provider key (models.json apiKey "$<env>")
    connect_urls = [*([] if rsvc is not None else [server.base]), *(getattr(env, "sites", None) or {}).values()]
    penv.update({"HOME": str(home), "TMPDIR": str(etmp), "PI_CODING_AGENT_DIR": str(agent_dir), "PI_OFFLINE": "1",
                 "PATH": os.environ.get("PATH", "") if rsvc is not None else f"{bindir}{os.pathsep}{os.environ.get('PATH', '')}",
                 **({} if rsvc is not None else {"RECALL_API": f"{server.base}/api/{tok}"}),
                 "PI_HALO_MCP": json.dumps({"browser": browser_mcp, "recall": f"{server.base}/mcp/recall/{tok}"}),
                 "PI_HALO_SANDBOX_BIN": str(PI_DIR / "bin" / "sandbox"),
                 **({"RECALL_DB": str(rsvc.store.path)} if rsvc is not None else {}),
                 "PI_HALO_SANDBOX_SPEC": json.dumps(sandbox_spec(tmp, connect_urls, uid,
                                                                 extra_ro=[str(rsvc.store.path.parent)] if rsvc is not None else None))})
    if plain_browsing:  # browser only: no recall server, no recall CLI on PATH, no harness API, bash without network
        penv.pop("RECALL_API", None)
        penv.pop("RECALL_DB", None)
        penv.update({"PATH": os.environ.get("PATH", ""), "PI_HALO_MCP": json.dumps({"browser": browser_mcp}),
                     "PI_HALO_SANDBOX_SPEC": json.dumps(sandbox_spec(tmp, [], uid))})
    penv["PI_HALO_NO_DONE"] = "1"  # Also applies when the extension has the earlier WebArena switch.
    penv["PI_HALO_CONTEXT"] = str(CONTEXT_WINDOW)  # the extension's max_tokens guard uses the same window
    penv["PI_HALO_MAX_OUTPUT"] = str(max_tokens or MAX_OUTPUT_TOKENS)  # the guard may raise max_tokens back up to this
    penv["PI_HALO_REQUEST_LOG"] = str(tmp / "requests.jsonl")  # every model call's input, as sent (model_calls)
    cmd = [node_bin(), str(PI_DIR / PI_CLI), "--mode", "rpc", "--no-session", "--offline", "--model", f"{CODEX_PROVIDER if codex else 'halo'}/{model}",
           *(["--thinking", reasoning_effort] if reasoning_effort else []), "--exclude-tools", "edit", "--no-extensions", "--extension", "builtin:mcp", "--extension", str(EXTENSION), "--no-context-files",
           "--no-skills", "--no-prompt-templates", "--no-themes"]
    events: list[dict] = []
    responses: dict[str, asyncio.Future] = {}
    settled, changed = asyncio.Event(), asyncio.Event()
    t0 = time.monotonic()
    proc = await asyncio.create_subprocess_exec(*cmd, cwd=work, env=penv, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                                stderr=open(tmp / "pi.stderr", "wb", opener=lambda p, f: os.open(p, f, 0o600)), limit=1 << 24)
    reader = asyncio.ensure_future(_read_events(proc.stdout, events, responses, settled, changed, t0))
    n = 0

    async def command(cmd: dict, wait: bool = True) -> dict | None:
        nonlocal n
        n += 1
        cid = f"c{n}"
        fut = asyncio.get_running_loop().create_future()
        responses[cid] = fut
        proc.stdin.write((json.dumps({"id": cid, **cmd}) + "\n").encode())
        await proc.stdin.drain()
        return await asyncio.wait_for(fut, 120) if wait else None

    error = None
    deadline = t0 + timeout_s if timeout_s else None
    try:
        nudges = 0
        message = user_prompt
        while True:
            settled.clear()
            r = await command({"type": "prompt", "message": message})
            if not r.get("success"):
                error = f"pi rejected the prompt: {r.get('error')}"
                break
            while not settled.is_set():  # the step limit: abort once max_turns model steps are done without `done`
                changed.clear()
                c = convert_events(events, no_done=True)
                if c["n_turns"] >= max_turns and not c["finished"]:
                    await command({"type": "abort"})
                    error = f"max turns ({max_turns}) reached"
                    break
                if not c["finished"] and looping(c["trajectory"]):
                    await command({"type": "abort"})
                    error = f"no progress: the last {LOOP_WINDOW} tool calls repeat {LOOP_DISTINCT} or fewer distinct calls"
                    break
                if deadline and time.monotonic() > deadline and not c["finished"]:
                    await command({"type": "abort"})
                    error = f"episode timeout ({timeout_s:g}s)"
                    break
                if proc.returncode is not None or reader.done():
                    break
                with contextlib.suppress(asyncio.TimeoutError):
                    await asyncio.wait_for(changed.wait(), 5)
            with contextlib.suppress(asyncio.TimeoutError):
                await asyncio.wait_for(settled.wait(), 60)
            if error or proc.returncode is not None or reader.done():
                break
            c = convert_events(events, no_done=True)
            if c["finished"] or c["error"]:
                break
            if c["n_turns"] >= max_turns:
                error = f"max turns ({max_turns}) reached"
                break
            nudges = c["trailing_no_tool_turns"]
            if nudges >= MAX_NUDGES:
                error = f"no tool call in {MAX_NUDGES} consecutive turns"
                break
            message = "Continue."
    except Exception as e:  # keep what the episode did so far (the row is still graded and counted)
        error = error or f"harness: {type(e).__name__}: {e}"[:300]
    finally:
        with contextlib.suppress(Exception):
            proc.stdin.close()
        try:
            await asyncio.wait_for(proc.wait(), 15)
        except asyncio.TimeoutError:
            proc.kill()
            await proc.wait()
        with contextlib.suppress(Exception):
            await asyncio.wait_for(reader, 5)
        server.unregister(tok)
        if scope is not None:
            with contextlib.suppress(Exception):
                scope.stdin.close()
                await asyncio.wait_for(scope.wait(), 5)
            if scope.returncode is None:
                scope.kill()
        requests = _read_requests(tmp / "requests.jsonl")
        if keep_dir:
            shutil.copytree(tmp, keep_dir, dirs_exist_ok=True, ignore=_sockets)  # Playwright MCP leaves a unix socket
        shutil.rmtree(tmp, ignore_errors=True)
    out = convert_events(events, no_done=True)
    if error and not out["finished"]:
        out["error"] = out["error"] or error
    if proc.returncode not in (0, None) and not out["finished"] and not out["error"]:
        out["error"] = f"pi exited with status {proc.returncode}"
    if rsvc is not None:
        out["n_replays"], out["n_replay_failures"] = rsvc.n_requests, rsvc.n_request_failures
        out["n_queries"] = rsvc.n_queries
    else:
        out["n_replays"], out["n_replay_failures"] = env.n_replays, env.n_replay_failures
    out["n_fetches"], out["n_screenshots"] = tools.n_fetches, tools.n_screenshots
    out["pi_wall_time_s"] = round(time.monotonic() - t0, 3)
    out["model_calls"] = model_call_segments(requests, events)
    out["sandbox"] = sandbox_mode()
    if requests and requests[0].get("tools"):
        out["tools"] = requests[0]["tools"]  # the tool schemas exactly as sent
    return out


def _sockets(d: str, names: list[str]) -> list[str]:
    import stat
    return [n for n in names if stat.S_ISSOCK(os.lstat(os.path.join(d, n)).st_mode)]


# ---------------------------------------------------------------- what the model saw: requests -> segments
def _read_requests(path: Path) -> list[dict]:
    out = []
    with contextlib.suppress(FileNotFoundError):
        for line in path.read_text().splitlines():
            with contextlib.suppress(json.JSONDecodeError, KeyError, TypeError):
                out.append(json.loads(line)["payload"])
    return out


def _sent(m: dict) -> tuple[dict, bool]:
    """A request message as the row keeps it: text parts joined into a string (what the chat template renders the
    same way); an image part is replaced by a marker (the row would be megabytes) and reported."""
    c = m.get("content")
    if not isinstance(c, list):
        return dict(m), False
    if all(isinstance(p, dict) and p.get("type") == "text" for p in c):
        return {**m, "content": "".join(p.get("text", "") for p in c)}, False
    return {**m, "content": [p if p.get("type") == "text" else {"type": p.get("type"), "omitted": True} for p in c]}, True


def _canon(m: dict) -> str:
    def args(a):
        try:
            return json.loads(a) if isinstance(a, str) else a
        except json.JSONDecodeError:
            return a
    d = {k: v for k, v in m.items() if v not in (None, "", [], {})}
    if d.get("tool_calls"):
        d["tool_calls"] = [{"id": tc.get("id"), "name": tc["function"]["name"], "arguments": args(tc["function"].get("arguments"))}
                           for tc in d["tool_calls"]]
    return json.dumps(d, sort_keys=True, ensure_ascii=False)


def model_call_segments(requests: list[dict], events: list[dict]) -> dict:
    """Every model call's input exactly as sent (after pi's compaction) and its output, stored without repeating the
    shared prefix: a segment is a run of calls where each request extends the previous one (same messages, then the
    reply and the tool results); a compaction (or any rewrite of history) starts a new segment. Call j of a segment
    saw prompt + completion[:calls[j]] and produced completion[calls[j]]. The k-th logged request belongs to the k-th
    assistant reply in the event stream (failed and aborted calls too; those are not kept); a reply aborted before its
    request went out (the step limit or timeout hit during compaction) has no request and is dropped first. Compaction's own summary
    calls do not go through the request hook and are not here (row["compactions"])."""
    replies = [ev["message"] for ev in events if ev.get("type") == "message_end" and (ev.get("message") or {}).get("role") == "assistant"]
    res = {"segments": [], "n_requests": len(requests), "error": None}
    extra = len(replies) - len(requests)  # a call aborted (step limit, timeout) before its request was sent has none
    for i in range(len(replies) - 1, -1, -1):
        if extra <= 0:
            break
        if replies[i].get("stopReason") in ("error", "aborted"):
            del replies[i]
            extra -= 1
    if len(replies) != len(requests):
        res["error"] = f"{len(requests)} requests vs {len(replies)} replies"
        return res
    segs = res["segments"]
    for j, (req, m) in enumerate(zip(requests, replies)):
        if m.get("stopReason") in ("error", "aborted"):
            continue
        msgs, img = [], False
        for x in req.get("messages") or []:
            x, i = _sent(x)
            msgs.append(x)
            img = img or i
        out = convert_events([{"type": "message_end", "message": m}])["trajectory"][0]
        seg = segs[-1] if segs else None
        ctx = (seg["prompt"] + seg["completion"]) if seg else []
        if seg and len(msgs) > len(ctx) and all(_canon(a) == _canon(b) for a, b in zip(ctx, msgs)):
            seg["completion"][-1] = msgs[len(ctx) - 1]  # the reply as it was sent back, the same message
            seg["completion"] += msgs[len(ctx):]
            seg["calls"].append(len(seg["completion"]))
            seg["completion"].append(out)
            seg["images"] = seg["images"] or img
        else:
            segs.append({"first_call": j, "prompt": msgs, "completion": [out], "calls": [0], "images": img})
    return res


# ---------------------------------------------------------------- events -> row
def _text(blocks) -> str:
    if isinstance(blocks, str):
        return blocks
    return "".join(b.get("text", "") for b in blocks or [] if b.get("type") == "text")


def _union(intervals: list[tuple[float, float]]) -> float:
    total, end = 0.0, None
    for a, b in sorted(intervals):
        if end is None or a > end:
            total += b - a
            end = b
        elif b > end:
            total += b - end
            end = b
    return total


def done_answer(args: dict) -> tuple[str | None, dict]:
    """The grader's answer string from done's arguments, and the structured form kept in the row. A list becomes
    "a, b", a number its text; status "infeasible" is stated in the text unless the answer already says so."""
    status = args.get("status") or "success"
    a = args.get("answer")
    if isinstance(a, list):
        text = ", ".join(str(x) for x in a)
    elif a is None:
        text = None
    else:
        text = str(a)
    if status == "infeasible":
        text = "Not possible: " + (text or "the task cannot be done as stated")
    return text, {"status": status, "answer": a}


def convert_events(events: list[dict], *, no_done: bool = False) -> dict:
    """pi's RPC/JSON event stream -> eval row fields: the trajectory in OpenAI message format (assistant reasoning
    as reasoning_content, tool-call arguments as JSON strings), model steps (n_turns: assistant replies), tool calls,
    tokens (server-reported; compaction requests included and also given apart), model and tool time."""
    traj: list[dict] = []
    tools_seen: list[dict] = []
    by_name: Counter = Counter()
    st = {"prompt_tokens": 0, "completion_tokens": 0, "reasoning_tokens": 0, "reasoning_chars": 0,
          "model_time_s": 0.0, "n_turns": 0, "max_request_tokens": 0, "compaction_prompt_tokens": 0,
          "compaction_completion_tokens": 0, "compaction_time_s": 0.0, "cost_usd": 0.0}
    answer, done, finished, error, text_done = None, None, False, None, False
    compactions, starts, intervals, comp_start = [], {}, [], None
    trailing = 0
    for ev in events:
        t = ev.get("type")
        if t == "message_end":
            m = ev["message"]
            role = m.get("role")
            if role == "system":
                secs = m.get("sections") or {}
                traj.append({"role": "system", "content": "\n\n".join(v for v in secs.values() if v) or _text(m.get("content"))})
                tools_seen = [{"type": "function", "function": {"name": x["name"], "description": x.get("description", ""),
                                                                "parameters": x.get("parameters", {})}}
                              for x in m.get("toolsAdded") or []] or tools_seen
            elif role == "user":
                traj.append({"role": "user", "content": _text(m.get("content"))})
            elif role == "assistant":
                if m.get("stopReason") in ("error", "aborted"):
                    if m.get("stopReason") == "error":
                        error = f"model call failed: {str(m.get('errorMessage'))[:300]}"
                    continue
                error = None  # a retry succeeded
                u = m.get("usage") or {}
                st["n_turns"] += 1
                st["prompt_tokens"] += (u.get("input") or 0) + (u.get("cacheRead") or 0)
                st["completion_tokens"] += u.get("output") or 0
                st["reasoning_tokens"] += u.get("reasoning") or 0
                st["max_request_tokens"] = max(st["max_request_tokens"], (u.get("input") or 0) + (u.get("cacheRead") or 0))
                st["model_time_s"] += (m.get("durationMs") or 0) / 1000
                st["cost_usd"] += (u.get("cost") or {}).get("total") or 0  # pi's catalog price (0 for our own servers)
                blocks = m.get("content") or []
                am = {"role": "assistant", "content": _text(blocks)}
                reasoning = "\n".join(b.get("thinking", "") for b in blocks if b.get("type") == "thinking" and b.get("thinking"))
                if reasoning:
                    am["reasoning_content"] = reasoning
                    st["reasoning_chars"] += len(reasoning)
                calls = [b for b in blocks if b.get("type") == "toolCall"]
                if calls:
                    am["tool_calls"] = [{"id": b["id"], "type": "function", "function": {
                        "name": b["name"], "arguments": json.dumps(b.get("arguments") or {}, ensure_ascii=False)}} for b in calls]
                    trailing = 0
                else:
                    trailing += 1
                    if no_done and m.get("stopReason") != "length" and am["content"].strip() and not finished:
                        answer, finished = am["content"].strip(), True
                    mt = TEXT_DONE.search(am["content"]) if not no_done else None
                    if mt and not finished:  # a done call written as text: accepted, as in the Python loop
                        try:
                            args = json.loads(mt.group(1)) if mt.group(1) else {}
                        except json.JSONDecodeError:
                            args = {}
                        answer, done = done_answer(args if isinstance(args, dict) else {})
                        finished = text_done = True
                        by_name["done"] += 1
                traj.append(am)
            elif role == "toolResult":
                tm = {"role": "tool", "tool_call_id": m.get("toolCallId"), "content": _text(m.get("content"))}
                n_img = sum(1 for b in m.get("content") or [] if isinstance(b, dict) and b.get("type") == "image")
                if n_img:  # the image itself is not kept in the row (pi sends it in a user message after the results)
                    tm["images"] = n_img
                traj.append(tm)
        elif t == "tool_execution_start":
            starts[ev.get("toolCallId")] = ev["_t"]
        elif t == "tool_execution_end":
            name = tool_name(ev.get("toolName"))  # counted under the tool's own name (no mcp__ prefix)
            by_name[name] += 1
            if ev.get("toolCallId") in starts:
                intervals.append((starts.pop(ev["toolCallId"]), ev["_t"]))
            if not no_done and name == "done" and not finished and not ev.get("isError"):
                args = (ev.get("result") or {}).get("details") or {}
                answer, done = done_answer(args if isinstance(args, dict) else {})
                finished = True
        elif t == "compaction_start":
            comp_start = ev["_t"]
        elif t == "compaction_end":
            res = ev.get("result") or {}
            u = res.get("usage") or {}
            st["compaction_prompt_tokens"] += (u.get("input") or 0) + (u.get("cacheRead") or 0)
            st["compaction_completion_tokens"] += u.get("output") or 0
            st["cost_usd"] += (u.get("cost") or {}).get("total") or 0
            if comp_start is not None:
                st["compaction_time_s"] += ev["_t"] - comp_start
            compactions.append({"reason": ev.get("reason"), "after_message": len(traj), "tokens_before": res.get("tokensBefore"),
                                "tokens_after": res.get("estimatedTokensAfter"), "summary": res.get("summary"),
                                "aborted": ev.get("aborted"), "error": ev.get("errorMessage"), "usage": u or None})
            comp_start = None
    st["prompt_tokens"] += st["compaction_prompt_tokens"]
    st["completion_tokens"] += st["compaction_completion_tokens"]
    st["model_time_s"] = round(st["model_time_s"], 3)
    st["compaction_time_s"] = round(st["compaction_time_s"], 3)
    st["cost_usd"] = round(st["cost_usd"], 6)
    return {"answer": answer, "done": done, "finished": finished, "error": None if finished else error, **st,
            "text_done": text_done, "n_tool_calls": sum(by_name.values()), "tool_calls_by_name": dict(by_name),
            "n_browser_actions": sum(v for k, v in by_name.items() if k in BROWSER_TOOLS or k.startswith("browser_")),
            "tool_time_s": round(_union(intervals), 3), "n_compactions": len(compactions), "compactions": compactions,
            "trailing_no_tool_turns": trailing, "tools": tools_seen, "trajectory": traj}
