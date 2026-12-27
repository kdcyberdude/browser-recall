"""Pure-CDP Browser Recall recorder & live executor (zero Chrome extension hooks needed).

Connects directly to Chrome/Brave's built-in DevTools Protocol (`chrome://inspect/#remote-debugging` or
`brave://inspect/#remote-debugging`, or any `--remote-debugging-port` / Playwright Chromium CDP endpoint).

Design choices (from first principles + lessons from original browser-recall daemon):
  - Uses `Target.setDiscoverTargets(discover=True)` + event-driven `Target.attachToTarget(flatten=True)`
    (NEVER `setAutoAttach` with `waitForDebuggerOnStart=True`, so JS-opened tabs never freeze).
  - Captures EVERY request/response losslessly via CDP Network domain:
      * real wire headers (`Cookie`, `Authorization`, `Origin`, `Referer`) via `requestWillBeSentExtraInfo`
      * real status, redirects, and `Set-Cookie` via `responseReceived` + `responseReceivedExtraInfo`
      * full raw response body of EVERY page load (HTML), XHR, and fetch (up to 5 MB) via `Network.getResponseBody`
      * live cookie jar synced via `Network.getAllCookies`
  - Captures DOM events (`navigate` incl. SPA, `click` with row context, final `input`, `submit`, `select`) via
    `Runtime.addBinding("__recallEv")` + `Page.addScriptToEvaluateOnNewDocument` — works on every tab with zero
    extension permissions.
  - Executes `http_request` directly via CDP `Runtime.evaluate(fetch)` (bypasses CSP, uses live tab session,
    enriched by CDP wire headers & redirects, recorded once as `source='agent'`) or `httpx` + CDP cookie jar for
    cross-origin requests when no tab of that origin is open.
  - Also provides clean CDP browser control (`open`, `snapshot`, `click`, `type`, `select`) so overlay tasks run
    straight over CDP without any extension-side script execution.
"""
from __future__ import annotations

import asyncio
import base64
import itertools
import json
import os
import re
import sqlite3
import sys
import time
from pathlib import Path
from urllib.parse import urljoin, urlsplit

import httpx
import websockets

from .snapshot import MAX_HEADER, MAX_OPTIONS, render_snapshot
from .store import Store, should_record, should_skip_user_response

MAX_BODY_CHARS = 5_000_000
CDP_RECONNECT_INTERVAL_S = float(os.environ.get("BROWSER_RECALL_CDP_RECONNECT_S", "600"))

# Candidate DevToolsActivePort files written by Brave / Chrome / Chromium when remote debugging is enabled (checked in
# order: Brave first). Each is the browser's user-data dir: native packages, snap and flatpak on Linux, macOS, Windows.
def _devtools_port_files() -> list[Path]:
    h = Path.home()
    linux = [  # (config dir name under ~/.config, snap name, flatpak app id)
        ("BraveSoftware/Brave-Browser", "brave", "com.brave.Browser"),
        ("BraveSoftware/Brave-Browser-Beta", None, None),
        ("BraveSoftware/Brave-Browser-Nightly", None, None),
        ("google-chrome", None, "com.google.Chrome"),
        ("google-chrome-beta", None, None),
        ("chromium", "chromium", "org.chromium.Chromium"),
    ]
    out: list[Path] = []
    for d, snap, flat in linux:
        out.append(h / ".config" / d / "DevToolsActivePort")
        if snap:
            out.append(h / "snap" / snap / "current" / ".config" / d / "DevToolsActivePort")
            out.append(h / "snap" / snap / "common" / d / "DevToolsActivePort")
        if flat:
            out.append(h / ".var/app" / flat / "config" / d / "DevToolsActivePort")
    mac = h / "Library/Application Support"
    out += [mac / d / "DevToolsActivePort" for d in (
        "BraveSoftware/Brave-Browser", "BraveSoftware/Brave-Browser-Beta", "BraveSoftware/Brave-Browser-Nightly",
        "Google/Chrome", "Google/Chrome Beta", "Chromium")]
    if os.environ.get("LOCALAPPDATA"):
        win = Path(os.environ["LOCALAPPDATA"])
        out += [win / d / "User Data/DevToolsActivePort" for d in (
            "BraveSoftware/Brave-Browser", "BraveSoftware/Brave-Browser-Beta", "BraveSoftware/Brave-Browser-Nightly",
            "Google/Chrome", "Google/Chrome Beta", "Chromium")]
    return out


DEVTOOLS_PORT_FILES = _devtools_port_files()

# Minimal DOM event collector injected into every tab via Page.addScriptToEvaluateOnNewDocument
EVENT_SCRIPT = r"""(() => {
  if (window.__recallCdpEvents) return;
  window.__recallCdpEvents = true;
  const emit = (type, target, value, context) => {
    try {
      if (typeof window.__recallEv === 'function') {
        window.__recallEv(JSON.stringify({
          type, url: location.href, target: String(target || '').slice(0, 200),
          value: String(value || '').slice(0, 2000), context: context || {}, t: Date.now() / 1000
        }));
      }
    } catch (_) {}
  };
  const isOverlay = el => !el || (el.closest && el.closest('recall-agent')) || el.tagName === 'RECALL-AGENT';
  const labelOf = el => {
    if (!el) return '';
    const s = el.getAttribute && (el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('placeholder') || el.getAttribute('name'));
    if (s) return s.trim().slice(0, 120);
    if (el.id) { const lbl = document.querySelector(`label[for="${CSS.escape(el.id)}"]`); if (lbl) return lbl.textContent.trim().slice(0, 120); }
    const wrap = el.closest && el.closest('label');
    if (wrap) return wrap.textContent.trim().slice(0, 120);
    return (el.innerText || el.textContent || el.value || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  };
  const selOf = el => {
    if (!el || !el.tagName) return '';
    let s = el.tagName.toLowerCase();
    if (el.id) return s + '#' + el.id;
    if (el.getAttribute('name')) s += `[name="${el.getAttribute('name')}"]`;
    else if (el.className && typeof el.className === 'string') {
      const c = el.className.trim().split(/\s+/).slice(0, 2).join('.');
      if (c) s += '.' + c;
    }
    return s.slice(0, 120);
  };
  const rowOf = el => {
    const r = el && el.closest && el.closest('tr, li, article, [role="row"], [role="listitem"]');
    return r ? (r.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 200) : '';
  };
  const pending = new Map();
  const flush = () => {
    for (const [, rec] of pending) emit('input', rec.target, rec.value, rec.context);
    pending.clear();
  };
  document.addEventListener('click', e => {
    const el = e.target && e.target.closest ? e.target.closest('a, button, input, select, summary, [role="button"], [role="link"], [role="tab"]') || e.target : e.target;
    if (!el || isOverlay(el)) return;
    flush();
    const ctx = {selector: selOf(el)};
    if (el.href) ctx.href = el.getAttribute('href') || el.href;
    const form = el.closest && el.closest('form');
    if (form) ctx.form_action = form.getAttribute('action') || '';
    const row = rowOf(el);
    if (row) ctx.row = row;
    emit('click', labelOf(el) || selOf(el), '', ctx);
  }, true);
  document.addEventListener('input', e => {
    const el = e.target;
    if (!el || isOverlay(el) || !('value' in el)) return;
    pending.set(el, {target: labelOf(el) || el.name || selOf(el), value: el.value,
                     context: {selector: selOf(el), name: el.name || '', type: el.type || el.tagName.toLowerCase()}});
  }, true);
  document.addEventListener('change', e => {
    const el = e.target;
    if (!el || isOverlay(el)) return;
    if (el.tagName === 'SELECT') {
      const opt = el.options && el.options[el.selectedIndex];
      emit('select', labelOf(el) || el.name || selOf(el), el.value,
           {selector: selOf(el), name: el.name || '', label: opt ? opt.textContent.trim() : ''});
      pending.delete(el);
    } else if (pending.has(el)) {
      const rec = pending.get(el); emit('input', rec.target, el.value, rec.context); pending.delete(el);
    }
  }, true);
  document.addEventListener('blur', e => {
    const el = e.target;
    if (el && pending.has(el)) { const rec = pending.get(el); emit('input', rec.target, el.value, rec.context); pending.delete(el); }
  }, true);
  document.addEventListener('keydown', e => { if (e.key === 'Enter') flush(); }, true);
  window.addEventListener('pagehide', flush);
  document.addEventListener('submit', e => {
    const f = e.target;
    if (!f || isOverlay(f)) return;
    flush();
    try {
      const fd = new FormData(f, e.submitter || undefined), p = new URLSearchParams(), obj = {};
      for (const [k, v] of fd.entries()) if (typeof v === 'string') { p.append(k, v); obj[k] = v.slice(0, 200); }
      const method = (f.method || 'GET').toUpperCase(), action = f.action || location.href;
      emit('submit', action, p.toString().slice(0, 1000), {method, action, fields: obj});
    } catch (_) {}
  }, true);
  let lastUrl = '';
  const nav = () => {
    if (!location.href.startsWith('http')) return;
    if (location.href !== lastUrl) { lastUrl = location.href; emit('navigate', document.title || location.pathname, location.href, {title: document.title || ''}); }
  };
  for (const fn of ['pushState', 'replaceState']) {
    const orig = history[fn];
    history[fn] = function () { const r = orig.apply(this, arguments); setTimeout(nav, 0); return r; };
  }
  window.addEventListener('popstate', () => setTimeout(nav, 0));
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', nav); else nav();
})();"""

