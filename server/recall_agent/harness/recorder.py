"""Network recorder -> endpoint cards, plus the SQLite recall store with lexical (BM25) lookup."""
from __future__ import annotations

import asyncio
import hashlib
import json
import math
import re
import sqlite3
import time
from collections import Counter, defaultdict
from functools import lru_cache
from itertools import zip_longest
from html.parser import HTMLParser
from urllib.parse import parse_qsl, unquote, urlsplit

from playwright.async_api import BrowserContext, Request

from .replay import _pattern_re, notice

CSRF_RE = re.compile(r"csrf|xsrf|authenticity|form_key|^_token$", re.I)
ID_RE = re.compile(r"^(\d+|(?=.*\d)[0-9a-f]{8,}|[0-9a-f-]{36})$", re.I)
MAX_CARD_CHARS = 1200  # ~300 tokens


def _type(v) -> str:
    if isinstance(v, bool):
        return "bool"
    if isinstance(v, int) or (isinstance(v, str) and re.fullmatch(r"-?\d+", v)):
        return "int"
    if isinstance(v, float) or (isinstance(v, str) and re.fullmatch(r"-?\d+\.\d+", v)):
        return "float"
    return {dict: "object", list: "array"}.get(type(v), "str")


def _parse_multipart(body: str) -> dict:
    return dict(re.findall(r'name="([^"]+)"\r?\n\r?\n(.*?)\r?\n--', body, re.S))


def _singular(seg: str) -> str:
    seg = re.sub(r"[^a-z0-9]+", "_", seg.lower()).strip("_") or "item"
    return seg[:-1] if seg.endswith("s") and len(seg) > 3 else seg


def _templ(path: str, by_val: dict, by_pos: dict | None = None) -> str:
    """Template a related path (redirect, referring page): a segment equal to the request's path param at the same
    position gets that param's name, then any value match, then bare ids become {id}."""
    by_pos = by_pos or {}
    return "/".join("{%s}" % by_pos[i][1] if i in by_pos and by_pos[i][0] == s else "{%s}" % by_val[s] if s in by_val
                    else "{id}" if ID_RE.match(s) else s for i, s in enumerate(path.split("/")))


ID_NAME_RE = re.compile(r"(^|[_\-.])ids?$", re.I)
CAMEL_ID_RE = re.compile(r"[a-z]Ids?$")
GRAPHQL_KEYS = {"operationName", "query", "extensions"}  # protocol fields: sent as recorded unless overridden


def _is_id_name(k: str) -> bool:
    return bool(ID_NAME_RE.search(k) or CAMEL_ID_RE.search(k))


def _sval(v) -> str:
    return v if isinstance(v, str) else json.dumps(v, sort_keys=True)


