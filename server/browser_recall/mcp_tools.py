"""Browser Recall MCP: two minimal, general tools over full unredacted browser recordings.

Tools (registered under MCP server `recall`, so pi exposes `mcp__recall__query` and `mcp__recall__request`):
  1. query(sql, max_rows=30)
     Strictly read-only SQLite (`SELECT` / `WITH ... SELECT`) over requests, events, pages, cookies.
     Protects 32k/64k context with adaptive cell caps, automatic JSON schema outlines for large JSON cells,
     and filesystem offload (`.recall_cache/`) so bash/jq/python3 can inspect multi-MB payloads cleanly.
  2. request(method, url, headers=None, body=None, max_chars=None)
     Send an HTTP request through the user's live browser session (cookies attach automatically, Set-Cookie
     updates the browser, recorded once as `source='agent'`). Large JSON responses offload to disk and return
     a compact JSON schema outline; HTML responses return readable text plus every form, field name, hidden
     input, select options, and CSRF token (plus raw HTML saved to disk when large).
"""
from __future__ import annotations

import json
import os
import re
import sqlite3
import time
from collections import Counter
from html.parser import HTMLParser
from pathlib import Path
from typing import Awaitable, Callable
from urllib.parse import urlencode, urljoin, urlsplit

from .store import Store

PROTOCOL_VERSION = "2025-03-26"

FORBIDDEN_HEADERS = {"cookie", "origin", "referer", "user-agent", "host", "content-length"}
KEEP_RESP_HEADERS = ("content-type", "location", "etag", "retry-after", "www-authenticate")
CSRF_RE = re.compile(r"csrf|xsrf|authenticity|form_key|^_token$", re.I)
PLAIN_COL_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")

QUERY_TOTAL_CAP = 6000
QUERY_MAX_ROWS_DEFAULT = 30
QUERY_MAX_ROWS_LIMIT = 200
QUERY_TIMEOUT_S = 3.0

RECALL_PROMPT_NOTE = (
    "Browser Recall is active: it records everything the user does in their browser (HTTP requests/responses "
    "with full headers, cookies, bodies and sizes; clicks, typed values, submits; page HTML; and live cookies) "
    "into a local SQLite database ($RECALL_DB). Use `mcp__recall__query` to inspect recordings (check metadata/"
    "sizes first), `mcp__recall__request` to send requests through the user's live browser session, and "
    "`mcp__browser__*` when you need to interact with the page visually. Large responses are automatically saved "
    "to files (with a JSON schema outline or compact HTML form view) so you can filter them in bash with jq, "
    "grep, sqlite3, or python3 without filling context."
)