# Compact DOM snapshot script (browser_recall.snapshot, also used by Halo's eval harness)
from .snapshot import _SNAPSHOT_JS as SNAP_JS


def _lower_headers(h: dict | None) -> dict[str, str]:
    return {str(k).lower(): str(v) for k, v in (h or {}).items()}


async def _discover_cdp(explicit: str | None = None) -> tuple[str | None, str, bool]:
    """Locate a browser-level CDP WebSocket URL -> (ws_url, label_or_hint, needs_approval)."""
    target = (explicit or os.environ.get("CDP_ENDPOINT") or "").strip()
    if target:
        if target.startswith(("ws://", "wss://")):
            u = urlsplit(target)
            if u.hostname in ("127.0.0.1", "localhost", "::1") and u.port:
                try:
                    _, w = await asyncio.wait_for(asyncio.open_connection(u.hostname, u.port), 1.0)
                    w.close()
                    await w.wait_closed()
                except Exception:
                    # Stale explicit loopback port (e.g. browser restarted): fall through to auto-discovery
                    target = ""
                else:
                    needs_approval = True
                    try:
                        async with httpx.AsyncClient(timeout=1.0) as hc:
                            r = await hc.get(f"http://{u.hostname}:{u.port}/json/version")
                            if r.status_code == 200 and r.json().get("webSocketDebuggerUrl"):
                                needs_approval = False
                    except Exception:
                        pass
                    return target, f"explicit ({u.hostname}:{u.port})", needs_approval
            if target:
                return target, f"explicit ({target})", False
        else:
            try:
                async with httpx.AsyncClient(timeout=2.5) as hc:
                    r = await hc.get(target.rstrip("/") + "/json/version")
                    d = r.json()
                    if d.get("webSocketDebuggerUrl"):
                        return d["webSocketDebuggerUrl"], d.get("Browser") or target, False
            except Exception:
                return None, f"cannot reach {target}", False

    # 1. Check DevToolsActivePort files written by chrome://inspect/#remote-debugging
    perm_denied: str | None = None
    for pf in DEVTOOLS_PORT_FILES:
        if not pf.exists():
            continue
        try:
            lines = pf.read_text().strip().splitlines()
            port = int(lines[0].strip())
            ws_path = lines[1].strip() if len(lines) > 1 else "/devtools/browser"
            ws_url = f"ws://127.0.0.1:{port}{ws_path}"
            # Quick TCP check before opening WS (avoids unnecessary popups when stale file remains)
            try:
                _, w = await asyncio.wait_for(asyncio.open_connection("127.0.0.1", port), 1.0)
                w.close()
                await w.wait_closed()
            except Exception:
                continue
            label = "Brave" if "Brave" in str(pf) else "Chrome" if "chrome" in str(pf).lower() else "Chromium"
            # Silent HTTP /json/version check: 200 JSON means --remote-debugging-port (no approval dialog);
            # 404/empty means chrome://inspect/#remote-debugging (requires one-time Allow click per WS).
            needs_approval = True
            try:
                async with httpx.AsyncClient(timeout=1.0) as hc:
                    r = await hc.get(f"http://127.0.0.1:{port}/json/version")
                    if r.status_code == 200 and r.json().get("webSocketDebuggerUrl"):
                        needs_approval = False
            except Exception:
                pass
            return ws_url, f"{label} (remote debugging, port {port})", needs_approval
        except PermissionError as e:
            if perm_denied is None:
                perm_denied = str(pf)
            print(f"[cdp] permission denied reading {pf}: {e}", file=sys.stderr, flush=True)
            continue
        except Exception as e:
            print(f"[cdp] cannot read {pf}: {type(e).__name__}: {e}", file=sys.stderr, flush=True)
            continue

    # 2. Fallback: standard localhost:9222 (--remote-debugging-port=9222)
    try:
        async with httpx.AsyncClient(timeout=1.5) as hc:
            r = await hc.get("http://127.0.0.1:9222/json/version")
            d = r.json()
            if d.get("webSocketDebuggerUrl"):
                return d["webSocketDebuggerUrl"], d.get("Browser") or "127.0.0.1:9222", False
    except Exception:
        pass
    if perm_denied:
        py_bin = os.path.realpath(sys.executable)
        return (
            None,
            f"macOS blocked reading {perm_denied} — run `browser-recall grant-access` to grant Full Disk Access to {py_bin}, or `browser-recall connect` from Terminal",
            False,
        )
    return None, "Enable remote debugging at brave://inspect/#remote-debugging or chrome://inspect/#remote-debugging", False


async def discover_cdp_ws(explicit: str | None = None) -> tuple[str | None, str]:
    """Locate a browser-level CDP WebSocket URL (env, DevToolsActivePort file, or localhost:9222)."""
    ws_url, info, _ = await _discover_cdp(explicit)
    return ws_url, info