class _Controls(HTMLParser):
    """One HTML page: its forms (action, method, default value per field, option values per <select>), every
    prefilled control value, and the link paths outside <header>/<nav> (entity links, used to tell slugs from fixed
    path words)."""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.forms: list[dict] = []
        self.values: set[str] = set()
        self.hrefs: set[tuple] = set()
        self._form = self._select = self._opt = self._ta = None
        self._chrome = 0

    def _set(self, name, v):
        if v:
            self.values.add(v)
        if self._form is not None and name:
            self._form["fields"].setdefault(name, v)

    def _close_opt(self):
        o, s = self._opt, self._select
        v = o["value"] if o["value"] is not None else o["text"].strip()
        if s["first"] is None:
            s["first"] = v
        s["opts"].append(v)
        if o["selected"] and s["sel"] is None:
            s["sel"] = v
        self._opt = None

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if tag in ("header", "nav"):
            self._chrome += 1
        elif tag == "a" and a.get("href") and not self._chrome:
            p = urlsplit(a["href"]).path
            if p.startswith("/"):
                self.hrefs.add(tuple(unquote(s) for s in p.split("/")))
        elif tag == "form":
            self._form = {"action": a.get("action"), "method": (a.get("method") or "get").lower(), "fields": {}, "options": {}}
            self.forms.append(self._form)
        elif tag == "input":
            t = (a.get("type") or "text").lower()
            if t in ("submit", "button", "image", "file", "reset") or (t in ("checkbox", "radio") and "checked" not in a):
                return
            self._set(a.get("name"), a.get("value") or ("on" if t in ("checkbox", "radio") else ""))
        elif tag == "select":
            self._select = {"name": a.get("name"), "first": None, "sel": None, "opts": []}
        elif tag == "option" and self._select is not None:
            if self._opt is not None:
                self._close_opt()
            self._opt = {"value": a.get("value"), "text": "", "selected": "selected" in a}
        elif tag == "textarea":
            self._ta = {"name": a.get("name"), "text": ""}

    def handle_data(self, d):
        if self._opt is not None:
            self._opt["text"] += d
        if self._ta is not None:
            self._ta["text"] += d

    def handle_endtag(self, tag):
        if tag in ("header", "nav"):
            self._chrome = max(0, self._chrome - 1)
        elif tag == "option" and self._opt is not None:
            self._close_opt()
        elif tag == "select" and self._select is not None:
            if self._opt is not None:
                self._close_opt()
            s, self._select = self._select, None
            self._set(s["name"], s["sel"] if s["sel"] is not None else (s["first"] or ""))
            if self._form is not None and s["name"]:
                self._form["options"].setdefault(s["name"], [o for o in s["opts"] if o != ""])
        elif tag == "textarea" and self._ta is not None:
            t, self._ta = self._ta, None
            self._set(t["name"], t["text"])
        elif tag == "form":
            self._form = None


@lru_cache(maxsize=128)
def _scan(html: str) -> _Controls:
    c = _Controls()
    try:
        c.feed(html)
        c.close()
    except Exception:
        pass
    return c