def tool_defs(db_path: str | None = None) -> list[dict]:
    """MCP tool definitions as the model reads them."""
    db_hint = f" (file: {db_path})" if db_path else " ($RECALL_DB)"
    bash_db = f"`{db_path}` (or `$RECALL_DB`)" if db_path else "`$RECALL_DB`"
    return [
        {
            "name": "query",
            "description": (
                f"Query the user's browser recordings database (SQLite, strictly read-only — SELECT or WITH...SELECT only){db_hint}.\n\n"
                "Contains everything captured from the user's browser, unredacted: every HTTP request/response with full "
                "headers, cookies, bodies and sizes (`requests`), user clicks/inputs/submits (`events`), page HTML (`pages`), "
                "and current browser cookies (`cookies`). Your own `request` calls are recorded too.\n\n"
                "When to use: First, before clicking through a site—check if the user already visited or ran a similar "
                "action, inspect the exact endpoint/params/headers, or analyze browsing history. Check metadata & sizes "
                "first (`SELECT id, method, path, query_string, status, req_size, resp_size, resp_type FROM requests WHERE host=...`) "
                "before fetching large bodies.\n"
                f"When NOT to use: Don't use for what is currently on screen (use browser snapshot). For heavy filtering "
                f"or aggregation of multi-MB bodies, inspect {bash_db} or the saved file (`saved_to`) in bash "
                "with `sqlite3`, `jq`, or `python3`.\n\n"
                "Tables:\n"
                "- requests(id, t, tab_id, source, origin, host, method, path, query_string, url, final_url, kind, referer, req_headers, "
                "req_cookies, req_body, req_type, req_size, status, location, resp_headers, resp_type, resp_body, "
                "resp_size, count, last_t) — source is 'user'|'agent'; kind is 'document'|'xhr'|'fetch'|'frame'; "
                "host includes :port when non-default (e.g. '127.0.0.1:8080' or 'example.com'); "
                "path is indexed (`urlsplit(url).path`), query_string is the query part without '?'; "
                "headers are JSON objects; req_size/resp_size are char counts; static assets excluded.\n"
                "- events(id, t, tab_id, source, type, url, host, target, value, context) — type is "
                "'navigate'|'click'|'input'|'submit'|'select'; target is element label; value is final typed/chosen "
                "value; context is JSON (selector, href, form action, nearby row text).\n"
                "- pages(id, t, tab_id, source, url, host, title, html, html_size) — saved page HTML on load/SPA nav.\n"
                "- cookies(domain, name, path, value, secure, http_only, same_site, expires) — live cookie jar "
                "(secure/http_only are 0/1; expires is unix seconds or NULL for session cookies).\n\n"
                "Output: column names once, then one JSON array per row (capped at 6,000 chars total). Large results "
                "and multi-MB JSON cells are automatically saved to disk (`saved_to: ...`) with a compact preview or JSON "
                "schema outline and exact continuation hints."
            ),
            "inputSchema": {
                "type": "object",
                "properties": {
                    "sql": {
                        "type": "string",
                        "description": "One read-only SQL query (SELECT ... or WITH ... SELECT ...).",
                    },
                    "max_rows": {
                        "type": "integer",
                        "description": "Max rows to show inline (default 30, max 200).",
                    },
                },
                "required": ["sql"],
                "additionalProperties": False,
            },
        },
        {
            "name": "request",
            "description": (
                "Send an HTTP request as the user, through their browser's live session.\n\n"
                "The browser's cookies attach automatically and any Set-Cookie updates the browser. Same-origin calls "
                "run inside the most recently used browser tab showing that site (matching its Origin/Referer/SameSite); "
                "cross-origin calls run through the browser with that site's cookies. Every call is recorded once in "
                "`requests` (`source='agent'`).\n\n"
                "When to use: When recordings show the endpoint that reads or updates what you need—call it directly "
                "instead of clicking through pages. Prefer this over `fetch()` in `browser_evaluate` (works cross-origin, "
                "reports redirects, formats forms/JSON schema, and records the call).\n"
                "When NOT to use: When you do not know the endpoint yet—check `query` first, or use the browser once.\n\n"
                "Rules:\n"
                "- Browser-managed headers (Cookie, Origin, Referer, User-Agent, Host, Content-Length, Sec-*) are set "
                "by the browser and dropped if passed.\n"
                "- Dynamic tokens (csrf_token, X-CSRF-Token, rev, lock_version, If-Match) rotate—never copy old values "
                "from recordings. GET the form page first; the output lists every form, field name, hidden input, "
                "select options, and CSRF token.\n"
                "- `body` can be a string or a JSON object/array (JSON-encoded by default, or form-encoded if you pass "
                "`content-type: application/x-www-form-urlencoded`).\n\n"
                "Output: Always starts with `request_id: N`. Small responses return inline. Large JSON responses save "
                "the full body to `.recall_cache/req_N.json` and return a compact JSON schema outline (nested keys, "
                "array lengths, sample values) so you can filter with `jq`/`python3` in bash. HTML returns readable "
                "text plus forms, hidden fields, and CSRF tokens (and saves raw HTML to disk when large)."
            ),
            "inputSchema": {
                "type": "object",
                "properties": {
                    "method": {
                        "type": "string",
                        "description": "HTTP method: GET, POST, PUT, PATCH, DELETE, or HEAD.",
                    },
                    "url": {
                        "type": "string",
                        "description": "Absolute URL (http/https) or path relative to the active browser tab.",
                    },
                    "headers": {
                        "type": "object",
                        "description": "Optional request headers (e.g. content-type, x-csrf-token, authorization).",
                    },
                    "body": {
                        "description": "Optional request body: string, or JSON object/array (ignored for GET/HEAD).",
                    },
                    "max_chars": {
                        "type": "integer",
                        "description": "Max inline body chars (default 3000 for GET, 1500 for writes, max 8000).",
                    },
                },
                "required": ["method", "url"],
                "additionalProperties": False,
            },
        },
    ]


# ---------------------------------------------------------------- JSON schema outliner
def _sample_scalar(v) -> str:
    if v is None:
        return "null"
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, (int, float)):
        return str(v)
    s = str(v).replace("\n", "\\n")
    if len(s) > 48:
        s = s[:45] + "…"
    return json.dumps(s, ensure_ascii=False)


def _merge_dict_keys(items: list[dict], limit: int = 20) -> dict:
    """Merge keys from the first few objects in a list so optional fields show up."""
    merged: dict = {}
    for obj in items[:5]:
        if not isinstance(obj, dict):
            continue
        for k, v in obj.items():
            if k not in merged or (merged[k] is None and v is not None):
                merged[k] = v
                if len(merged) >= limit:
                    return merged
    return merged


