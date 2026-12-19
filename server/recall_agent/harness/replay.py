"""Replay an endpoint card inside the live page (live cookies) with a freshly read CSRF token.

What a replay returns is what a sighted user of the page would see: an HTML response is rendered in a script-less
scratch iframe and read with the snapshot's own text rules (visible text only, no hidden elements, scripts or
templates, password values masked). A JSON response is returned as is, except internal ids the page never shows
(`id`, `*_id` keys such as the request id of a new invitation): those are dropped unless a recorded card on the same
site takes a param of that name (a follow-up request could use it)."""
from __future__ import annotations

import html as htmllib
import json
import re
from urllib.parse import quote, urlencode, urlsplit

from playwright.async_api import Page

from . import config
from .recall_client import page_js

MAX_RESP = 800  # response excerpt of a write (status + short confirmation is enough)
MAX_BODY = 1_000_000  # chars of a response read back from the page
# a GET's excerpt length is config.CFG.max_resp_get (a list page must be readable without re-opening it)

# In-page JS (CSRF token read, live form values, fetch, response render), shared byte-for-byte with browser-recall's
# replay: loaded from its one source file (recall_client.page_js). _RENDER_JS renders a response in a scratch iframe
# of the live page (sandboxed: no scripts, forms or navigation; the CSP added by _csp() blocks images and other loads)
# and reads it as the snapshot does: {notices: [{text, err}], text}.
_JS = page_js()
_TOKEN_JS, _FORM_JS, _FETCH_JS, _RENDER_JS, _CSP = (_JS[k] for k in ("TOKEN_JS", "FORM_JS", "FETCH_JS", "RENDER_JS", "CSP"))


def _csp(html: str) -> str:
    m = re.search(r"<head\b[^>]*>", html, re.I)
    return html[: m.end()] + _CSP + html[m.end():] if m else _CSP + html


async def _render(page: Page, html: str, links: bool) -> dict | None:
    """The response as the page would show it, or None if the scratch frame failed."""
    try:
        return await page.evaluate(_RENDER_JS, [_csp(html), links])
    except Exception:
        return None


_NOTICE_RE = re.compile(r"<(div|p|span|section|output|aside)\b([^>]*)>(.*?)</\1>", re.S | re.I)
_ERR_CLASS = re.compile(r"""class=["'][^"']*(?<![\w-])(err|error|danger)(?![\w-])""", re.I)


_HIDDEN_ATTR = re.compile(r"""(^|\s)(hidden|aria-hidden=["']true["'])(?=[\s=>/]|$)|style=["'][^"']*(display\s*:\s*none|visibility\s*:\s*hidden)"""
                          r"""|class=["'][^"']*(?<![\w-])hidden(?![\w-])""", re.I)


def notices(body: str) -> list[tuple[str, bool]]:
    """The status/error messages (flash banners) an HTML page shows outside <main>, as [(text, is_error)]: a source-only
    reading for when the page cannot be rendered (elements marked hidden in their own tag are skipped)."""
    m = re.search(r"<main\b", body, re.I)
    head = body[: m.start()] + body[body.lower().rfind("</main>"):] if m else ""
    out = []
    for t in _NOTICE_RE.finditer(head):
        attrs = t.group(2)
        if (not re.search(r"""role=["'](status|alert)["']|id=["']flash["']|class=["'][^"']*\bflash\b""", attrs, re.I)
                or _HIDDEN_ATTR.search(attrs)):
            continue
        text = re.sub(r"\s+", " ", htmllib.unescape(re.sub(r"<[^>]+>", " ", t.group(3)))).strip()
        if text:
            out.append((text[:300], bool(re.search(r"""role=["']alert["']""", attrs, re.I) or _ERR_CLASS.search(attrs))))
    return out


def notice(body: str) -> tuple[str, bool]:
    """The first visible status/error message an HTML page shows outside <main>: (text, is_error); ("", False) if none."""
    n = notices(body)
    return n[0] if n else ("", False)


_ACK_TOKEN = re.compile(r"\{([^{}]*)\}|“[^”]*”|\"[^\"]*\"|[^\s{“\"]+|\S")
_NAME_RUN = r"\S+(?:\s+\S+)*?"
_SLOT = re.compile(r"\{[^{}]*\}")