class Recorder:
    """Attach to a browser context; capture XHR/fetch, form POSTs and query GETs on the site origins."""

    def __init__(self, sites: dict[str, str] | None = None):
        self.origins = {urlsplit(u).netloc: name for name, u in (sites or {}).items()}
        self.entries: list[dict] = []
        self.pages: list[str] = []  # recent HTML documents (to locate CSRF token sources)
        self.page_urls: list[str] = []  # their URLs (same order)
        self.landings: dict[tuple, tuple] = {}  # (method, url) of a redirected form POST -> (ok/error, message shown after it)
        self._pending: set[asyncio.Task] = set()
        self.context: BrowserContext | None = None

    def attach(self, context: BrowserContext) -> "Recorder":
        self.context = context
        context.on("requestfinished", lambda r: self._spawn(r))
        return self

    def _spawn(self, req: Request):
        t = asyncio.ensure_future(self._on_finished(req))
        self._pending.add(t)
        t.add_done_callback(self._pending.discard)

    def site_of(self, url: str) -> str | None:
        netloc = urlsplit(url).netloc
        if self.origins:
            return self.origins.get(netloc)
        return netloc if url.startswith("http") else None

    async def _on_finished(self, req: Request):
        try:
            site, rt, method = self.site_of(req.url), req.resource_type, req.method
            if site is None:
                return
            resp = await req.response()
            if resp is None:
                return
            text = ""
            if resp.status < 300 or resp.status >= 400:
                try:
                    text = await resp.text()
                except Exception:
                    pass
            src = req.redirected_from if method == "GET" else None
            if src is not None and src.method != "GET":  # the page a form POST redirected to: its status message
                msg, err = notice(text)
                if msg:
                    self.landings[(src.method, src.url)] = ("error" if err else "ok", msg)
            if rt == "document" and method == "GET":
                self.pages = (self.pages + [text])[-60:]
                self.page_urls = (self.page_urls + [req.url])[-60:]
            keep = rt in ("xhr", "fetch") or (rt == "document" and (method != "GET" or urlsplit(req.url).query))
            if not keep:
                return
            self.entries.append({
                "site": site, "method": method, "url": req.url, "kind": rt,
                "headers": await req.all_headers(), "body": req.post_data or "",
                "status": resp.status, "location": (await resp.all_headers()).get("location", ""),
                "resp_type": resp.headers.get("content-type", ""), "resp": text[:2000] if rt != "document" else "",
                "referer": req.headers.get("referer", ""), "t": time.time(),
            })
        except Exception:
            pass

    async def flush(self):
        if self._pending:
            await asyncio.gather(*list(self._pending), return_exceptions=True)

    def _csrf_source(self, field: str, value: str, cookies: dict) -> str:
        if value:
            found = []  # (preference, selector); an input named like the field beats a meta tag
            for html in reversed(self.pages):
                for mt in re.finditer(re.escape(value), html):
                    tag = html[html.rfind("<", 0, mt.start()): html.find(">", mt.start()) + 1]
                    m = re.search(r'name="([^"]+)"', tag)
                    if m and tag.startswith(("<meta", "<input")):
                        el = tag[1:tag.find(" ")]
                        found.append((0 if m.group(1) == field else 1 if el == "meta" else 2, f'{el}[name="{m.group(1)}"]'))
            if found:
                return min(found)[1]
            for k, v in cookies.items():
                if v == value:
                    return f"cookie:{k}"
        return f'input[name="{field}"]'

    @staticmethod
    def _parse(e: dict) -> dict:
        u = urlsplit(e["url"])
        ctype = e["headers"].get("content-type", "")
        body, body_type = {}, ""
        if e["body"]:
            if "json" in ctype:
                body_type = "json"
                try:
                    body = json.loads(e["body"])
                except Exception:
                    body = {}
                body = body if isinstance(body, dict) else {}
            elif "multipart" in ctype:
                body_type, body = "form", _parse_multipart(e["body"])
            else:
                body_type, body = "form", dict(parse_qsl(e["body"], keep_blank_values=True))
        op = None  # GraphQL operationName / JSON-RPC method: different operations on one URL are different cards
        if body_type == "json":
            op = next((body[k] for k in ("operationName", "method") if isinstance(body.get(k), str) and body[k]), None)
        return {"e": e, "u": u, "segs": [unquote(s) for s in u.path.split("/")],
                "query": parse_qsl(u.query, keep_blank_values=True), "body": body, "body_type": body_type, "op": op}

    async def build_cards(self, slots: dict | None = None, note: str = "", slot_hints: bool = False) -> list[dict]:
        """Turn the network log into endpoint cards, inferring parameters from the traffic alone (as in real use):
        - path: id-like segments, segments that vary across recorded calls of the same endpoint, and slugs the
          `note` names (as "f/chess", or as a word with sibling links on recorded pages) become params (always required);
        - every query param and every form/JSON body field (minus CSRF) is a param with its type and example;
        - a query/body param is required if it is id-named or its value varied across recorded calls (values that
          were just the page's prefilled current value, e.g. a phone echoed by an edit form, do not count; a
          filter page echoing its own query, e.g. ?milestone=v2.1 selecting v2.1, is not a prefilled value);
        - `default` (internal, not shown): protocol fields (GraphQL operationName/query) and form defaults of
          entity-less create/settings forms are sent as recorded when omitted; other omitted params are not sent.
        `slot_hints=True` additionally uses `slots` (task slot name -> value used in this run) to name and require
        matching fields, as the training harness used to. Off by default: real use has no task slots."""
        await self.flush()
        by_val = {}
        if slot_hints:
            by_val = {str(v): k for k, v in (slots or {}).items() if v is not None and str(v) != ""}
        cookies = {}
        if self.context is not None:
            try:
                cookies = {c["name"]: c["value"] for c in await self.context.cookies()}
            except Exception:
                pass
        scans = [_scan(h) for h in self.pages if h]
        prefilled = set().union(*(_scan(h).values - {v for _, v in parse_qsl(urlsplit(u).query)}
                               for h, u in zip_longest(self.pages, self.page_urls, fillvalue="") if h))
        hrefs = set().union(*(s.hrefs for s in scans)) if scans else set()
        forms = [f for s in scans for f in s.forms]
        parsed = [self._parse(e) for e in self.entries]

        def literal(x, i):  # a path position that is not already a param by the id/slot rules
            s = x["segs"][i]
            return bool(s) and s not in by_val and not ID_RE.match(s)

        def shape(x, i):  # the endpoint with position i wildcarded
            return (x["e"]["method"], tuple("*" if j == i else "{id}" if ID_RE.match(s) else s for j, s in enumerate(x["segs"])),
                    tuple(sorted(k for k, _ in x["query"])), tuple(sorted(x["body"])), x["op"])

        def candidate(x, i):  # a word followed by an id names a collection (/contacts/{id}), never a slug
            segs = x["segs"]
            return literal(x, i) and not (i + 1 < len(segs) and ID_RE.match(segs[i + 1]))

        def verb_like(x, i):  # a trailing plain word is usually an action (/invitations/{id}/accept)
            return i == len(x["segs"]) - 1 and bool(re.fullmatch(r"[a-z]+", x["segs"][i]))

        seen = defaultdict(set)
        for x in parsed:
            for i in range(len(x["segs"])):
                if candidate(x, i):
                    seen[shape(x, i)].add(x["segs"][i])

        def slug(x, i):
            """An id-less path segment that is a value: it varies across recorded calls of the same endpoint, or the
            note names it (as `prev/seg`, e.g. "f/chess", or as a word with sibling links on recorded pages)."""
            s, segs = x["segs"][i], x["segs"]
            if not candidate(x, i):
                return False
            if len(seen[shape(x, i)]) >= (3 if verb_like(x, i) else 2):
                return True
            if len(s) < 3 or not note:
                return False
            if i > 1 and segs[i - 1] and re.search(rf"(?<![\w-]){re.escape(segs[i - 1] + '/' + s)}(?![\w-])", note, re.I):
                return True
            if verb_like(x, i) or not re.search(rf"(?<![\w-]){re.escape(s)}(?![\w-])", note, re.I):
                return False
            pre = tuple(segs[:i])
            return any(len(h) > i and h[:i] == pre and h[i] and h[i] != s for h in hrefs)

        cards: dict[str, dict] = {}
        values: dict[str, dict[str, set]] = defaultdict(lambda: defaultdict(set))
        for x in parsed:
            e, u = x["e"], x["u"]
            params, segs, prev, used, by_pos = [], [], "item", set(), {}
            for i, seg in enumerate(x["segs"]):
                if seg and seg in by_val:
                    name = by_val[seg]
                elif seg and ID_RE.match(seg):
                    name = f"{_singular(prev)}_id"
                elif seg and slug(x, i):
                    name = f"{_singular(prev)}_slug"
                else:
                    segs.append(seg)
                    prev = seg or prev
                    continue
                base, n = name, 2
                while name in used:
                    name, n = f"{base}_{n}", n + 1
                used.add(name)
                params.append({"name": name, "source": "path", "type": _type(seg), "example": seg, "required": True})
                segs.append("{%s}" % name)
                by_pos[i] = (seg, name)
            pattern = "/".join(segs) or "/"
            csrf = None
            for k, v in x["query"]:
                params.append({"name": k, "source": "query", "type": _type(v), "example": v, "required": v in by_val})
            body, body_type = x["body"], x["body_type"]
            for k, v in body.items():
                if CSRF_RE.search(k):
                    csrf = {"in": "body", "field": k, "from": self._csrf_source(k, str(v), cookies)}
                    continue
                params.append({"name": k, "source": body_type, "type": _type(v), "example": v,
                               "required": str(v) in by_val, **({"slot": by_val[str(v)]} if str(v) in by_val and by_val[str(v)] != k else {})})
            for h, v in e["headers"].items():
                if CSRF_RE.search(h) and csrf is None:
                    csrf = {"in": "header", "field": h, "from": self._csrf_source(h, v, cookies)}
            vals_by = {**{s: n for s, n in by_pos.values()}, **by_val}
            success = {"status": e["status"]}
            if e["location"]:
                success["redirect"] = _templ(urlsplit(e["location"]).path, vals_by, by_pos)
                kind, msg = self.landings.get((e["method"], e["url"]), ("", ""))
                if kind == "ok":  # the page after the redirect showed this success message: a replay must show it too
                    success["notice"] = _notice_template(msg, params)
            if "json" in e["resp_type"]:
                try:
                    rj = json.loads(e["resp"])
                    if isinstance(rj, dict):
                        success["json"] = {k: v for k, v in rj.items() if isinstance(v, bool)}
                        success["keys"] = list(rj)[:8]
                except Exception:
                    pass
            ref = urlsplit(e["referer"]).path
            kind = "form POST" if e["kind"] == "document" and e["method"] != "GET" else ("page GET" if e["kind"] == "document" else e["kind"])
            effect = f"{kind} from page {_templ(ref, vals_by, by_pos) if ref else '?'}"
            if note:
                effect += f'; recorded for: "{note[:160]}"'
            key = f"{e['method']} {pattern} {sorted(p['name'] for p in params)}" + (f" op={x['op']}" if x["op"] else "")
            cid = e["site"] + "-" + hashlib.sha1(key.encode()).hexdigest()[:6]
            for p in params:
                values[cid][p["name"]].add(_sval(p["example"]))
            cards[cid] = {"id": cid, "site": e["site"], "method": e["method"], "url_pattern": pattern,
                          "origin": f"{u.scheme}://{u.netloc}", "body_type": body_type, "params": params,
                          "csrf": csrf, "effect": effect, "success": success, "page": ref}
        for cid, c in cards.items():
            self._mark(c, values[cid], prefilled, forms)
        return list(cards.values())

    @staticmethod
    def _mark(c: dict, values: dict[str, set], prefilled: set, forms: list[dict]) -> None:
        """Set `required` / `default` on query and body params from what was recorded (see build_cards)."""
        names = {p["name"]: p["example"] for p in c["params"]}
        q = names.get("query")
        graphql = c["body_type"] == "json" and ("operationName" in names or (
            isinstance(q, str) and re.match(r"\s*(query|mutation|subscription|fragment)\b|\s*\{", q) is not None))
        rpc = c["body_type"] == "json" and "jsonrpc" in names
        protocol = (GRAPHQL_KEYS if graphql else set()) | ({"jsonrpc", "method", "id"} if rpc else set())
        entity_free_form = (c["body_type"] == "form" and c["method"] not in ("GET", "HEAD") and "{" not in c["url_pattern"])
        for f in forms:  # <select> fields of the posting form: record the allowed values (fixed word lists only:
            a = f["action"] or ""  # option lists of ids differ per entity and per seeded instance)
            if (c["body_type"] != "form" or f["method"] != c["method"].lower() or not a
                    or not re.match(_pattern_re(c["url_pattern"]), urlsplit(a).path)):
                continue
            for p in c["params"]:
                opts = f.get("options", {}).get(p["name"])
                if p["source"] == "form" and opts and "options" not in p and not any(ID_RE.match(o) for o in opts):
                    p["options"] = opts
        defaults = {}
        if entity_free_form:
            for f in forms:
                a = f["action"] or ""
                if f["method"] == "post" and a and urlsplit(a).path == c["url_pattern"]:
                    for k, v in f["fields"].items():
                        defaults.setdefault(k, v)
        for p in c["params"]:
            if p["source"] == "path" or p["required"]:
                continue
            seen, ex = values.get(p["name"], set()), _sval(p["example"])
            if p["name"] in protocol:
                p["default"] = p["example"]
            elif graphql and p["name"] == "variables":
                p["required"] = True
            elif _is_id_name(p["name"]) and ex != "":
                p["required"] = True
            elif len(seen) > 1 and not seen <= prefilled:
                p["required"] = True
            elif len(seen) <= 1 and defaults.get(p["name"]) == ex:
                p["default"] = p["example"]