def json_outline(data, *, max_depth: int = 5, max_keys: int = 24, max_chars: int = 1600) -> str:
    """Deterministic compact schema + 1 sample value per leaf, so a 2 MB JSON fits in ~250 tokens."""
    lines: list[str] = []

    def walk(v, indent: int, depth: int, prefix: str = ""):
        pad = "  " * indent
        if isinstance(v, dict):
            if not v:
                lines.append(f"{pad}{prefix}{{}}")
                return
            if depth >= max_depth:
                lines.append(f"{pad}{prefix}{{... {len(v)} keys}}")
                return
            lines.append(f"{pad}{prefix}{{")
            keys = list(v.keys())
            for k in keys[:max_keys]:
                walk(v[k], indent + 1, depth + 1, f"{json.dumps(k)}: ")
            if len(keys) > max_keys:
                lines.append(f"{pad}  ... (+{len(keys) - max_keys} more keys)")
            lines.append(f"{pad}}}")
        elif isinstance(v, list):
            n = len(v)
            if n == 0:
                lines.append(f"{pad}{prefix}[]")
                return
            first = v[0]
            if isinstance(first, dict):
                merged = _merge_dict_keys(v, max_keys)
                if depth >= max_depth:
                    lines.append(f"{pad}{prefix}[{n} objects: {', '.join(list(merged.keys())[:8])}]")
                    return
                lines.append(f"{pad}{prefix}[{n} items] {{")
                keys = list(merged.keys())
                for k in keys[:max_keys]:
                    walk(merged[k], indent + 1, depth + 1, f"{json.dumps(k)}: ")
                if len(keys) > max_keys:
                    lines.append(f"{pad}  ... (+{len(keys) - max_keys} more keys)")
                lines.append(f"{pad}}}")
            elif isinstance(first, list):
                lines.append(f"{pad}{prefix}[{n} nested arrays, e.g. len={len(first)}]")
            else:
                samples = ", ".join(_sample_scalar(x) for x in v[:3])
                tail = ", ..." if n > 3 else ""
                lines.append(f"{pad}{prefix}[{n} items: {samples}{tail}]")
        else:
            lines.append(f"{pad}{prefix}{_sample_scalar(v)}")

    walk(data, 0, 0)
    out = "\n".join(lines)
    if len(out) > max_chars:
        out = out[:max_chars].rsplit("\n", 1)[0] + "\n... [schema outline truncated]"
    return out