def ack_pattern(recorded: str, values: dict | None = None) -> str:
    """A recorded success message as a pattern for the whole shown message. Fixed, in order and with their
    punctuation: its plain words (the first one even when capitalised). Variable: a {param} slot is the value this
    replay sent (any text if it sent none); a quoted title is any quoted text; a run of names, numbers or other tokens
    (capitalised words after the first, "#7", "f/gardening") is any run of words; the text after a label ("Verified:
    Add a recovery phone number") is any text when it holds no slot. Error messages never get here (a replay that
    shows one fails). So "Product saved" does not accept "Product was not saved", "You are now connected with Ann Lee"
    accepts "… with Bo Chen", and "Verified: Add a recovery phone number" accepts "Verified: Confirm a new email"."""
    parts, first = [], True
    for m in _ACK_TOKEN.finditer(recorded):
        t, slot = m.group(0), m.group(1)
        if slot is not None:
            v = (values or {}).get(slot)
            v = v if isinstance(v, str) else None if v is None or isinstance(v, (dict, list)) else json.dumps(v)
            parts.append(r"\s*".join(map(re.escape, v.split())) if v and v.strip() else ".+?")
        elif t[0] in "“\"" and len(t) > 1:
            parts.append(re.escape(t[0]) + "[^" + re.escape(t[-1]) + "]*" + re.escape(t[-1]))
        else:
            w = t.strip(".,:;!?()[]#")
            fixed = not w or (re.fullmatch(r"[A-Za-z][A-Za-z'-]*", w) and (first or not w[0].isupper()))
            if fixed:
                parts.append(re.escape(t))
            elif not parts or parts[-1] != _NAME_RUN:
                parts.append(_NAME_RUN)
            rest = recorded[m.end():]
            if t.endswith(":") and rest[:1].isspace() and rest.strip() and not _SLOT.search(rest):
                parts.append(".+")  # "Verified: <what was verified>": the text after a label is the request's object
                break
        first = False
    return r"\s*".join(parts)


def signal_ok(recorded: str, shown: list[str], values: dict | None = None) -> bool:
    """Whether one of a page's visible messages is the success message recorded for this action (ack_pattern, case
    ignored); "ok" (cards recorded before the message text was kept) accepts any message."""
    if recorded == "ok":
        return bool(shown)
    pat = re.compile(ack_pattern(recorded, values), re.I)
    return any(pat.fullmatch(" ".join(t.split())) for t in shown)


_SKIP_INPUT = re.compile(r"""type=["']?(hidden|submit|button|image|reset|file|checkbox|radio)\b""", re.I)


def _field(m: re.Match) -> str:
    """An <input> as its value in brackets, as a reader of the page sees it."""
    if _SKIP_INPUT.search(m.group(1)):
        return " "
    if re.search(r"""type=["']?password\b""", m.group(1), re.I):
        return " [••••] " if re.search(r"""\bvalue=["']?[^"'\s>]""", m.group(1)) else " "
    v = re.search(r"""\bvalue=(?:"([^"]*)"|'([^']*)'|([^\s>]+))""", m.group(1))
    v = next((g for g in v.groups() if g is not None), "") if v else ""
    return f" [{v}] " if v.strip() else " "


def _select(m: re.Match) -> str:
    """A <select> as its selected (else first) option in brackets, not the whole option list."""
    opts = re.findall(r"<option\b([^>]*)>(.*?)(?=<option\b|</select>|$)", m.group(1), re.S | re.I)
    pick = next((o for o in opts if re.search(r"\bselected\b", o[0], re.I)), opts[0] if opts else None)
    return f" [{re.sub(r'<[^>]+>', '', pick[1]).strip()}] " if pick and pick[1].strip() else " "


def _drop_hidden(body: str) -> str:
    """HTML without the elements whose own tag marks them hidden (hidden, aria-hidden, display:none, class hidden)."""
    out, pos = [], 0
    for m in re.finditer(r"<(\w+)\b([^>]*)>", body):
        if m.start() < pos or not _HIDDEN_ATTR.search(m.group(2)):
            continue
        end = body.lower().find(f"</{m.group(1).lower()}>", m.end())
        out.append(body[pos:m.start()])
        pos = len(body) if end < 0 else end + len(m.group(1)) + 3
    return "".join(out) + body[pos:]


def _text(body: str, ctype: str, links: bool = False) -> str:
    """Response text read from the source, for when the scratch frame cannot render it: HTML is reduced to its <main>
    text, one line per row/block (table cells joined by " | ") with form field values shown as [value] (with `links`,
    each link keeps its target as `text [/path]` so ids on list pages stay usable). Scripts, templates and elements
    marked hidden in their own tag are dropped; password values are masked."""
    if "html" in ctype:
        m = re.search(r"<main.*?</main>", body, re.S | re.I)
        body = m.group(0) if m else body
        body = re.sub(r"<(script|style|template|noscript)\b.*?</\1>", " ", body, flags=re.S | re.I)
        body = _drop_hidden(body)
        if links:
            body = re.sub(r"<a\b[^>]*?href=\"([^\"]*)\"[^>]*>(.*?)</a>",
                          lambda m: f"{m.group(2)} [{m.group(1)}]" if m.group(1).startswith("/") else m.group(2),
                          body, flags=re.S | re.I)
        body = re.sub(r"\s+", " ", body)  # source line breaks mean nothing; rows and blocks get their own below
        body = re.sub(r"<select\b[^>]*>(.*?)</select>", _select, body, flags=re.S | re.I)
        body = re.sub(r"<input\b([^>]*)>", _field, body, flags=re.I)
        body = re.sub(r"</t[dh]>", " | ", body, flags=re.I)
        body = re.sub(r"<br\s*/?>|</(li|tr|p|h[1-6]|div|dt|dd|ul|ol|table|form|section|article|pre|blockquote|label)>",
                      "\n", body, flags=re.I)
        body = htmllib.unescape(re.sub(r"<[^>]+>", " ", body)).replace("\u00a0", " ")
        body = re.sub(r"[ \t\r\f\v]+", " ", body)
        body = re.sub(r"(\s*\|)*\s*\n\s*", "\n", body).strip()  # no empty lines or trailing cell separators
    else:
        body = re.sub(r"\s+", " ", body).strip()
    return body