def _notice_template(msg: str, params: list[dict]) -> str:
    """A recorded success message with this request's param values as {name} slots ("Coupon {code} created")."""
    vals = sorted(((_sval(p["example"]), p["name"]) for p in params if _sval(p["example"]).strip()), key=lambda x: -len(x[0]))
    for v, name in vals:
        msg = re.sub(r"(?<!\w)" + re.escape(v) + r"(?!\w)", "{%s}" % name, msg)
    return msg


def render_card(c: dict) -> str:
    ps = []
    for p in c["params"]:
        ex = json.dumps(p["example"]) if not isinstance(p["example"], str) else repr(p["example"][:40])
        one_of = ",one of " + "|".join(p["options"][:40]) + ("|…" if len(p["options"]) > 40 else "") if p.get("options") else ""
        ps.append(f"{p['name']}({p['source']},{p['type']}{',req' if p.get('required') else ''}{',slot=' + p['slot'] if p.get('slot') else ''}{one_of},e.g. {ex})")
    lines = [f"card {c['id']}: {c['method']} {c['url_pattern']}" + (f" ({c['body_type']} body)" if c["body_type"] else ""),
             "params: " + ("; ".join(ps) if ps else "none")]
    if c.get("csrf"):
        lines.append(f"csrf: {c['csrf']['in']} {c['csrf']['field']} <- {c['csrf']['from']} (auto-refreshed on replay)")
    lines.append(f"effect: {c['effect']}")
    lines.append("check: " + json.dumps(c["success"], separators=(",", ":")))
    s = "\n".join(lines)
    return s if len(s) <= MAX_CARD_CHARS else s[: MAX_CARD_CHARS - 1] + "…"


