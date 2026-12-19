"""Async Playwright wrapper with a compact, ref-based page snapshot."""
from __future__ import annotations

import asyncio
import difflib
import os
import shutil
import tempfile
from pathlib import Path
from urllib.parse import urljoin

from playwright.async_api import Browser, BrowserContext, Page, async_playwright

from . import config
from .recall_client import Daemon, RecallMCP, free_port, page_js

MAX_HEADER = 200  # chars of page header/nav text (e.g. "Signed in as <user>")
MAX_OPTIONS = 60  # options listed per <select>; the selected one is always shown, the rest are counted

# Shared by the page snapshot and the replay renderer (here and in browser-recall's daemon): what a sighted reader of
# the page sees. `vis` uses the element's own window, so it also works inside the replay's scratch iframe. Password
# values are never shown. One source: browser-recall/daemon/replay-page-js.json (recall_client.page_js).
PAGE_JS = page_js()["PAGE_JS"]

# Tags every visible interactive element with data-ref="eN" (kept stable within one document) and returns all of them
# as [desc] plus the whole main text, header text and notices; render_snapshot shows them one part at a time.
# Non-link elements also show their DOM id and data-* values (e.g. `#sub-3` on a forum's Subscribe button), and
# submit buttons the form they post to.
_SNAPSHOT_JS = r"""
([maxHeader, maxOpts]) => {
""" + PAGE_JS + r"""
  const sel = 'a[href],button,input:not([type=hidden]),select,textarea,[role=button],[role=link],[onclick],summary';
  window.__refN = window.__refN || 0;
  const label = el => {
    if (el.id) { const l = document.querySelector(`label[for="${CSS.escape(el.id)}"]`); if (l) return l.innerText; }
    const p = el.closest('label'); return p ? p.innerText : '';
  };
  const out = [];
  for (const el of document.querySelectorAll(sel)) {
    if (el.disabled || !vis(el)) continue;
    if (!el.dataset.ref) el.dataset.ref = 'e' + (++window.__refN);
    const tag = el.tagName.toLowerCase(); let d;
    if (tag === 'a') d = `link "${clip(el.innerText || el.title || el.getAttribute('aria-label'), 60)}" -> ${el.getAttribute('href')}`;
    else if (tag === 'select') {
      const all = [...el.options], shown = all.slice(0, maxOpts).concat(all.slice(maxOpts).filter(o => o.selected));
      const opts = shown.map(o => (o.selected ? '*' : '') + clip(o.textContent, 25) + (o.value !== o.textContent.trim() ? `=${clip(o.value, 20)}` : ''));
      const more = all.length - shown.length;
      d = `select ${el.name || ''} "${clip(label(el) || el.getAttribute('aria-label'), 40)}" [${opts.join(' | ')}${more > 0 ? ` | … (${more} more options not shown)` : ''}]`;
    } else if (tag === 'input' || tag === 'textarea') {
      const t = tag === 'textarea' ? 'textarea' : (el.type || 'text');
      if (t === 'submit' || t === 'button') d = `button "${clip(el.value, 40)}"`;
      else {
        const lab = clip(label(el) || el.getAttribute('aria-label') || el.placeholder, 40);
        const val = (t === 'checkbox' || t === 'radio') ? (el.checked ? ' checked' : ' unchecked') + ` value=${clip(el.value, 20)}`
          : (el.value ? ` value="${t === 'password' ? MASK : clip(el.value, 40)}"` : '');
        d = `${t} ${el.name || ''} "${lab}"${val}`;
      }
    } else d = `button "${clip(el.innerText || el.value || el.getAttribute('aria-label') || el.title, 50)}"`;
    const pressed = el.getAttribute('aria-pressed'), selected = el.getAttribute('aria-selected');
    if (pressed === 'true' || pressed === 'mixed') d += ' pressed';
    else if (pressed === 'false') d += ' not-pressed';
    if (selected === 'true') d += ' selected';
    if (tag !== 'a') {
      const x = [];
      if (el.id) x.push('#' + clip(el.id, 30));
      for (const [k, v] of Object.entries(el.dataset)) if (k !== 'ref' && v && x.length < 3) x.push(`data-${k}=${clip(v, 24)}`);
      if (el.form && el.type === 'submit' && (el.form.getAttribute('method') || '').toLowerCase() === 'post') {
        try { x.push('form=POST ' + new URL(el.form.getAttribute('action') || location.href, location.href).pathname); } catch (e) {}
      }
      if (x.length) d += ' ' + x.join(' ');
    }
    out.push(`[${el.dataset.ref}] ${d}`);
  }
  const main = document.querySelector('main') || document.body;
  const hdr = main === document.body ? [] : outside(main, [...document.querySelectorAll('header, nav, [role=banner]')]);
  const header = clip(hdr.map(h => h.innerText).join(' '), maxHeader);
  const notice = notices(document, main).map(n => n.err && !/^error\b/i.test(n.text) ? 'error: ' + n.text : n.text).join(' / ');
  return {title: document.title, url: location.href, header, notice, elements: out, text: pageText(main, false)};
}
"""