# ---------------------------------------------------------------- Deterministic HTML reducer
class _HTMLReducer(HTMLParser):
    """Reduces HTML to compact readable text + links + forms with field names, hidden inputs, select options, CSRF."""

    SKIP_TAGS = {"script", "style", "noscript", "svg", "template"}
    BLOCK_TAGS = {"p", "div", "li", "tr", "h1", "h2", "h3", "h4", "h5", "h6", "section", "article", "header", "footer", "br", "hr"}

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.skip = 0
        self.title = ""
        self._in_title = False
        self.csrf_metas: list[tuple[str, str]] = []
        self.notices: list[str] = []
        self._notice_depth = 0
        self._notice_buf: list[str] = []
        self.chunks: list[str] = []
        self._in_a = False
        self._a_href = ""
        self._a_buf: list[str] = []
        self.forms: list[dict] = []
        self._form: dict | None = None
        self._in_textarea = False
        self._ta_name = ""
        self._ta_buf: list[str] = []
        self._in_select = False
        self._sel: dict | None = None
        self._in_option = False
        self._opt_val: str | None = None
        self._opt_sel = False
        self._opt_buf: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]):
        t = tag.lower()
        a = {k.lower(): (v or "") for k, v in attrs}
        if t in self.SKIP_TAGS:
            self.skip += 1
            return
        if self.skip:
            return
        if t == "title":
            self._in_title = True
            return
        if t == "meta":
            name = a.get("name") or a.get("property") or ""
            if CSRF_RE.search(name) and a.get("content"):
                self.csrf_metas.append((name, a["content"]))
            return
        cls = (a.get("class") or "") + " " + (a.get("role") or "") + " " + (a.get("id") or "")
        if not self._notice_depth and re.search(r"\b(alert|flash|notice|toast|banner|error|success|message)\b", cls, re.I) and t in ("div", "p", "aside", "section", "span"):
            self._notice_depth = 1
            self._notice_buf = []
        elif self._notice_depth:
            self._notice_depth += 1

        if t == "form":
            self._form = {
                "method": (a.get("method") or "GET").upper(),
                "action": a.get("action") or "",
                "fields": [],
            }
            self.forms.append(self._form)
        elif t == "input":
            itype = (a.get("type") or "text").lower()
            name = a.get("name") or ""
            val = a.get("value") or ""
            if itype == "checkbox" or itype == "radio":
                checked = "checked" in a
                item = {"kind": itype, "name": name, "value": val or "on", "checked": checked}
            elif itype == "submit":
                item = {"kind": "submit", "name": name, "value": val}
            else:
                item = {"kind": "hidden" if itype == "hidden" else "input", "type": itype, "name": name, "value": val}
            if self._form is not None:
                if name or itype == "submit":
                    self._form["fields"].append(item)
            elif name and itype != "hidden":
                self.chunks.append(f' input name="{name}" [{val}] ')
            elif name and itype == "hidden" and CSRF_RE.search(name):
                self.csrf_metas.append((name, val))
        elif t == "textarea":
            self._in_textarea = True
            self._ta_name = a.get("name") or ""
            self._ta_buf = []
        elif t == "select":
            self._in_select = True
            self._sel = {"kind": "select", "name": a.get("name") or "", "options": []}
            if self._form is not None:
                self._form["fields"].append(self._sel)
        elif t == "option" and self._in_select:
            self._in_option = True
            self._opt_val = a.get("value")
            self._opt_sel = "selected" in a
            self._opt_buf = []
        elif t == "a" and a.get("href"):
            self._in_a = True
            self._a_href = a["href"]
            self._a_buf = []
        elif t in self.BLOCK_TAGS:
            self.chunks.append("\n")

    def handle_endtag(self, tag: str):
        t = tag.lower()
        if t in self.SKIP_TAGS:
            self.skip = max(0, self.skip - 1)
            return
        if self.skip:
            return
        if t == "title":
            self._in_title = False
        elif t == "form":
            self._form = None
        elif t == "textarea" and self._in_textarea:
            val = "".join(self._ta_buf).strip()
            if self._form is not None and self._ta_name:
                self._form["fields"].append({"kind": "textarea", "name": self._ta_name, "value": val})
            self._in_textarea = False
        elif t == "option" and self._in_option:
            label = " ".join("".join(self._opt_buf).split())
            val = self._opt_val if self._opt_val is not None else label
            if self._sel is not None:
                self._sel["options"].append((val, label, self._opt_sel))
            self._in_option = False
        elif t == "select":
            self._in_select = False
            self._sel = None
        elif t == "a" and self._in_a:
            txt = " ".join("".join(self._a_buf).split())
            if txt and not self._a_href.startswith("javascript:"):
                self.chunks.append(f" {txt} [{self._a_href}] ")
            self._in_a = False
        elif t in self.BLOCK_TAGS:
            self.chunks.append("\n")

        if self._notice_depth:
            self._notice_depth -= 1
            if self._notice_depth == 0:
                msg = " ".join("".join(self._notice_buf).split())
                if 2 <= len(msg) <= 280 and msg not in self.notices:
                    self.notices.append(msg)

    def handle_data(self, data: str):
        if self.skip:
            return
        if self._in_title:
            self.title += data
            return
        if self._in_textarea:
            self._ta_buf.append(data)
            return
        if self._in_option:
            self._opt_buf.append(data)
            return
        if self._notice_depth:
            self._notice_buf.append(data)
        if self._in_a:
            self._a_buf.append(data)
            return
        self.chunks.append(data)