def _tokens(s: str) -> list[str]:
    return [t for t in re.findall(r"[a-z0-9]+", re.sub(r"([a-z])([A-Z])", r"\1 \2", s).lower()) if len(t) > 1]


def _card_text(c: dict) -> str:
    return " ".join([c["method"], c["url_pattern"].replace("/", " ").replace("_", " "), c["effect"].replace("_", " "),
                     " ".join(f"{p['name']} {p.get('slot', '')} {p['example'] if p['type'] == 'str' else ''}".replace("_", " ")
                              for p in c["params"])])


class RecallStore:
    def __init__(self, path: str = ":memory:"):
        self.db = sqlite3.connect(path)
        self.db.execute("CREATE TABLE IF NOT EXISTS cards (id TEXT PRIMARY KEY, site TEXT, card TEXT, text TEXT, created REAL)")

    def add(self, cards: list[dict]):
        for c in cards:
            self.db.execute("INSERT OR REPLACE INTO cards VALUES (?,?,?,?,?)",
                            (c["id"], c["site"], json.dumps(c), _card_text(c), time.time()))
        self.db.commit()

    def get(self, card_id: str) -> dict | None:
        r = self.db.execute("SELECT card FROM cards WHERE id=?", (card_id,)).fetchone()
        return json.loads(r[0]) if r else None

    def all(self, site: str | None = None) -> list[dict]:
        q = "SELECT card FROM cards" + (" WHERE site=?" if site else "") + " ORDER BY created"
        return [json.loads(r[0]) for r in self.db.execute(q, (site,) if site else ())]

    def lookup(self, site: str, intent: str, k: int = 5) -> list[dict]:
        rows = [(json.loads(c), _tokens(t)) for c, t in self.db.execute("SELECT card, text FROM cards WHERE site=?", (site,))]
        if not rows:
            return []
        q, n = set(_tokens(intent)), len(rows)
        avgdl = sum(len(t) for _, t in rows) / n or 1
        df = Counter(w for _, t in rows for w in set(t))
        scored = []
        for c, toks in rows:
            tf = Counter(toks)
            s = sum(math.log(1 + (n - df[w] + 0.5) / (df[w] + 0.5)) * tf[w] * 2.2 / (tf[w] + 1.2 * (0.25 + 0.75 * len(toks) / avgdl))
                    for w in q if w in tf)
            scored.append((s, c))
        scored.sort(key=lambda x: -x[0])
        return [c for _, c in scored[:k]]