class CDPRecorder:
    """Persistent CDP connection: records all tabs into Store, and executes live HTTP & browser actions."""

    def __init__(
        self,
        store: Store,
        cdp_endpoint: str | None = None,
        on_status=None,
        *,
        browser_context_id: str | None = None,
        record_incognito: bool = False,
        paused: bool = False,
        declined: bool = False,
        on_declined=None,
        reconnect_interval_s: float = CDP_RECONNECT_INTERVAL_S,
    ):
        self.store = store
        self.cdp_endpoint = cdp_endpoint
        self._on_status = on_status
        self._on_declined = on_declined
        self.browser_context_id = browser_context_id
        self.record_incognito = bool(record_incognito)
        self._incognito_contexts: set[str] = set()
        self.ws = None
        self.connected = False
        self.browser_label = ""
        self.declined = bool(declined)
        self.reconnect_interval_s = max(0.0, float(reconnect_interval_s))
        self.hint = (
            "Remote debugging was declined — click Reconnect CDP when you want to allow it."
            if self.declined
            else "Enable remote debugging at brave://inspect/#remote-debugging or chrome://inspect/#remote-debugging"
        )
        self.paused = bool(paused)

        self._ids = itertools.count(1)
        self._pending: dict[int, asyncio.Future] = {}
        self._sessions: dict[str, dict] = {}   # sessionId -> {targetId, url, title, last_t, tab_num}
        self._targets: dict[str, str] = {}      # targetId -> sessionId
        self._attaching: set[str] = set()
        self._attach_sem = asyncio.Semaphore(8)
        self._http_lock = asyncio.Lock()
        self._inflight: dict[tuple[str, str], dict] = {}  # (sessionId, requestId) -> partial record
        self._early_extra: dict[tuple[str, str], dict] = {}
        self._agent_http: dict | None = None    # active agent http_request enrichment tracker
        self._bg_tasks: set[asyncio.Task] = set()
        self._page_capture_tasks: dict[str, asyncio.Task] = {}
        self._loop_task: asyncio.Task | None = None
        self._stop = False
        self._fail_streak = 0
        self._awaiting_approval = False
        self._tab_seq = itertools.count(1)
        self._last_cookie_sync = 0.0
        self._active_session_id: str | None = None
        self._reconnect_evt = asyncio.Event()
        self._connected_evt = asyncio.Event()
        self._bootstrapped_evt = asyncio.Event()

    def _notify_status(self):
        if self._on_status:
            try:
                self._on_status(self.status())
            except Exception:
                pass

    def _set_declined(self, declined: bool):
        val = bool(declined)
        if self.declined == val:
            return
        self.declined = val
        if self._on_declined:
            try:
                self._on_declined(val)
            except Exception:
                pass

    def status(self) -> dict:
        return {
            "connected": self.connected,
            "browser": self.browser_label,
            "tabs": len(self._sessions),
            "paused": self.paused,
            "declined": self.declined,
            "record_incognito": self.record_incognito,
            "hint": "" if self.connected else self.hint,
        }

    def set_paused(self, paused: bool) -> dict:
        """Stop or resume all database recording cleanly without dropping the CDP connection."""
        self.paused = bool(paused)
        if self.paused:
            for t in list(self._page_capture_tasks.values()):
                if not t.done():
                    t.cancel()
            self._page_capture_tasks.clear()
            self._inflight.clear()
            self._early_extra.clear()
        elif self.connected and self.ws:
            self._spawn(self._sync_cookies(force=True))
        self._notify_status()
        return self.status()

    def start(self):
        if self._loop_task is None or self._loop_task.done():
            self._stop = False
            self._loop_task = asyncio.create_task(self._run_forever())

    def trigger_reconnect(self):
        self._set_declined(False)
        self._fail_streak = 0
        self._reconnect_evt.set()

    async def reconnect(self, timeout: float = 3.0) -> dict:
        """Trigger a CDP connection attempt (never stacks a second approval popup if one is already pending)."""
        if self.connected or self._awaiting_approval:
            return self.status()
        self._set_declined(False)
        self._fail_streak = 0
        self._connected_evt.clear()
        self._reconnect_evt.set()
        self.start()
        try:
            await asyncio.wait_for(self._connected_evt.wait(), timeout)
        except asyncio.TimeoutError:
            pass
        return self.status()

    async def wait_connected(self, timeout: float = 10.0) -> bool:
        """Start (if needed) and wait until CDP is connected and initial tabs are attached."""
        self.start()
        try:
            await asyncio.wait_for(self._bootstrapped_evt.wait(), timeout)
            return self.connected
        except asyncio.TimeoutError:
            return self.connected

    async def stop(self):
        self._stop = True
        self._reconnect_evt.set()
        for t in list(self._page_capture_tasks.values()):
            t.cancel()
        self._page_capture_tasks.clear()
        if self.ws:
            try:
                await self.ws.close()
            except Exception:
                pass
        if self._loop_task:
            self._loop_task.cancel()
            try:
                await self._loop_task
            except BaseException:
                pass
        for t in list(self._bg_tasks):
            t.cancel()
        if self._bg_tasks:
            await asyncio.gather(*list(self._bg_tasks), return_exceptions=True)
        self._bg_tasks.clear()

    async def flush(self):
        """Wait briefly for any in-flight `Network.getResponseBody` saves to land in SQLite."""
        if self.connected:
            await self._sync_cookies(force=True)
        if self._bg_tasks:
            done, _ = await asyncio.wait(list(self._bg_tasks), timeout=2.0)
            _ = done

    # ---------------------------------------------------------------- CDP transport
    async def send(self, method: str, params: dict | None = None, *, session_id: str | None = None, timeout: float = 15.0) -> dict:
        if not self.ws:
            raise RuntimeError("CDP not connected")
        cid = next(self._ids)
        msg: dict = {"id": cid, "method": method}
        if params:
            msg["params"] = params
        if session_id:
            msg["sessionId"] = session_id
        fut = asyncio.get_running_loop().create_future()
        self._pending[cid] = fut
        try:
            await self.ws.send(json.dumps(msg))
            return await asyncio.wait_for(fut, timeout)
        finally:
            self._pending.pop(cid, None)

    def _spawn(self, coro):
        t = asyncio.create_task(coro)
        self._bg_tasks.add(t)

        def _done(task: asyncio.Task):
            self._bg_tasks.discard(task)
            if not task.cancelled():
                exc = task.exception()
                if exc is not None:
                    print(f"[cdp] background task error: {type(exc).__name__}: {exc}", file=sys.stderr, flush=True)

        t.add_done_callback(_done)

    async def _run_forever(self):
        while not self._stop:
            # If user explicitly rejected remote debugging, respect that until they click Reconnect CDP.
            if self.declined:
                self.connected = False
                self._awaiting_approval = False
                if "declined" not in (self.hint or "").lower():
                    self.hint = "Remote debugging was declined — click Reconnect CDP when you want to allow it."
                self._notify_status()
                self._reconnect_evt.clear()
                await self._reconnect_evt.wait()
                continue

            ws_url, info, needs_approval = await _discover_cdp(self.cdp_endpoint)
            if not ws_url:
                self.connected = False
                self._awaiting_approval = False
                self.browser_label = ""
                self.hint = info
                self._notify_status()
                self._reconnect_evt.clear()
                try:
                    await asyncio.wait_for(self._reconnect_evt.wait(), 3.0)
                except asyncio.TimeoutError:
                    pass
                continue

            wait_manual = False
            wait_periodic = False
            reprompt_now = False
            ws_cm = None
            ws = None
            health_task: asyncio.Task | None = None
            try:
                if needs_approval:
                    self._awaiting_approval = True
                    self.hint = f"Click Allow once on the remote debugging prompt in {info}."
                    self._notify_status()
                print(f"[cdp] connecting to {info} ({ws_url}) approval={needs_approval}", file=sys.stderr, flush=True)
                # open_timeout=None for approval mode: never abandon a Chrome/Brave dialog after 15s
                # (abandoning early stacks popups). If neither Allow nor Disallow is clicked within
                # reconnect_interval_s (default 10m), we cleanly close the pending handshake and re-ask.
                # ping_interval=None: never falsely drop an approved browser socket on a missed WS ping.
                ws_cm = websockets.connect(
                    ws_url,
                    max_size=64 * 1024 * 1024,
                    open_timeout=None if needs_approval else 15,
                    ping_interval=None,
                )
                if needs_approval and self.reconnect_interval_s > 0:
                    ws = await asyncio.wait_for(ws_cm.__aenter__(), timeout=self.reconnect_interval_s)
                else:
                    ws = await ws_cm.__aenter__()

                self._awaiting_approval = False
                self._set_declined(False)
                self.ws = ws
                self.connected = True
                self.browser_label = info
                self.hint = ""
                self._fail_streak = 0
                self._sessions.clear()
                self._targets.clear()
                self._inflight.clear()
                self._connected_evt.set()
                self._notify_status()
                print(f"[cdp] connected to {info}", file=sys.stderr, flush=True)
                self._spawn(self._bootstrap())

                if self.reconnect_interval_s > 0:
                    async def _health_check():
                        while not self._stop and self.connected and self.ws is ws:
                            await asyncio.sleep(self.reconnect_interval_s)
                            if self._stop or not self.connected or self.ws is not ws:
                                break
                            try:
                                await self.send("Browser.getVersion", timeout=5.0)
                            except asyncio.CancelledError:
                                break
                            except Exception as he:
                                print(f"[cdp] periodic health check failed ({type(he).__name__}: {he}); reconnecting", file=sys.stderr, flush=True)
                                try:
                                    await ws.close()
                                except Exception:
                                    pass
                                break
                    health_task = asyncio.create_task(_health_check())

                async for raw in ws:
                    try:
                        self._on_message(json.loads(raw))
                    except Exception as me:
                        print(f"[cdp] message handler error: {type(me).__name__}: {me}", file=sys.stderr, flush=True)
                if needs_approval and not self._stop:
                    wait_periodic = True
                    mins = max(1, int(round(self.reconnect_interval_s / 60)))
                    self.hint = f"Disconnected from {info} — retrying in {mins}m or click Reconnect CDP."
                    print(f"[cdp] socket closed cleanly ({info}); will retry automatically in {self.reconnect_interval_s:.0f}s", file=sys.stderr, flush=True)
            except asyncio.CancelledError:
                break
            except asyncio.TimeoutError:
                if needs_approval and self._awaiting_approval:
                    reprompt_now = True
                    self.hint = f"No response to remote debugging prompt in {info} — asking again."
                    print(f"[cdp] approval prompt unanswered after {self.reconnect_interval_s:.0f}s ({info}); re-asking", file=sys.stderr, flush=True)
                else:
                    self._fail_streak += 1
                    self.hint = f"CDP connection timed out: {info}"
            except Exception as e:
                self._fail_streak += 1
                err_s = str(e)
                print(f"[cdp] connection ended ({type(e).__name__}: {err_s}) [{info}]", file=sys.stderr, flush=True)
                if needs_approval:
                    if "403" in err_s or "rejected" in err_s.lower():
                        self._set_declined(True)
                        wait_manual = True
                        self.hint = f"Remote debugging was declined in {info} — click Reconnect CDP when you want to allow it."
                    else:
                        wait_periodic = True
                        mins = max(1, int(round(self.reconnect_interval_s / 60)))
                        self.hint = f"CDP disconnected ({info}) — retrying in {mins}m or click Reconnect CDP."
                else:
                    self.hint = f"CDP connection failed ({type(e).__name__}): {info}"
            finally:
                if health_task is not None and not health_task.done():
                    health_task.cancel()
                    try:
                        await health_task
                    except BaseException:
                        pass
                if ws is not None and ws_cm is not None:
                    try:
                        await ws_cm.__aexit__(None, None, None)
                    except Exception:
                        pass
                self._awaiting_approval = False
                self.ws = None
                self.connected = False
                self._connected_evt.clear()
                self._bootstrapped_evt.clear()
                self._notify_status()
                for fut in list(self._pending.values()):
                    if not fut.done():
                        fut.set_exception(RuntimeError("CDP disconnected"))
                self._pending.clear()

            if self._stop:
                break
            if wait_manual or self.declined:
                # User explicitly declined: never auto-retry until they click Reconnect CDP.
                self._reconnect_evt.clear()
                await self._reconnect_evt.wait()
            elif reprompt_now:
                # Full reconnect_interval_s already elapsed waiting on unanswered prompt: re-ask immediately.
                continue
            elif wait_periodic and self.reconnect_interval_s > 0:
                # Disconnected without rejection: automatically retry after reconnect_interval_s (default 10m),
                # or immediately if the user clicks Reconnect CDP.
                self._reconnect_evt.clear()
                try:
                    await asyncio.wait_for(self._reconnect_evt.wait(), self.reconnect_interval_s)
                except asyncio.TimeoutError:
                    pass
            elif wait_periodic:
                self._reconnect_evt.clear()
                await self._reconnect_evt.wait()
            else:
                await asyncio.sleep(min(2.0 * max(1, self._fail_streak), 10.0))

    async def _refresh_incognito_contexts(self):
        """Query Chromium for all non-default (Incognito / Private) browserContextIds."""
        if self.browser_context_id is not None or not self.ws:
            return
        try:
            res = await self.send("Target.getBrowserContexts", timeout=5.0)
            self._incognito_contexts = set(res.get("browserContextIds") or [])
        except Exception:
            pass

    async def set_record_incognito(self, enabled: bool) -> dict:
        """Live-toggle Incognito / Private window recording without reconnecting CDP."""
        self.record_incognito = bool(enabled)
        if self.connected and self.ws and self.browser_context_id is None:
            await self._refresh_incognito_contexts()
            if not self.record_incognito:
                to_detach = [
                    (sid, s.get("targetId"))
                    for sid, s in list(self._sessions.items())
                    if s.get("browserContextId") in self._incognito_contexts
                ]
                for sid, tid in to_detach:
                    t = self._page_capture_tasks.pop(sid, None)
                    if t and not t.done():
                        t.cancel()
                    self._sessions.pop(sid, None)
                    if tid:
                        self._targets.pop(tid, None)
                    if self._active_session_id == sid:
                        self._active_session_id = next(iter(self._sessions), None)
                    try:
                        await self.send("Target.detachFromTarget", {"sessionId": sid}, timeout=5.0)
                    except Exception:
                        pass
            else:
                try:
                    res = await self.send("Target.getTargets", timeout=5.0)
                    tis = [ti for ti in (res.get("targetInfos") or []) if self._should_attach(ti)]
                    await asyncio.gather(*(self._attach(ti) for ti in tis), return_exceptions=True)
                except Exception:
                    pass
        self._notify_status()
        return self.status()

    async def _bootstrap(self):
        try:
            await self.send("Target.setDiscoverTargets", {"discover": True})
            await self._refresh_incognito_contexts()
            res = await self.send("Target.getTargets")
            tis = [ti for ti in (res.get("targetInfos") or []) if self._should_attach(ti)]
            await asyncio.gather(*(self._attach(ti) for ti in tis), return_exceptions=True)
            self._notify_status()
            await self._sync_cookies()
        except Exception:
            pass
        finally:
            if self.connected:
                self._bootstrapped_evt.set()

    def _should_attach(self, ti: dict) -> bool:
        if ti.get("type") != "page":
            return False
        ctx_id = ti.get("browserContextId")
        if self.browser_context_id:
            if ctx_id != self.browser_context_id:
                return False
        elif not self.record_incognito and ctx_id and ctx_id in self._incognito_contexts:
            return False
        u = ti.get("url") or ""
        return not u.startswith(("devtools://", "chrome-extension://", "chrome://", "brave://"))

    async def _attach(self, ti: dict):
        tid = ti.get("targetId")
        if not tid or tid in self._targets or tid in self._attaching:
            return
        ctx_id = ti.get("browserContextId")
        if self.browser_context_id is None and not self.record_incognito and ctx_id:
            if ctx_id not in self._incognito_contexts:
                await self._refresh_incognito_contexts()
            if ctx_id in self._incognito_contexts:
                return
        self._attaching.add(tid)
        try:
            async with self._attach_sem:
                res = await self.send("Target.attachToTarget", {"targetId": tid, "flatten": True})
                sid = res.get("sessionId")
                if not sid:
                    return
                self._targets[tid] = sid
                self._sessions[sid] = {
                    "targetId": tid, "browserContextId": ctx_id or "", "url": ti.get("url") or "", "title": ti.get("title") or "",
                    "last_t": time.time(), "tab_num": next(self._tab_seq),
                }
                if (ti.get("url") or "").startswith("http") and not self._active_session_id:
                    self._active_session_id = sid
                await asyncio.gather(
                    self.send("Network.enable", {"maxTotalBufferSize": 50_000_000, "maxResourceBufferSize": 10_000_000}, session_id=sid),
                    self.send("Page.enable", session_id=sid),
                    self.send("Runtime.enable", session_id=sid),
                    self.send("Runtime.addBinding", {"name": "__recallEv"}, session_id=sid),
                    self.send("Page.addScriptToEvaluateOnNewDocument", {"source": EVENT_SCRIPT}, session_id=sid),
                    return_exceptions=True,
                )
                # Also inject into the already-loaded document and capture its HTML
                if (ti.get("url") or "").startswith("http"):
                    await self.send("Runtime.evaluate", {"expression": EVENT_SCRIPT, "silent": True}, session_id=sid)
                    if not self.paused:
                        self._schedule_page_capture(sid, delay=0.05)
                self._notify_status()
        except Exception:
            pass
        finally:
            self._attaching.discard(tid)

    def _schedule_page_capture(self, sid: str, *, delay: float = 0.15):
        if self._stop or self.paused or sid not in self._sessions:
            return
        prev = self._page_capture_tasks.pop(sid, None)
        if prev and not prev.done():
            prev.cancel()
        task = asyncio.create_task(self._capture_page_snapshot(sid, delay))
        self._page_capture_tasks[sid] = task
        self._bg_tasks.add(task)

        def _done(t):
            self._bg_tasks.discard(t)
            if self._page_capture_tasks.get(sid) is t:
                self._page_capture_tasks.pop(sid, None)

        task.add_done_callback(_done)

    async def _capture_page_snapshot(self, sid: str, delay: float):
        try:
            if delay > 0:
                await asyncio.sleep(delay)
            if self._stop or self.paused or not self.ws or sid not in self._sessions:
                return
            expr = (
                f"(() => {{ if (!location.href.startsWith('http')) return null; "
                f"const h = document.documentElement ? document.documentElement.outerHTML : ''; "
                f"return {{url: location.href, title: document.title || '', html: h.slice(0, {MAX_BODY_CHARS})}}; }})()"
            )
            r = await self.send("Runtime.evaluate", {"expression": expr, "returnByValue": True, "silent": True},
                                session_id=sid, timeout=5.0)
            val = (r.get("result") or {}).get("value")
            if not isinstance(val, dict) or not val.get("html") or not (val.get("url") or "").startswith("http"):
                return
            sess = self._sessions.get(sid)
            if not sess:
                return
            sess["url"] = val["url"]
            if val.get("title"):
                sess["title"] = val["title"]
            if self.paused:
                return
            await asyncio.to_thread(
                self.store.page, val["url"], val["html"], title=val.get("title") or "", tab_id=sess["tab_num"], source="user"
            )
        except asyncio.CancelledError:
            pass
        except Exception:
            pass

    async def _sync_cookies(self, *, force: bool = False):
        if self.paused:
            return
        now = time.time()
        if not force and now - self._last_cookie_sync < 2.0:
            return
        self._last_cookie_sync = now
        try:
            params = {"browserContextId": self.browser_context_id} if self.browser_context_id else None
            res = await self.send("Storage.getCookies", params)
            if self.paused:
                return
            cks = res.get("cookies") or []
            if cks:
                await asyncio.to_thread(self.store.cookies, [{
                    "domain": c.get("domain"), "name": c.get("name"), "path": c.get("path"), "value": c.get("value"),
                    "secure": c.get("secure"), "httpOnly": c.get("httpOnly"), "sameSite": c.get("sameSite"),
                    "expirationDate": c.get("expires") if (c.get("expires") or -1) > 0 else None,
                } for c in cks])
        except Exception:
            if self.paused:
                return
            # Fallback to first session Network.getAllCookies
            for sid in list(self._sessions):
                try:
                    res = await self.send("Network.getAllCookies", session_id=sid)
                    if self.paused:
                        return
                    cks = res.get("cookies") or []
                    if cks:
                        await asyncio.to_thread(self.store.cookies, [{
                            "domain": c.get("domain"), "name": c.get("name"), "path": c.get("path"), "value": c.get("value"),
                            "secure": c.get("secure"), "httpOnly": c.get("httpOnly"), "sameSite": c.get("sameSite"),
                            "expirationDate": c.get("expires") if (c.get("expires") or -1) > 0 else None,
                        } for c in cks])
                    break
                except Exception:
                    continue

    # ---------------------------------------------------------------- CDP event handling
    def _on_message(self, msg: dict):
        if "id" in msg:
            fut = self._pending.get(msg["id"])
            if fut and not fut.done():
                if "error" in msg:
                    fut.set_exception(RuntimeError(msg["error"].get("message") or str(msg["error"])))
                else:
                    fut.set_result(msg.get("result") or {})
            return

        method = msg.get("method") or ""
        params = msg.get("params") or {}
        sid = msg.get("sessionId")

        if method == "Target.targetCreated":
            ti = params.get("targetInfo") or {}
            if self._should_attach(ti):
                self._spawn(self._attach(ti))
        elif method == "Target.targetInfoChanged":
            ti = params.get("targetInfo") or {}
            tid = ti.get("targetId")
            s_id = self._targets.get(tid)
            if s_id and s_id in self._sessions:
                old_url = self._sessions[s_id]["url"]
                new_url = ti.get("url") or old_url
                self._sessions[s_id].update(url=new_url, title=ti.get("title") or self._sessions[s_id]["title"], last_t=time.time())
                if new_url.startswith("http") and (new_url != old_url or not self._active_session_id):
                    self._active_session_id = s_id
            elif self._should_attach(ti):
                self._spawn(self._attach(ti))
        elif method == "Target.targetDestroyed":
            tid = params.get("targetId")
            s_id = self._targets.pop(tid, None)
            if s_id:
                t = self._page_capture_tasks.pop(s_id, None)
                if t and not t.done():
                    t.cancel()
                self._sessions.pop(s_id, None)
                if self._active_session_id == s_id:
                    self._active_session_id = next(iter(self._sessions), None)
                self._notify_status()

        if not sid or sid not in self._sessions:
            return
        sess = self._sessions[sid]
        sess["last_t"] = time.time()

        if method == "Page.loadEventFired":
            if not self.paused:
                self._schedule_page_capture(sid, delay=0.15)
            return

        if method == "Runtime.bindingCalled" and params.get("name") == "__recallEv":
            if not self.paused:
                try:
                    ev = json.loads(params.get("payload") or "{}")
                    ev["tab_id"] = sess["tab_num"]
                    self.store.events([ev], source="user")
                    if ev.get("url", "").startswith("http"):
                        sess["url"] = ev["url"]
                        self._active_session_id = sid
                    if ev.get("type") == "navigate":
                        self._schedule_page_capture(sid, delay=0.2)
                except Exception:
                    pass
            return

        if method == "Network.requestWillBeSent":
            self._on_req_start(sid, params)
        elif method == "Network.requestWillBeSentExtraInfo":
            key = (sid, params.get("requestId"))
            hdrs = _lower_headers(params.get("headers"))
            ck = hdrs.get("cookie") or "; ".join(
                f"{c['cookie']['name']}={c['cookie']['value']}"
                for c in (params.get("associatedCookies") or [])
                if not c.get("blockedReasons") and (c.get("cookie") or {}).get("name")
            )
            if ck and "cookie" not in hdrs:
                hdrs["cookie"] = ck
            if self._match_agent_req(sid, params.get("requestId")):
                if not self._agent_http["wire_req_headers"]:
                    self._agent_http["wire_req_headers"] = hdrs
                return
            rec = self._inflight.get(key)
            if rec:
                rec["headers"].update(hdrs)
                if ck:
                    rec["req_cookies"] = ck
            else:
                self._early_extra[key] = {"headers": hdrs, "req_cookies": ck}
        elif method == "Network.responseReceived":
            self._on_resp_recv(sid, params)
        elif method == "Network.responseReceivedExtraInfo":
            hdrs = _lower_headers(params.get("headers"))
            if "set-cookie" in hdrs and not self.paused:
                self._spawn(self._sync_cookies(force=True))
            if self._match_agent_req(sid, params.get("requestId")):
                self._agent_http["resp_headers"].update(hdrs)
                return
            rec = self._inflight.get((sid, params.get("requestId")))
            if rec:
                rec["resp_headers"].update(hdrs)
        elif method == "Network.loadingFinished":
            rid = params.get("requestId")
            if self._match_agent_req(sid, rid):
                return
            rec = self._inflight.pop((sid, rid), None)
            if rec and not self.paused:
                self._spawn(self._finish_request(sid, rid, rec))
        elif method == "Network.loadingFailed":
            self._inflight.pop((sid, params.get("requestId")), None)

    def _match_agent_req(self, sid: str, rid: str | None, url: str | None = None) -> bool:
        ah = self._agent_http
        if not ah or ah["sid"] != sid:
            return False
        if rid and rid in ah["rids"]:
            return True
        if url and url == ah["url"]:
            if rid:
                ah["rids"].add(rid)
            return True
        return False

    def _on_req_start(self, sid: str, params: dict):
        rid = params.get("requestId")
        req = params.get("request") or {}
        url = req.get("url") or ""
        rtype = (params.get("type") or "").lower()
        kind = {"document": "document", "xhr": "xhr", "fetch": "fetch", "subdocument": "frame"}.get(rtype, rtype)

        # Redirect hop? Record redirect metadata on agent_http or finalize hop 1 for normal traffic
        redir = params.get("redirectResponse")
        if redir:
            if self._match_agent_req(sid, rid):
                if not self._agent_http["redirect_status"]:
                    self._agent_http["redirect_status"] = redir.get("status")
                    self._agent_http["location"] = url
                return
            prev = self._inflight.pop((sid, rid), None)
            if prev and not self.paused:
                rh = _lower_headers(redir.get("headers"))
                prev.update(status=redir.get("status"), location=url, resp_headers={**prev["resp_headers"], **rh},
                            resp_type=redir.get("mimeType") or rh.get("content-type") or "")
                self.store.requests([prev], source="user")

        if self._match_agent_req(sid, rid, url):
            return
        if self.paused:
            return
        method = (req.get("method") or "GET").upper()
        if not should_record(url, kind, method, source="user"):
            return
        sess = self._sessions[sid]
        hdrs = _lower_headers(req.get("headers"))
        early = self._early_extra.pop((sid, rid), None)
        if early:
            hdrs.update(early["headers"])
        self._inflight[(sid, rid)] = {
            "t": time.time(),
            "tab_id": sess["tab_num"],
            "tab_url": sess.get("url") or "",
            "method": (req.get("method") or "GET").upper(),
            "url": url,
            "final_url": url,
            "kind": kind or "fetch",
            "headers": hdrs,
            "req_cookies": (early["req_cookies"] if early and early.get("req_cookies") else "") or hdrs.get("cookie") or "",
            "body": req.get("postData") or "",
            "has_post_data": bool(req.get("hasPostData")),
            "referer": hdrs.get("referer") or params.get("documentURL") or "",
            "status": None,
            "location": "",
            "resp_headers": {},
            "resp_type": "",
            "resp": "",
        }

    def _on_resp_recv(self, sid: str, params: dict):
        rid = params.get("requestId")
        resp = params.get("response") or {}
        rh = _lower_headers(resp.get("headers"))
        if self._match_agent_req(sid, rid):
            self._agent_http["resp_headers"].update(rh)
            return
        rec = self._inflight.get((sid, rid))
        if not rec:
            return
        rec["status"] = resp.get("status")
        rec["final_url"] = resp.get("url") or rec["url"]
        rec["resp_headers"].update(rh)
        rec["resp_type"] = rh.get("content-type") or resp.get("mimeType") or ""
        if rh.get("location"):
            rec["location"] = rh["location"]

    async def _finish_request(self, sid: str, rid: str, rec: dict):
        if self.paused:
            return
        resp_ct = (rec.get("resp_type") or "").lower()
        if should_skip_user_response(rec.get("url") or "", rec.get("method"), resp_ct, rec.get("status")):
            return
        if not rec.get("body") and rec.get("has_post_data"):
            try:
                pd = await self.send("Network.getRequestPostData", {"requestId": rid}, session_id=sid, timeout=3.0)
                if pd.get("postData"):
                    rec["body"] = str(pd["postData"])[:MAX_BODY_CHARS]
            except Exception:
                pass
        body_text = ""
        try:
            r = await self.send("Network.getResponseBody", {"requestId": rid}, session_id=sid, timeout=5.0)
            raw = r.get("body") or ""
            if r.get("base64Encoded"):
                raw_bytes = base64.b64decode(raw)
                if any(resp_ct.startswith(p) for p in ("image/", "video/", "audio/", "font/")):
                    body_text = f"<binary {len(raw_bytes)} bytes>"
                else:
                    body_text = raw_bytes.decode("utf-8", "replace")[:MAX_BODY_CHARS]
            else:
                body_text = raw[:MAX_BODY_CHARS]
        except Exception:
            body_text = ""
        if self.paused:
            return
        rec["resp"] = body_text
        await asyncio.to_thread(self.store.requests, [rec], "user")
        if rec["kind"] == "document" and body_text and "html" in (rec.get("resp_type") or "").lower():
            sess = self._sessions.get(sid) or {}
            await asyncio.to_thread(
                self.store.page, rec["final_url"], body_text, title=sess.get("title") or "", t=rec["t"],
                tab_id=rec["tab_id"], source="user",
            )

    # ---------------------------------------------------------------- Live execution (http_request + browser control)
    def set_active_target(self, target_id: str | None) -> str | None:
        """Select the CDP session matching a specific targetId (e.g. synced from cdp-scope)."""
        if target_id and target_id in self._targets:
            sid = self._targets[target_id]
            if sid in self._sessions:
                self._active_session_id = sid
                self._sessions[sid]["last_t"] = time.time()
                return sid
        return self._active_session_id

    def set_active_tab(self, url: str | None = None, title: str | None = None) -> str | None:
        """Select the CDP target matching the tab where the user summoned the overlay."""
        if not url and not title:
            return self._active_session_id
        url_no_hash = url.split("#", 1)[0] if url else ""
        for matcher in (
            lambda s: url and s.get("url") == url,
            lambda s: url_no_hash and (s.get("url") or "").split("#", 1)[0] == url_no_hash,
            lambda s: title and s.get("title") == title and (s.get("url") or "").startswith("http"),
        ):
            for sid, s in self._sessions.items():
                if matcher(s):
                    self._active_session_id = sid
                    s["last_t"] = time.time()
                    return sid
        return self._active_session_id

    def _pick_session(self, origin: str | None = None) -> tuple[str | None, dict | None]:
        cands = [(sid, s) for sid, s in self._sessions.items() if (s.get("url") or "").startswith("http")]
        if origin:
            if self._active_session_id and self._active_session_id in self._sessions:
                s = self._sessions[self._active_session_id]
                su = s.get("url") or ""
                if su.startswith("http") and f"{urlsplit(su).scheme}://{urlsplit(su).netloc}" == origin:
                    return self._active_session_id, s
            same = [(sid, s) for sid, s in cands if f"{urlsplit(s['url']).scheme}://{urlsplit(s['url']).netloc}" == origin]
            if same:
                same.sort(key=lambda x: x[1]["last_t"], reverse=True)
                return same[0]
            return None, None
        if self._active_session_id and self._active_session_id in self._sessions:
            s = self._sessions[self._active_session_id]
            if (s.get("url") or "").startswith("http"):
                return self._active_session_id, s
        if not cands:
            return None, None
        cands.sort(key=lambda x: x[1]["last_t"], reverse=True)
        return cands[0]

    @staticmethod
    def _extract_csrf_from_text(resp_t: str, resp_b: str) -> str:
        if not resp_b or not isinstance(resp_b, str):
            return ""
        if "json" in (resp_t or "").lower() or resp_b.lstrip().startswith("{"):
            m = re.search(r'"(?:csrf|csrf_token|csrfToken|_csrf)"\s*:\s*"([^"]{6,256})"', resp_b)
            if m:
                return m.group(1)
        if "html" in (resp_t or "").lower() or "<meta" in resp_b or "<input" in resp_b:
            m = re.search(
                r'name=["\'][^"\']*csrf[^"\']*["\'][^>]*?(?:content|value)=["\']([^"\']{6,256})["\']'
                r'|(?:content|value)=["\']([^"\']{6,256})["\'][^>]*?name=["\'][^"\']*csrf[^"\']*["\']',
                resp_b,
                re.I,
            )
            if m:
                return m.group(1) or m.group(2) or ""
        return ""

    def _discover_origin_csrf(self, origin: str, cks: list[dict] | None = None) -> str:
        """Strictly same-origin-first CSRF lookup from recorded requests/pages before port-shared cookies.

        RFC 6265 cookies are port-agnostic on 127.0.0.1/localhost, so exact `WHERE origin = ?` recordings
        and `pages` rows MUST take precedence over `cks` to prevent cross-port CSRF collisions on multi-site tasks.
        """
        try:
            uri = f"file:{self.store.path}?mode=ro"
            conn = sqlite3.connect(uri, uri=True, timeout=1.5)
            try:
                rows = conn.execute(
                    "SELECT req_headers, resp_type, resp_body FROM requests WHERE origin = ? ORDER BY id DESC LIMIT 40",
                    (origin,),
                ).fetchall()
                for req_h, resp_t, resp_b in rows:
                    if req_h:
                        try:
                            hd = json.loads(req_h) if isinstance(req_h, str) else req_h
                            for hk, hv in (hd or {}).items():
                                if hk.lower() in ("x-csrf-token", "x-xsrf-token", "csrf-token") and hv:
                                    return str(hv)
                        except Exception:
                            pass
                    tok = self._extract_csrf_from_text(resp_t or "", resp_b or "")
                    if tok:
                        return tok
                u = urlsplit(origin)
                if u.netloc:
                    prows = conn.execute(
                        "SELECT html FROM pages WHERE host = ? ORDER BY id DESC LIMIT 5",
                        (u.netloc,),
                    ).fetchall()
                    for (html_b,) in prows:
                        tok = self._extract_csrf_from_text("text/html", html_b or "")
                        if tok:
                            return tok
            finally:
                conn.close()
        except Exception:
            pass
        # Only fall back to cookies when host is NOT a multi-port loopback origin, or when cookie name isn't colliding.
        u = urlsplit(origin)
        is_multiport_loopback = u.hostname in ("127.0.0.1", "localhost", "::1") and bool(u.port)
        if not is_multiport_loopback:
            for c in (cks or []):
                cn = (c.get("name") or "").lower()
                if ("csrf" in cn or "xsrf" in cn) and c.get("value"):
                    return str(c["value"])
        return ""

    def _discover_origin_spa_csrf_path(self, origin: str) -> str:
        """If same-origin recorded HTML is an SPA that bootstraps CSRF via fetch('/api/...'), return that path."""
        try:
            uri = f"file:{self.store.path}?mode=ro"
            conn = sqlite3.connect(uri, uri=True, timeout=1.5)
            try:
                rows = conn.execute(
                    "SELECT resp_body FROM requests WHERE origin = ? AND (resp_type LIKE '%html%' OR path = '/') ORDER BY id DESC LIMIT 10",
                    (origin,),
                ).fetchall()
                u = urlsplit(origin)
                prows = (
                    conn.execute("SELECT html FROM pages WHERE host = ? ORDER BY id DESC LIMIT 5", (u.netloc,)).fetchall()
                    if u.netloc
                    else []
                )
                for (body_txt,) in list(rows) + list(prows):
                    if not body_txt or not isinstance(body_txt, str):
                        continue
                    m = re.search(r"""fetch\(\s*['"](/api/(?:session|csrf|auth|me)[^'"]*)['"]""", body_txt, re.I)
                    if m:
                        return m.group(1)
            finally:
                conn.close()
        except Exception:
            pass
        return "/api/session"

    async def active_tab_url(self) -> str:
        _, s = self._pick_session()
        return (s.get("url") or "") if s else ""

    async def http_request(self, method: str, url: str, headers: dict[str, str], body: str | None, *, task_id: str | None = None) -> dict:
        if not self.connected:
            raise RuntimeError(self.hint or "Chrome/Brave CDP is not connected")
        u = urlsplit(url)
        origin = f"{u.scheme}://{u.netloc}"
        sid, sess = self._pick_session(origin)
        is_write = method.upper() not in ("GET", "HEAD", "OPTIONS")
        has_caller_csrf = any(k.lower() in ("x-csrf-token", "x-xsrf-token", "csrf-token") for k in (headers or {}))
        fallback_csrf = self._discover_origin_csrf(origin) if (is_write and not has_caller_csrf) else ""

        if sid and sess:
            # Same-origin: run fetch() inside the tab via CDP Runtime.evaluate (bypasses CSP, full session/Origin/SameSite!)
            async with self._http_lock:
                self._agent_http = {"sid": sid, "url": url, "rids": set(), "wire_req_headers": {}, "resp_headers": {}, "redirect_status": None, "location": ""}
                is_loopback_port = u.hostname in ("127.0.0.1", "localhost", "::1") and bool(u.port)
                expr = f"""(async () => {{
                  const hdrs = Object.assign({{}}, {json.dumps(headers)});
                  let b = {json.dumps(body)};
                  let csrfAttached = false;
                  const m = {json.dumps(method)};
                  if (m !== 'GET' && m !== 'HEAD' && m !== 'OPTIONS') {{
                    const hasCsrf = Object.keys(hdrs).some(k => /^(x-csrf-token|x-xsrf-token|csrf-token)$/i.test(k));
                    const q = s => document.querySelector(s);
                    const field = q('input[name*=csrf i]');
                    const el = q('meta[name*=csrf i]') || field || q('input[name*=token i][type=hidden]');
                    const jsCsrf = (typeof CSRF === 'string' && CSRF.length >= 6) ? CSRF : ((typeof window !== 'undefined' && typeof window.CSRF === 'string' && window.CSRF.length >= 6) ? window.CSRF : '');
                    const ckMatch = {json.dumps(not is_loopback_port)} ? document.cookie.match(/(?:^|;\\s*)(?:csrf|xsrf|_csrf)[^=]*=([^;]+)/i) : null;
                    const tok = (el && (el.content || el.value)) || jsCsrf || {json.dumps(fallback_csrf)} || (ckMatch && decodeURIComponent(ckMatch[1]));
                    if (tok && !hasCsrf) {{
                      hdrs['x-csrf-token'] = tok;
                      csrfAttached = true;
                    }}
                    const ctKey = Object.keys(hdrs).find(k => k.toLowerCase() === 'content-type');
                    const reqCt = ctKey ? hdrs[ctKey] : '';
                    if (tok && field && b !== null && /x-www-form-urlencoded/i.test(reqCt) && !new URLSearchParams(b).has(field.name)) {{
                      b += (b ? '&' : '') + encodeURIComponent(field.name) + '=' + encodeURIComponent(tok);
                      csrfAttached = true;
                    }}
                  }}
                  const init = {{method: m, headers: hdrs, credentials: 'include', redirect: 'follow'}};
                  if (b !== null && init.method !== 'GET' && init.method !== 'HEAD') init.body = b;
                  const res = await fetch({json.dumps(url)}, init);
                  const rh = {{}}; res.headers.forEach((v, k) => {{ rh[k] = v; }});
                  const ct = res.headers.get('content-type') || '';
                  if (/^image\\//i.test(ct)) {{
                    const buf = await res.arrayBuffer();
                    const bytes = new Uint8Array(buf);
                    let bin = '';
                    const chunk = 0x8000;
                    for (let i = 0; i < bytes.length; i += chunk) {{
                      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
                    }}
                    return {{status: res.status, final_url: res.url || {json.dumps(url)}, resp_headers: rh, resp_type: ct, body: `<binary ${{bytes.length}} bytes>`, body_b64: btoa(bin), byte_length: bytes.length, csrf_attached: csrfAttached}};
                  }}
                  const text = /^(video|audio|font)\\//i.test(ct) ? '' : (await res.text()).slice(0, {MAX_BODY_CHARS});
                  return {{status: res.status, final_url: res.url || {json.dumps(url)}, resp_headers: rh, resp_type: ct, body: text, csrf_attached: csrfAttached}};
                }})()"""
                try:
                    r = await self.send("Runtime.evaluate", {"expression": expr, "awaitPromise": True, "returnByValue": True}, session_id=sid, timeout=60.0)
                    if r.get("exceptionDetails"):
                        raise RuntimeError(r["exceptionDetails"].get("text") or "fetch failed")
                    out = (r.get("result") or {}).get("value") or {}
                finally:
                    wire = self._agent_http or {}
                    self._agent_http = None
            wire_req = wire.get("wire_req_headers") or {}
            resp_headers = {**(wire.get("resp_headers") or {}), **(out.get("resp_headers") or {})}
            req_cookies = wire_req.get("cookie") or ""
            tab_id = sess["tab_num"]
            redirect_status = wire.get("redirect_status")
            location = wire.get("location") or ""
        else:
            # Cross-origin (no open tab for that site): fetch cookies from CDP jar, run httpx hop-by-hop, feed Set-Cookie back!
            any_sid, _ = self._pick_session()
            cks = []
            try:
                if any_sid:
                    ck_res = await self.send("Network.getCookies", {"urls": [url]}, session_id=any_sid)
                else:
                    sc_params = {"browserContextId": self.browser_context_id} if self.browser_context_id else None
                    ck_res = await self.send("Storage.getCookies", sc_params)
                cks = ck_res.get("cookies") or []
            except Exception:
                pass
            req_cookies = "; ".join(f"{c['name']}={c['value']}" for c in cks if c.get("name"))
            send_hdrs = dict(headers)
            if req_cookies:
                send_hdrs["cookie"] = req_cookies
            csrf_attached = False
            if is_write and not has_caller_csrf:
                tok = fallback_csrf or self._discover_origin_csrf(origin, cks)
                if tok:
                    send_hdrs["x-csrf-token"] = tok
                    csrf_attached = True
            redirect_status, location = None, ""
            cur_url, cur_method, cur_body = url, method, body
            set_cookies: list[tuple[str, str]] = []
            async with httpx.AsyncClient(follow_redirects=False, timeout=45.0) as hc:
                spa_csrf_probed = False
                for _ in range(9):
                    resp = await hc.request(cur_method, cur_url, headers=send_hdrs, content=cur_body)
                    for sc in resp.headers.get_list("set-cookie"):
                        set_cookies.append((cur_url, sc))
                    # If an SPA site has no open tab yet (so its boot fetch('/api/session') hasn't run) and rejected an
                    # un-headered write with 403 invalid CSRF, fetch its same-origin session bootstrap once & retry cleanly.
                    if (
                        resp.status_code == 403
                        and is_write
                        and not has_caller_csrf
                        and not csrf_attached
                        and not spa_csrf_probed
                        and "csrf" in (resp.text or "").lower()
                    ):
                        spa_csrf_probed = True
                        boot_path = self._discover_origin_spa_csrf_path(origin)
                        boot_url = urljoin(origin + "/", boot_path.lstrip("/"))
                        try:
                            boot_hdrs = {"cookie": req_cookies} if req_cookies else {}
                            b_resp = await hc.get(boot_url, headers=boot_hdrs)
                            for sc in b_resp.headers.get_list("set-cookie"):
                                set_cookies.append((boot_url, sc))
                            b_ct = b_resp.headers.get("content-type", "")
                            b_tok = self._extract_csrf_from_text(b_ct, b_resp.text)
                            if b_resp.status_code == 200 and b_tok:
                                self.store.requests([{
                                    "url": boot_url,
                                    "final_url": str(b_resp.url),
                                    "method": "GET",
                                    "kind": "fetch",
                                    "source": "agent",
                                    "task_id": task_id,
                                    "tab_id": None,
                                    "headers": boot_hdrs,
                                    "req_cookies": req_cookies,
                                    "body": "",
                                    "status": b_resp.status_code,
                                    "location": "",
                                    "resp_headers": {k.lower(): v for k, v in b_resp.headers.items()},
                                    "resp_type": b_ct,
                                    "resp": b_resp.text[:MAX_BODY_CHARS],
                                }], source="agent", task_id=task_id)
                                send_hdrs["x-csrf-token"] = b_tok
                                csrf_attached = True
                                continue
                        except Exception:
                            pass
                    if resp.status_code in (301, 302, 303, 307, 308) and resp.headers.get("location"):
                        nxt = urljoin(cur_url, resp.headers["location"])
                        if redirect_status is None:
                            redirect_status, location = resp.status_code, nxt
                        if resp.status_code in (301, 302, 303):
                            cur_method, cur_body = "GET", None
                        cur_url = nxt
                        continue
                    break
            if set_cookies:
                from http.cookies import SimpleCookie
                cdp_cks = []
                for sc_url, sc_hdr in set_cookies:
                    sc_u = urlsplit(sc_url)
                    jar = SimpleCookie()
                    try:
                        jar.load(sc_hdr)
                    except Exception:
                        continue
                    for cname, m in jar.items():
                        cdp_cks.append({
                            "name": cname,
                            "value": m.value,
                            "domain": m["domain"] or sc_u.hostname or "",
                            "path": m["path"] or "/",
                            "secure": bool(m["secure"]),
                            "httpOnly": bool(m["httponly"]),
                        })
                if cdp_cks:
                    try:
                        set_params: dict = {"cookies": cdp_cks}
                        if self.browser_context_id:
                            set_params["browserContextId"] = self.browser_context_id
                        await self.send("Storage.setCookies", set_params)
                        await self._sync_cookies(force=True)
                    except Exception:
                        pass
            resp_headers = {k.lower(): v for k, v in resp.headers.items()}
            ct = resp_headers.get("content-type") or ""
            if ct.lower().startswith("image/"):
                raw_img = resp.content
                out = {
                    "status": resp.status_code,
                    "final_url": str(resp.url),
                    "resp_headers": resp_headers,
                    "resp_type": ct,
                    "body": f"<binary {len(raw_img)} bytes>",
                    "body_b64": base64.b64encode(raw_img).decode("ascii"),
                    "byte_length": len(raw_img),
                    "csrf_attached": csrf_attached,
                }
            else:
                text = "" if any(ct.lower().startswith(p) for p in ("video/", "audio/", "font/")) else resp.text[:MAX_BODY_CHARS]
                out = {"status": resp.status_code, "final_url": str(resp.url), "resp_headers": resp_headers, "resp_type": ct, "body": text, "csrf_attached": csrf_attached}
            wire_req = send_hdrs
            tab_id = None

        ids = self.store.requests([{
            "url": url,
            "final_url": out.get("final_url") or url,
            "method": method,
            "kind": "fetch",
            "source": "agent",
            "task_id": task_id,
            "tab_id": tab_id,
            "headers": {**headers, **wire_req},
            "req_cookies": req_cookies,
            "body": body or "",
            "status": out.get("status"),
            "location": location,
            "resp_headers": resp_headers,
            "resp_type": out.get("resp_type") or "",
            "resp": out.get("body") or "",
        }], source="agent", task_id=task_id)
        out["request_id"] = ids[0] if ids else None
        out["redirect_status"] = redirect_status
        out["location"] = location
        return out

    # ---------------------------------------------------------------- Clean CDP browser control (for overlay tasks)
    async def _eval(self, sid: str, expr: str, *, await_promise: bool = False, timeout: float = 20.0):
        r = await self.send("Runtime.evaluate", {"expression": expr, "awaitPromise": await_promise, "returnByValue": True},
                            session_id=sid, timeout=timeout)
        if r.get("exceptionDetails"):
            raise RuntimeError(r["exceptionDetails"].get("text") or "JS evaluation error")
        return (r.get("result") or {}).get("value")

    async def _wait_ready(self, sid: str, timeout: float = 5.0):
        deadline = time.monotonic() + timeout
        await asyncio.sleep(0.35)
        while time.monotonic() < deadline:
            try:
                state = await self._eval(sid, "document.readyState", timeout=3.0)
                if state in ("interactive", "complete"):
                    return
            except Exception:
                pass
            await asyncio.sleep(0.15)

    async def browser_open(self, url: str) -> str:
        if not self.connected:
            raise RuntimeError(self.hint or "Chrome/Brave CDP is not connected")
        sid, sess = self._pick_session()
        if not sid:
            if not url.startswith(("http://", "https://")):
                raise RuntimeError("No open web tab in Chrome/Brave (pass a full http/https URL)")
            res = await self.send("Target.createTarget", {"url": url})
            tid = res.get("targetId")
            if not tid:
                raise RuntimeError("Could not open a browser tab via CDP")
            await self._attach({"targetId": tid, "type": "page", "url": url, "title": ""})
            sid = self._targets.get(tid)
            if not sid:
                raise RuntimeError("Could not attach to newly opened tab")
            self._active_session_id = sid
            await self._wait_ready(sid, timeout=6.0)
            return await self.browser_snapshot()
        abs_url = urljoin(sess["url"], url) if not url.startswith(("http://", "https://")) else url
        await self.send("Page.navigate", {"url": abs_url}, session_id=sid)
        sess["url"] = abs_url
        await self._wait_ready(sid, timeout=6.0)
        return await self.browser_snapshot()

    async def browser_snapshot(self, part: int = 1) -> str:
        if not self.connected:
            raise RuntimeError(self.hint or "Chrome/Brave CDP is not connected")
        sid, _ = self._pick_session()
        if not sid:
            raise RuntimeError("No open web tab in Chrome/Brave")
        snap = await self._eval(sid, f"({SNAP_JS})([{MAX_HEADER}, {MAX_OPTIONS}])")
        if snap and isinstance(snap, dict) and snap.get("url"):
            self._sessions[sid]["url"] = snap["url"]
            if snap.get("title"):
                self._sessions[sid]["title"] = snap["title"]
        return render_snapshot(snap, part=part)

    async def browser_act(self, action: str, ref: str, value: str = "", submit: bool = False) -> str:
        if not self.connected:
            raise RuntimeError(self.hint or "Chrome/Brave CDP is not connected")
        sid, _ = self._pick_session()
        if not sid:
            raise RuntimeError("No open web tab in Chrome/Brave")
        js = f"""(() => {{
          const el = document.querySelector('[data-ref=' + {json.dumps(ref)} + ']');
          if (!el) return 'error: element ' + {json.dumps(ref)} + ' not found (run browser_snapshot first)';
          el.scrollIntoView({{block: 'center'}});
          const act = {json.dumps(action)};
          if (act === 'click') {{ el.click(); return 'ok'; }}
          if (act === 'type') {{
            el.focus();
            const d = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value');
            if (d && d.set) d.set.call(el, {json.dumps(value)}); else el.value = {json.dumps(value)};
            el.dispatchEvent(new Event('input', {{bubbles: true}}));
            el.dispatchEvent(new Event('change', {{bubbles: true}}));
            if ({json.dumps(bool(submit))}) {{
              if (el.form && el.form.requestSubmit) el.form.requestSubmit();
              else el.dispatchEvent(new KeyboardEvent('keydown', {{key: 'Enter', bubbles: true}}));
            }}
            return 'ok';
          }}
          if (act === 'select') {{
            const v = {json.dumps(value)};
            const opt = [...(el.options || [])].find(o => o.value === v || o.text.trim() === v);
            if (!opt) return 'error: option ' + v + ' not found';
            el.value = opt.value;
            el.dispatchEvent(new Event('input', {{bubbles: true}}));
            el.dispatchEvent(new Event('change', {{bubbles: true}}));
            return 'ok';
          }}
          return 'error: unknown action ' + act;
        }})()"""
        r = await self._eval(sid, js)
        if isinstance(r, str) and r.startswith("error:"):
            return r
        await self._wait_ready(sid, timeout=4.0)
        return await self.browser_snapshot()
