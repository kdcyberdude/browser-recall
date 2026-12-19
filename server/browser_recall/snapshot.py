"""Compact, ref-based page snapshot shared by the Recall Server's recorder and Halo's eval harness.

`_SNAPSHOT_JS` runs in the page (it embeds PAGE_JS from replay-page-js.json); `render_snapshot` turns its result
into the text an agent reads, one part at a time.
"""
from __future__ import annotations

from .page_js import page_js


def default_limits() -> tuple[int, int]:
    """(max_elements, max_text) per snapshot part: the defaults of Halo's HarnessConfig."""
    return 150, 4000


# Called on every render; Halo's harness points this at its HarnessConfig (RECALL_HARNESS) so eval and training
# keep their configured limits.
limits = default_limits

MAX_HEADER = 200  # chars of page header/nav text (e.g. "Signed in as <user>")
MAX_OPTIONS = 60  # options listed per <select>; the selected one is always shown, the rest are counted

# Shared by the page snapshot and the replay renderer (here and in browser-recall's daemon): what a sighted reader of
# the page sees. `vis` uses the element's own window, so it also works inside the replay's scratch iframe. Password
# values are never shown. One source: browser_recall/replay-page-js.json (browser_recall.page_js).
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
    max_elements, max_text = limits()
    header = f"header: {s['header']}\n" if s.get("header") else ""  # absent in older snapshot producers
    els, ne = s["elements"], max(1, max_elements)
    texts = _text_parts(s["text"], max(1, max_text))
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