def _text_parts(text: str, n: int) -> list[str]:
    """Page text in parts of at most n chars, split at line ends (a longer line is split inside)."""
    parts, cur = [], ""
    for line in text.split("\n"):
        while len(line) > n:
            if cur:
                parts.append(cur)
                cur = ""
            parts.append(line[:n])
            line = line[n:]
        if cur and len(cur) + 1 + len(line) > n:
            parts.append(cur)
            cur = ""
        cur = f"{cur}\n{line}" if cur else line
    return parts + [cur] if cur or not parts else parts


def render_snapshot(s: dict, part: int = 1) -> str:
    """The snapshot as text. A page with more than max_elements elements or max_text chars of text is shown in parts;
    every part says what it leaves out and how to see it (browser_snapshot with part=N), nothing is cut silently."""
    cfg = config.CFG
    header = f"header: {s['header']}\n" if s.get("header") else ""  # absent in older snapshot producers
    els, ne = s["elements"], max(1, cfg.max_elements)
    texts = _text_parts(s["text"], max(1, cfg.max_text))
    n_parts = max(-(-len(els) // ne), len(texts), 1)
    head = f"title: {s['title']}\nurl: {s['url']}\n{header}{_notice(s)}"
    if not 1 <= part <= n_parts:
        return head + f"(part {part} does not exist: this page has {n_parts} part{'s' if n_parts > 1 else ''})"
    shown = els[(part - 1) * ne: part * ne]
    lines = [head + (f"(page part {part} of {n_parts})\n" if n_parts > 1 else "") + "elements:", *(shown or [""])]
    if len(shown) < len(els):
        first = (part - 1) * ne + 1
        more = f"; call browser_snapshot with part={part + 1} for the next ones" if part * ne < len(els) else ""
        lines.append(f"(elements {first}-{first + len(shown) - 1} of {len(els)} listed{more})" if shown
                     else f"(all {len(els)} elements were listed in earlier parts)")
    text = texts[part - 1] if part <= len(texts) else ""
    lines.append("text:\n" + text if text or part == 1 else "text:\n(all page text was shown in earlier parts)")
    if len(texts) > 1 and part < len(texts):
        rest = sum(len(t) for t in texts[part:])
        lines.append(f"(page text part {part} of {len(texts)}: {rest} more chars not shown; "
                     f"call browser_snapshot with part={part + 1} to read on)")
    return "\n".join(lines)


def _notice(s: dict) -> str:
    """The page's status/error message line (a flash banner outside <main>), if any."""
    return f"notice: {s['notice']}\n" if s.get("notice") else ""


def _text_diff(old: str, new: str, context: int = 4, limit: int = 800) -> str | None:
    """Changed word runs of the page text with a few words of context; None if the text mostly changed."""
    if old == new:
        return ""
    a, b = old.split(), new.split()  # page text is one line per row: compare words
    sm = difflib.SequenceMatcher(None, a, b, autojunk=False)
    if sm.ratio() < 0.6:
        return None
    out = []
    for tag, i1, i2, j1, j2 in sm.get_opcodes():
        if tag != "equal":
            before, after = " ".join(a[max(0, i1 - context):i1]), " ".join(b[j2:j2 + context])
            was = f' (was "{" ".join(a[i1:i2])}")' if i2 > i1 else ""
            out.append(f'… {before} [{" ".join(b[j1:j2])}]{was} {after} …')
    s = "\n".join(out)
    return s if len(s) <= limit else s[:limit].rsplit(" ", 1)[0] + " …"


def render_diff(prev: dict | None, cur: dict) -> str | None:
    """What changed since the previous snapshot of the same page (refs stay valid); None when a full snapshot is
    clearer: another page, or most of the page changed."""
    if prev is None or prev["url"] != cur["url"] or prev["title"] != cur["title"]:
        return None
    old, new = set(prev["elements"]), set(cur["elements"])
    changed = [e for e in cur["elements"] if e not in old]
    refs = {e.split("]", 1)[0] for e in changed}
    removed = [e.split("]", 1)[0] + "]" for e in prev["elements"] if e not in new and e.split("]", 1)[0] not in refs]
    if len(changed) + len(removed) > max(8, len(cur["elements"]) // 2):
        return None
    text = _text_diff(prev["text"], cur["text"])
    if text is None:
        return None
    lines = [f"title: {cur['title']}", f"url: {cur['url']}",
             "same page as before: only changes are shown, all other elements and refs are unchanged"]
    if cur.get("notice"):
        lines.append(_notice(cur).rstrip("\n"))
    if changed:
        lines += ["changed elements:", *changed]
    if removed:
        lines.append("removed elements: " + " ".join(removed))
    lines.append("text changes:\n" + text if text else "text: unchanged")
    if not changed and not removed and not text and not cur.get("notice"):
        lines.append("(nothing visible changed)")
    return "\n".join(lines)


class BrowserSession:
    """One browser context + page (one per episode)."""

    def __init__(self, context: BrowserContext, page: Page):
        self.context, self.page = context, page
        self._last: dict | None = None  # previous raw snapshot, for diff_snapshots
        self.cdp_port: int | None = None  # the pool's Chromium debugging port (recall_backend browser_recall)
        self._inflight: set = set()
        context.on("request", lambda r: self._inflight.add(r))
        context.on("requestfinished", lambda r: self._inflight.discard(r))
        context.on("requestfailed", lambda r: self._inflight.discard(r))

    async def _settle(self, timeout: float = 5.0):
        """Wait for the page to load and for in-flight requests (e.g. fetches fired by a click) to finish."""
        try:
            await self.page.wait_for_load_state("load", timeout=timeout * 1000)
        except Exception:
            pass
        await asyncio.sleep(0.05)
        t_end = asyncio.get_running_loop().time() + timeout
        while self._inflight and asyncio.get_running_loop().time() < t_end:
            await asyncio.sleep(0.05)

    async def snapshot(self, after_action: bool = False, part: int = 1) -> str:
        """The page as text (part N of a long page). after_action (a click/type/select, with diff_snapshots on):
        only what changed, when the page is the same one as in the previous snapshot."""
        await self._settle()
        for _ in range(3):  # retry if a navigation destroys the execution context mid-evaluate
            try:
                cur = await self.page.evaluate(_SNAPSHOT_JS, [MAX_HEADER, MAX_OPTIONS])
                diff = render_diff(self._last, cur) if after_action and config.CFG.diff_snapshots else None
                self._last = cur
                return diff or render_snapshot(cur, part)
            except Exception:
                await self.page.wait_for_timeout(300)
        return f"title: ?\nurl: {self.page.url}\n(snapshot failed)"

    def _loc(self, ref: str):
        return self.page.locator(f'[data-ref="{ref}"]').first

    async def open(self, url: str) -> str:
        await self.page.goto(urljoin(self.page.url, url) if self.page.url.startswith("http") else url)
        return await self.snapshot()

    async def click(self, ref: str) -> str:
        await self._loc(ref).click(timeout=5000)
        return await self.snapshot(after_action=True)

    async def type(self, ref: str, text: str, submit: bool = False) -> str:
        loc = self._loc(ref)
        await loc.fill(text, timeout=5000)
        if submit:
            await loc.press("Enter")
        return await self.snapshot(after_action=True)

    async def select(self, ref: str, value: str) -> str:
        loc = self._loc(ref)
        try:
            await loc.select_option(value=value, timeout=3000)
        except Exception:
            await loc.select_option(label=value, timeout=3000)
        return await self.snapshot(after_action=True)

    async def target_id(self) -> str:
        """The page's CDP target id (a browser-recall MCP session is bound to it)."""
        return (await self.target_info())["targetId"]

    async def target_info(self) -> dict:
        """The page's CDP targetInfo (targetId, browserContextId, url, ...)."""
        cdp = await self.context.new_cdp_session(self.page)
        try:
            return (await cdp.send("Target.getTargetInfo"))["targetInfo"]
        finally:
            await cdp.detach()

    async def close(self):
        await self.context.close()


class BrowserPool:
    """Owns the Playwright driver and one Chromium; hands out isolated sessions. With recall_backend "browser_recall"
    (harness config) the Chromium gets a remote-debugging port and the pool runs one browser-recall daemon recording
    it, started on first use (recall_session); its DB lives in a temp dir for the pool's lifetime."""

    def __init__(self, headless: bool = True, recall_backend: str | None = None):
        self.headless = headless
        self.recall_backend = recall_backend or config.CFG.recall_backend
        self._pw = None
        self.browser: Browser | None = None
        self.cdp_port: int | None = None
        self.daemon: Daemon | None = None
        self._daemon_lock = asyncio.Lock()

    async def start(self):
        self._pw = await async_playwright().start()
        args = []
        if self.recall_backend in ("cdp", "browser_recall"):
            self.cdp_port = free_port()
            args.append(f"--remote-debugging-port={self.cdp_port}")
        self.browser = await self._pw.chromium.launch(headless=self.headless, args=args)
        return self

    async def cdp_recall_session(
        self,
        session: BrowserSession,
        *,
        seed_store=None,
        paused: bool = False,
    ):
        """Start an isolated pure-CDP Store + CDPRecorder + RecallService scoped to `session`'s browserContextId.
        Returns (store, cdp_recorder, recall_service, tmp_db_dir). Caller must stop recorder, close store, and rmtree tmp_db_dir."""
        from .cdp_recorder import CDPRecorder
        from .recall_mcp import RecallService
        from .recall_store import Store

        if self.cdp_port is None:
            raise RuntimeError(f"recall_backend is {self.recall_backend!r}: this pool's browser has no CDP port")
        db_dir = Path(tempfile.mkdtemp(prefix="recall_db_"))
        try:
            os.chmod(db_dir, 0o755)
            db_path = db_dir / "capture.db"
            if seed_store is not None:
                store = seed_store.copy_for_eval(db_path, relabel_user=True, drop_episodes=True)
            else:
                store = Store(db_path, journal_mode="DELETE", file_mode=0o644)
            ctx_id = (await session.target_info())["browserContextId"]
            rec = CDPRecorder(
                store,
                cdp_endpoint=f"http://127.0.0.1:{self.cdp_port}",
                browser_context_id=ctx_id,
            )
            rec.paused = paused
            if not await rec.wait_connected(timeout=10.0):
                await rec.stop()
                store.close()
                raise RuntimeError(f"CDPRecorder failed to connect to Chromium on port {self.cdp_port}")
            svc = RecallService(
                store,
                rec.http_request,
                cache_dir=db_dir / ".recall_cache",
                display_cache_prefix=".recall_cache",
                get_base_url=rec.active_tab_url,
                before_query=rec.flush,
            )
            return store, rec, svc, db_dir
        except BaseException:
            shutil.rmtree(db_dir, ignore_errors=True)
            raise

    async def recall_daemon(self) -> Daemon:
        """The pool's browser-recall daemon (started on the first call)."""
        if self.cdp_port is None:
            raise RuntimeError(f"recall_backend is {self.recall_backend!r}: this pool's browser is not recorded")
        async with self._daemon_lock:
            if self.daemon is None:
                self.daemon = await asyncio.to_thread(Daemon(self.cdp_port).start)
        return self.daemon

    async def recall_session(self, session: BrowserSession | None = None, *, sites: dict[str, str] | None = None,
                             stores: list[str] | None = None, write_store: str | None = None,
                             live: bool | None = None) -> RecallMCP:
        """A new MCP session (one per episode), bound to `session`'s page, the sites and the card stores it reads
        and writes. Close it with `await m.close()` when the episode ends."""
        m = await (await self.recall_daemon()).session()
        await m.bind(target_id=await session.target_id() if session else None, sites=sites, stores=stores,
                     write_store=write_store, max_resp_get=config.CFG.max_resp_get, live=live)
        return m

    async def new_session(self, cookies: list[dict] | None = None) -> BrowserSession:
        ctx = await self.browser.new_context(viewport={"width": 1280, "height": 900})
        if cookies:
            await ctx.add_cookies(cookies)
        s = BrowserSession(ctx, await ctx.new_page())
        s.cdp_port = self.cdp_port
        return s

    async def stop(self):
        if self.daemon:
            await asyncio.to_thread(self.daemon.stop)
            self.daemon = None
        if self.browser:
            await self.browser.close()
        if self._pw:
            await self._pw.stop()