_ID_KEY = re.compile(r"(^|[_\-.])ids?$|[a-z]Ids?$")


def _json_text(body: str, keep: set[str]) -> str:
    """A JSON response without the internal ids the page never shows (see the module doc); other text as is."""
    flat = re.sub(r"\s+", " ", body).strip()
    try:
        j = json.loads(body)
    except Exception:
        return flat
    if not isinstance(j, dict):
        return flat
    drop = [k for k in j if _ID_KEY.search(k) and k not in keep]
    return json.dumps({k: v for k, v in j.items() if k not in drop}, ensure_ascii=False) if drop else flat


def _clip(text: str, limit: int, is_get: bool, lost: int = 0) -> str:
    """text cut to limit chars (at a line end when one is near), with an explicit line on what was cut."""
    if len(text) <= limit and not lost:
        return text
    cut = text[:limit]
    if len(text) > limit and "\n" in cut[limit // 2:]:
        cut = cut[: cut.rfind("\n")]
    more = len(text) - len(cut)
    how = ("add page=N or filter params to this GET replay, or browser_open the page and read it with "
           "browser_snapshot part=N" if is_get else "browser_open the page to read the rest")
    return cut + f"\n… [response cut: {more} more chars of text{' (and more of the raw response)' if lost else ''} not shown; {how}]"


def _coerce(v, typ: str, body_type: str):
    if body_type != "json" or not isinstance(v, str):
        return v
    try:
        return {"int": int, "float": float, "bool": lambda s: s.lower() in ("1", "true", "yes"),
                "object": json.loads, "array": json.loads}.get(typ, str)(v)
    except Exception:
        return v


def _pattern_re(p: str) -> str:
    return "^" + re.sub(r"\\\{[^}]+\\\}", "[^/]+", re.escape(p)) + "$"


async def _token(page: Page, card: dict) -> str | None:
    c = card["csrf"]
    try:
        return await page.evaluate(_TOKEN_JS, [c["from"], c["field"]])
    except Exception:
        return None


async def replay(page: Page, card: dict, params: dict, origin: str | None = None,
                 keep_ids: set[str] | None = None) -> dict:
    """Returns {status, ok, response, url, csrf_refreshed, error}; ok is None (unverified) when the status check passed
    but the response could not be rendered, so whether its messages are visible is unknown. `origin` rebases the card
    onto the live site (a card recorded on another instance of the same site keeps working). `keep_ids`: id-like JSON
    response keys to keep because a recorded card takes a param of that name (all others are dropped, see the module
    doc)."""
    origin = (origin or card["origin"]).rstrip("/")
    try:
        return await _replay(page, card, params, origin, keep_ids)
    except Exception as e:
        return {"status": None, "ok": False, "error": f"{type(e).__name__}: {str(e).splitlines()[0][:200]}"}


async def _replay(page: Page, card: dict, params: dict, origin: str, keep_ids: set[str] | None) -> dict:
    is_get = card["method"] in ("GET", "HEAD")
    by_name = {p["name"]: p for p in card["params"]}
    by_slot = {p["slot"]: p for p in card["params"] if p.get("slot")}
    vals, extra = {}, []
    for k, v in (params or {}).items():
        p = by_name.get(k) or by_slot.get(k)
        if p is None:
            if is_get:  # a GET card takes extra query params (page=2, filters) as they are
                extra.append((k, "" if v is None else str(v)))
                continue
            return {"status": None, "ok": False, "error": f"unknown param {k!r}; card params: {sorted(by_name)}"}
        vals[p["name"]] = v
    missing = [p["name"] for p in card["params"] if (p.get("required") or p["source"] == "path") and p["name"] not in vals]
    if missing:
        return {"status": None, "ok": False, "error": f"missing required params: {missing} (no request sent)"}
    for p in card["params"]:  # a field recorded as a <select> only takes one of its options
        opts = p.get("options")
        if opts and p["name"] in vals:
            v = str(vals[p["name"]])
            hit = v if v in opts else next((o for o in opts if o.lower() == v.strip().lower()), None)
            if hit is None:
                return {"status": None, "ok": False,
                        "error": f"{p['name']}={v!r} is not an allowed value; use one of {opts} (no request sent)"}
            vals[p["name"]] = hit
    # Omitted optional params are NOT filled with the recorded example (that wrote one record's values onto another).
    # Protocol fields and entity-free form defaults carry a `default`; a form POST may take the live form's values.
    for p in card["params"]:
        if p["name"] not in vals and "default" in p:
            vals[p["name"]] = p["default"]

    path = card["url_pattern"]
    for p in card["params"]:
        if p["source"] == "path":
            path = path.replace("{%s}" % p["name"], quote(str(vals[p["name"]]), safe=""))
    query = [(p["name"], str(vals[p["name"]])) for p in card["params"] if p["source"] == "query" and p["name"] in vals]
    query += extra
    url = origin + path + ("?" + urlencode(query) if query else "")
    body_fields = {p["name"]: _coerce(vals[p["name"]], p["type"], card["body_type"])
                   for p in card["params"] if p["source"] in ("form", "json") and p["name"] in vals}
    headers, refreshed = {}, False

    if card.get("csrf"):
        if not page.url.startswith(origin):
            await page.goto(origin + (card.get("page") or "/"))
        tok = await _token(page, card)
        if not tok:
            for path_try in (card.get("page"), "/"):
                if path_try:
                    try:
                        await page.goto(origin + path_try)
                    except Exception:
                        continue
                    if tok := await _token(page, card):
                        break
        if tok:
            refreshed = True
            if card["csrf"]["in"] == "header":
                headers[card["csrf"]["field"]] = tok
            else:
                body_fields[card["csrf"]["field"]] = tok
    elif not page.url.startswith(origin):
        await page.goto(origin + "/")

    rest = [p["name"] for p in card["params"] if p["source"] == "form" and p["name"] not in body_fields]
    if rest and card["body_type"] == "form" and not is_get:  # the open page is this form: send its current values
        try:
            live = await page.evaluate(_FORM_JS, [path, rest])
            body_fields.update({k: v for k, v in (live or {}).items() if k in rest})
        except Exception:
            pass

    body = None
    if card["body_type"] == "json":
        headers["content-type"] = "application/json"
        body = json.dumps(body_fields)
    elif card["body_type"] == "form" or not is_get:
        headers["content-type"] = "application/x-www-form-urlencoded"
        body = urlencode([(k, str(v)) for k, v in body_fields.items()])
    r = await page.evaluate(_FETCH_JS, {"url": url, "method": card["method"], "headers": headers, "body": body,
                                        "max": MAX_BODY})

    want, ok = card["success"], False
    if 300 <= want.get("status", 200) < 400:
        ok = r["status"] < 400 and r["redirected"]
        if ok and want.get("redirect"):
            ok = bool(re.match(_pattern_re(want["redirect"]), urlsplit(r["url"]).path))
    elif r["status"] < 300:
        ok = True
        if want.get("json"):
            try:
                rj = json.loads(r["text"])
                ok = all(rj.get(k) == v for k, v in want["json"].items())
            except Exception:
                ok = False
    rendered = True
    if "html" in r["ctype"]:  # what the page shows: visible messages and text only
        view = await _render(page, r["text"], is_get)
        if view is not None:
            notes, text = [(n["text"], bool(n["err"])) for n in view["notices"]], view["text"]
        else:
            rendered = False
            notes, text = notices(r["text"]), _text(r["text"], r["ctype"], links=is_get)
    else:
        notes, text = [], _json_text(r["text"], keep_ids or set()) if "json" in r["ctype"] else _text(r["text"], r["ctype"])
    status_ok = ok
    if any(e for _, e in notes):  # the page says the request was rejected (e.g. a form that redirects back with an error)
        ok = False
    elif ok and want.get("notice") and not signal_ok(want["notice"], [t for t, _ in notes], vals):
        ok = False  # recorded with a success message; the page does not show it now: nothing was saved
    if status_ok and not rendered and (notes or want.get("notice")):
        ok = None  # unverified: the source alone cannot tell which messages are visible (CSS may hide a banner)
    limit = config.CFG.max_resp_get if is_get else MAX_RESP
    head = ("notice: " + " / ".join("error: " + t if e and not t.lower().startswith("error") else t for t, e in notes)
            + "\n") if notes else ""
    return {"status": r["status"], "ok": ok, "url": r["url"], "csrf_refreshed": refreshed,
            "response": head + _clip(text, limit, is_get, max(0, r.get("len", 0) - len(r["text"]))), "error": None}