def reduce_html(html_text: str, max_chars: int = 3000) -> str:
    """Turn HTML into compact text + notices + forms with field names, hidden inputs, select options & CSRF tokens."""
    p = _HTMLReducer()
    try:
        p.feed(html_text)
        p.close()
    except Exception:
        pass

    # Deduplicate repeated CSRF hidden values across many forms (show once at top).
    csrf_counts: Counter[tuple[str, str]] = Counter()
    for f in p.forms:
        for fld in f["fields"]:
            if fld["kind"] == "hidden" and CSRF_RE.search(fld["name"]) and fld["value"]:
                csrf_counts[(fld["name"], fld["value"])] += 1
    top_csrf: list[tuple[str, str]] = []
    seen_csrf: set[tuple[str, str]] = set()
    for k, v in p.csrf_metas:
        if (k, v) not in seen_csrf:
            seen_csrf.add((k, v))
            top_csrf.append((k, v))
    dedup_csrf = {kv for kv, cnt in csrf_counts.items() if cnt >= 2}
    for kv in dedup_csrf:
        if kv not in seen_csrf:
            seen_csrf.add(kv)
            top_csrf.append(kv)

    header_lines: list[str] = []
    title = " ".join(p.title.split())
    if title:
        header_lines.append(f"title: {title}")
    if top_csrf:
        header_lines.append("csrf: " + ", ".join(f"{k}={v}" for k, v in top_csrf[:4]))
    for n in p.notices[:4]:
        header_lines.append(f"notice: {n}")

    form_lines: list[str] = []
    for f in p.forms[:25]:
        lines = [f"form {f['method']} {f['action'] or '(current url)'}"]
        for fld in f["fields"][:30]:
            k, name = fld["kind"], fld.get("name", "")
            if k == "hidden":
                if (name, fld["value"]) in dedup_csrf:
                    continue  # already shown once in csrf: header
                lines.append(f'  hidden name="{name}" [{fld["value"]}]')
            elif k == "select":
                opts = []
                for val, lbl, sel in fld["options"][:16]:
                    mark = "*" if sel else ""
                    opts.append(f"{mark}{val}" if val == lbl else f"{mark}{val} ({lbl})")
                if len(fld["options"]) > 16:
                    opts.append(f"+{len(fld['options']) - 16} more")
                lines.append(f'  select name="{name}" [{" | ".join(opts)}]')
            elif k in ("checkbox", "radio"):
                mark = "checked" if fld["checked"] else "unchecked"
                lines.append(f'  {k} name="{name}" value="{fld["value"]}" [{mark}]')
            elif k == "submit":
                if name or fld["value"]:
                    lines.append(f'  submit {f"name={name!r} " if name else ""}[{fld["value"]}]')
            else:
                lines.append(f'  {k} name="{name}" [{fld["value"][:120]}]')
        form_lines.append("\n".join(lines))

    raw_text = "".join(p.chunks)
    text_lines = [" ".join(ln.split()) for ln in raw_text.splitlines()]
    text_lines = [ln for ln in text_lines if ln]
    body_text = "\n".join(text_lines)

    forms_block = ("\n\n" + "\n\n".join(form_lines)) if form_lines else ""
    head_block = ("\n".join(header_lines) + "\n\n") if header_lines else ""
    # Reserve space for header + forms first (forms carry the CSRF/hidden/field names the model needs).
    budget = max(400, max_chars - len(head_block))
    if forms_block and len(forms_block) > budget // 2:
        forms_block = forms_block[: budget // 2] + "\n... [more forms truncated]"
    text_budget = max(200, budget - len(forms_block))
    if len(body_text) > text_budget:
        body_text = body_text[:text_budget].rsplit("\n", 1)[0] + f"\n... [+{len(body_text) - text_budget} chars]"
    return (head_block + body_text + forms_block).strip()


# ---------------------------------------------------------------- RecallMCPService
class RecallService:
    """Implements `query` and `request` over a Store + a backend HTTP sender."""

    def __init__(
        self,
        store: Store,
        send_http: Callable[[str, str, dict[str, str], str | None], Awaitable[dict]],
        *,
        cache_dir: Path,
        display_cache_prefix: str | None = None,
        cache_uid: int | None = None,
        get_base_url: Callable[[], Awaitable[str]] | None = None,
        before_query: Callable[[], Awaitable[None]] | None = None,
    ):
        self.store = store
        self.send_http = send_http
        self.cache_dir = Path(cache_dir)
        self.display_cache_prefix = display_cache_prefix
        self.cache_uid = cache_uid
        self.get_base_url = get_base_url
        self.before_query = before_query
        self._query_seq = 0
        self.n_queries = 0
        self.n_requests = 0
        self.n_request_failures = 0

    def _save_cache(self, filename: str, content: str) -> str:
        self.cache_dir.mkdir(parents=True, exist_ok=True)
        p = self.cache_dir / filename
        p.write_text(content, encoding="utf-8", errors="replace")
        if self.cache_uid is not None:
            try:
                os.chown(self.cache_dir, self.cache_uid, self.cache_uid)
                os.chmod(self.cache_dir, 0o755)
                os.chown(p, self.cache_uid, self.cache_uid)
                os.chmod(p, 0o644)
            except OSError:
                pass
        if self.display_cache_prefix is not None:
            return f"{self.display_cache_prefix.rstrip('/')}/{filename}"
        return str(p)

    def _save_cache_bytes(self, filename: str, data: bytes) -> str:
        self.cache_dir.mkdir(parents=True, exist_ok=True)
        p = self.cache_dir / filename
        p.write_bytes(data)
        if self.cache_uid is not None:
            try:
                os.chown(self.cache_dir, self.cache_uid, self.cache_uid)
                os.chmod(self.cache_dir, 0o755)
                os.chown(p, self.cache_uid, self.cache_uid)
                os.chmod(p, 0o644)
            except OSError:
                pass
        if self.display_cache_prefix is not None:
            return f"{self.display_cache_prefix.rstrip('/')}/{filename}"
        return str(p)

    # ---------------------------------------------------------------- query
    async def query(self, sql: str, max_rows: int = QUERY_MAX_ROWS_DEFAULT) -> str:
        self.n_queries += 1
        if self.before_query:
            await self.before_query()
        sql = (sql or "").strip()
        if not sql:
            return "error: sql query is required"
        max_rows = max(1, min(int(max_rows or QUERY_MAX_ROWS_DEFAULT), QUERY_MAX_ROWS_LIMIT))

        # Strictly read-only SQLite connection + authorizer + 3s timeout
        uri = f"file:{self.store.path}?mode=ro"
        conn = sqlite3.connect(uri, uri=True, timeout=5.0)
        try:
            conn.execute("PRAGMA busy_timeout = 5000")
            conn.execute("PRAGMA query_only = ON")
            allowed_ops = {
                sqlite3.SQLITE_SELECT,
                sqlite3.SQLITE_READ,
                sqlite3.SQLITE_FUNCTION,
                getattr(sqlite3, "SQLITE_RECURSIVE", 33),
            }

            def _authorizer(action, arg1, _arg2, _dbname, _source):
                if action not in allowed_ops:
                    return sqlite3.SQLITE_DENY
                if action == sqlite3.SQLITE_READ and (arg1 or "").lower() == "episodes":
                    return sqlite3.SQLITE_DENY
                return sqlite3.SQLITE_OK

            conn.set_authorizer(_authorizer)
            deadline = time.monotonic() + QUERY_TIMEOUT_S
            conn.set_progress_handler(lambda: 1 if time.monotonic() > deadline else 0, 10000)

            cur = conn.execute(sql)
            if cur.description is None:
                return "error: query must be a SELECT or WITH ... SELECT statement"
            cols = [c[0] for c in cur.description]
            raw_rows = cur.fetchmany(max_rows + 1)
            has_more = len(raw_rows) > max_rows
            rows = raw_rows[:max_rows]
        except sqlite3.OperationalError as e:
            msg = str(e)
            if "interrupted" in msg.lower():
                return f"error: query timed out after {QUERY_TIMEOUT_S:.0f}s (add WHERE filters or LIMIT)"
            return f"error: SQL error: {msg}"
        except sqlite3.DatabaseError as e:
            return f"error: SQL rejected (read-only SELECT only): {e}"
        finally:
            conn.close()

        if not rows:
            return f"columns: {json.dumps(cols)}\nrows: (0 rows)\n---\nshown: 0 rows | more_rows: false"

        # Special fast-path: 1 row × 1 large JSON cell -> schema outline + file offload!
        if len(rows) == 1 and len(cols) == 1 and isinstance(rows[0][0], str) and len(rows[0][0]) > 3000:
            val = rows[0][0]
            self._query_seq += 1
            s_strip = val.lstrip()
            if s_strip.startswith(("{", "[")):
                try:
                    parsed = json.loads(val)
                    saved = self._save_cache(f"query_{self._query_seq:02d}.json", val)
                    outline = json_outline(parsed)
                    return (
                        f"columns: {json.dumps(cols)}\n"
                        f"size: {len(val):,} chars (JSON)\n"
                        f"saved_to: {saved}\n\n"
                        f"json_schema:\n{outline}\n\n"
                        f"hint: Full JSON is at {saved} — filter with jq or python3 in bash."
                    )
                except Exception:
                    pass
            ext = "html" if s_strip.lower().startswith(("<!doctype", "<html")) else "txt"
            saved = self._save_cache(f"query_{self._query_seq:02d}.{ext}", val)
            preview = val[:5200]
            sub_hint = f" or SELECT substr({cols[0]}, 5201, 5200) ..." if PLAIN_COL_RE.match(cols[0]) else ""
            return (
                f"columns: {json.dumps(cols)}\n"
                f"size: {len(val):,} chars\n"
                f"saved_to: {saved}\n\n"
                f"{preview}\n…[+{len(val) - len(preview):,} chars]\n"
                f"---\nhint: Full text saved to {saved} (grep/python3 in bash){sub_hint}."
            )

        # Adaptive per-cell cap so multi-row exploration shows 15-30 rows instead of 2 bloated rows.
        cell_cap = 2000 if len(rows) <= 3 else 400
        header = f"columns: {json.dumps(cols, ensure_ascii=False)}\nrows:"
        out_lines = [header]
        chars = len(header)
        truncated_cols: set[str] = set()
        shown = 0
        hit_char_cap = False

        for r in rows:
            formatted = []
            for col_name, v in zip(cols, r):
                if isinstance(v, str) and len(v) > cell_cap:
                    truncated_cols.add(col_name)
                    vs = v.lstrip()
                    preview = None
                    if vs.startswith(("{", "[")):
                        try:
                            preview = f"<JSON {len(v):,} chars> " + json_outline(json.loads(v), max_depth=3, max_keys=10, max_chars=min(cell_cap, 600))
                        except Exception:
                            preview = None
                    formatted.append(preview if preview is not None else f"{v[:cell_cap]}…[+{len(v) - cell_cap} chars]")
                else:
                    formatted.append(v)
            line = json.dumps(formatted, ensure_ascii=False, default=str)
            if shown > 0 and chars + len(line) + 1 > QUERY_TOTAL_CAP:
                hit_char_cap = True
                break
            out_lines.append(line)
            chars += len(line) + 1
            shown += 1

        saved_path = None
        if hit_char_cap or truncated_cols:
            self._query_seq += 1
            jsonl = "\n".join(
                json.dumps(dict(zip(cols, r)), ensure_ascii=False, default=str) for r in rows
            )
            saved_path = self._save_cache(f"query_{self._query_seq:02d}.jsonl", jsonl)

        footer = ["---"]
        if hit_char_cap:
            footer.append(f"shown: rows 1-{shown} of {len(rows)}{'+' if has_more else ''} (cut at {QUERY_TOTAL_CAP} chars)")
        else:
            footer.append(f"shown: {shown} rows | more_rows: {'true' if has_more else 'false'} | chars: {chars}/{QUERY_TOTAL_CAP}")
        if truncated_cols:
            footer.append(f"truncated_cells: {', '.join(sorted(truncated_cols))}")
        if saved_path:
            footer.append(f"saved_to: {saved_path}")
        hints = []
        if hit_char_cap or has_more:
            hints.append(f"paginate with OFFSET {shown}")
        if truncated_cols:
            hints.append("select specific columns or filter saved_to / $RECALL_DB with jq/python3 in bash")
        if hints:
            footer.append("hint: " + "; ".join(hints) + ".")
        return "\n".join(out_lines + footer)

    # ---------------------------------------------------------------- request
    async def request(
        self,
        method: str,
        url: str,
        headers: dict | None = None,
        body=None,
        max_chars: int | None = None,
    ) -> str:
        self.n_requests += 1
        method = (method or "GET").upper().strip()
        if method not in ("GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"):
            self.n_request_failures += 1
            return f"error: unsupported HTTP method {method!r}"
        url = (url or "").strip()
        if not url:
            self.n_request_failures += 1
            return "error: url is required"

        # Resolve relative URL against active tab
        if not re.match(r"^https?://", url, re.I):
            base = await self.get_base_url() if self.get_base_url else ""
            if not base or not re.match(r"^https?://", base, re.I):
                self.n_request_failures += 1
                return f"error: relative url {url!r} cannot be resolved (no http/https tab is open; pass a full URL)"
            url = urljoin(base, url)

        # Strip browser-managed headers symmetrically across backends
        clean_headers: dict[str, str] = {}
        dropped: list[str] = []
        for k, v in (headers or {}).items():
            kl = str(k).lower().strip()
            if kl in FORBIDDEN_HEADERS or kl.startswith("sec-"):
                dropped.append(str(k))
            else:
                clean_headers[kl] = str(v)

        # Encode body
        body_str: str | None = None
        if method not in ("GET", "HEAD") and body is not None:
            if isinstance(body, str):
                body_str = body
            elif isinstance(body, (dict, list)):
                ct = clean_headers.get("content-type", "")
                if "application/x-www-form-urlencoded" in ct.lower() and isinstance(body, dict):
                    body_str = urlencode(body, doseq=True)
                else:
                    body_str = json.dumps(body, ensure_ascii=False)
                    if not ct:
                        clean_headers["content-type"] = "application/json"
            else:
                body_str = str(body)

        default_cap = 3000 if method in ("GET", "HEAD") else 1500
        cap = max(200, min(int(max_chars or default_cap), 8000))

        try:
            res = await self.send_http(method, url, clean_headers, body_str)
        except Exception as e:
            self.n_request_failures += 1
            return f"error: request failed: {type(e).__name__}: {str(e)[:300]}"

        if res.get("error"):
            self.n_request_failures += 1
            return f"error: {res['error']}"

        req_id = res.get("request_id")
        status = res.get("status", 0)
        if not status or int(status) >= 400:
            self.n_request_failures += 1
        final_url = res.get("final_url") or url
        redirect_status = res.get("redirect_status")
        location = res.get("location") or ""
        resp_headers = {str(k).lower(): str(v) for k, v in (res.get("resp_headers") or {}).items()}
        resp_type = res.get("resp_type") or resp_headers.get("content-type") or ""
        raw_body = res.get("body") or ""

        lines: list[str] = []
        if req_id is not None:
            lines.append(f"request_id: {req_id}")
        if redirect_status and final_url != url:
            lines.append(f"status: {redirect_status} -> {final_url} ({status})")
        elif final_url != url:
            lines.append(f"status: {status} (redirected -> {final_url})")
        else:
            lines.append(f"status: {status}")
            lines.append(f"final_url: {final_url}")
        if dropped:
            lines.append(f"dropped_browser_headers: {', '.join(dropped)}")
        for hk in KEEP_RESP_HEADERS:
            if resp_headers.get(hk):
                lines.append(f"{hk}: {resp_headers[hk][:200]}")
        if location and "location" not in resp_headers:
            lines.append(f"location: {location[:200]}")
        if res.get("csrf_attached"):
            lines.append("csrf_attached: true")

        ct_low = resp_type.lower()
        tag_id = str(req_id) if req_id is not None else str(self.n_requests)
        body_b64 = res.get("body_b64")
        if body_b64 and ct_low.startswith("image/"):
            import base64 as _b64
            img_bytes = _b64.b64decode(body_b64)
            sub_ct = ct_low.split(";", 1)[0].split("/", 1)[-1].strip()
            ext_map = {"jpeg": "jpg", "svg+xml": "svg", "png": "png", "webp": "webp", "gif": "gif", "bmp": "bmp"}
            ext = ext_map.get(sub_ct, "png")
            saved = self._save_cache_bytes(f"req_{tag_id}.{ext}", img_bytes)
            lines.append(f"size: {len(img_bytes):,} bytes")
            lines.append(f"saved_to: {saved}")
            lines.append("")
            lines.append(f"hint: Image saved to {saved} — call `read` on {saved} to inspect it visually.")
            return "\n".join(lines)

        lines.append(f"size: {len(raw_body):,} chars")

        body_strip = raw_body.lstrip()
        is_json = "json" in ct_low or (not ct_low and body_strip.startswith(("{", "[")))
        is_html = "html" in ct_low or body_strip.lower().startswith(("<!doctype", "<html"))

        if is_json and raw_body:
            try:
                parsed = json.loads(raw_body)
                compact = json.dumps(parsed, ensure_ascii=False, separators=(",", ":"))
                if len(compact) <= cap:
                    lines.append("")
                    lines.append(compact)
                else:
                    saved = self._save_cache(f"req_{tag_id}.json", raw_body)
                    lines.append(f"saved_to: {saved}")
                    lines.append("")
                    lines.append("json_schema:")
                    lines.append(json_outline(parsed))
                    lines.append("")
                    lines.append(f"hint: Full JSON ({len(raw_body):,} chars) is at {saved} — filter with jq or python3 in bash.")
                return "\n".join(lines)
            except Exception:
                pass

        if is_html and raw_body:
            if len(raw_body) > cap:
                saved = self._save_cache(f"req_{tag_id}.html", raw_body)
                lines.append(f"saved_to: {saved}")
            reduced = reduce_html(raw_body, max_chars=cap)
            lines.append("")
            lines.append(reduced)
            return "\n".join(lines)

        if len(raw_body) <= cap:
            if raw_body:
                lines.append("")
                lines.append(raw_body)
        else:
            saved = self._save_cache(f"req_{tag_id}.txt", raw_body)
            lines.append(f"saved_to: {saved}")
            lines.append("")
            lines.append(raw_body[:cap] + f"\n…[+{len(raw_body) - cap:,} chars; full body at {saved}]")
        return "\n".join(lines)

    # ---------------------------------------------------------------- MCP JSON-RPC dispatcher
    async def handle_jsonrpc(self, msg: dict, *, db_path: str | None = None) -> tuple[int, dict | None]:
        """Handle one MCP Streamable HTTP JSON-RPC message. Returns (http_status, response_dict_or_None)."""
        if "id" not in msg:
            return 202, None
        mid, method, params = msg["id"], msg.get("method"), msg.get("params") or {}
        if method == "initialize":
            instr = RECALL_PROMPT_NOTE + (f"\nRecordings SQLite DB path: {db_path}" if db_path else "")
            return 200, {
                "jsonrpc": "2.0", "id": mid,
                "result": {
                    "protocolVersion": params.get("protocolVersion") or PROTOCOL_VERSION,
                    "capabilities": {"tools": {}},
                    "serverInfo": {"name": "recall", "version": "1.0.0"},
                    "instructions": instr,
                },
            }
        if method == "ping":
            return 200, {"jsonrpc": "2.0", "id": mid, "result": {}}
        if method == "tools/list":
            return 200, {"jsonrpc": "2.0", "id": mid, "result": {"tools": tool_defs(db_path)}}
        if method == "tools/call":
            name = params.get("name")
            args = params.get("arguments") or {}
            if name == "query":
                text = await self.query(args.get("sql", ""), args.get("max_rows", QUERY_MAX_ROWS_DEFAULT))
            elif name == "request":
                text = await self.request(
                    args.get("method", "GET"),
                    args.get("url", ""),
                    args.get("headers"),
                    args.get("body"),
                    args.get("max_chars"),
                )
            else:
                text = f"error: unknown tool {name!r}; available: ['query', 'request']"
            return 200, {
                "jsonrpc": "2.0", "id": mid,
                "result": {
                    "content": [{"type": "text", "text": text}],
                    **({"isError": True} if text.startswith("error:") else {}),
                },
            }
        return 200, {"jsonrpc": "2.0", "id": mid, "error": {"code": -32601, "message": f"Method not found: {method}"}}
