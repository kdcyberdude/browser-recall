"""Unified full-fidelity Browser Recall capture store (SQLite).

Used by both the live extension bridge (`demo/bridge`) and the eval/training harness (`recall_agent`).
Phase 1: everything is stored unredacted — requests (full headers, cookies, bodies, responses, sizes),
user/agent DOM events (navigate, click with row context, input final values, submit, select), page HTML,
and the live cookie jar.

Shared filter: only document, frame/sub_frame, xhr, and fetch requests are stored (static assets skipped);
binary response bodies are stored as `<binary N bytes>` placeholders; text bodies up to 5 MB.
Deduplication: only repeated identical `source='user'` non-3xx GET requests fold into `count`/`last_t`.
Writes, redirects, and `source='agent'` rows are never folded.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import sqlite3
import sys
import threading
import time
from pathlib import Path
from urllib.parse import urlsplit

DEFAULT_PATH = Path(os.environ.get("BROWSER_RECALL_DB", Path.home() / ".local/share/browser-recall/capture.db"))
MAX_TEXT_BODY = 5_000_000

ALLOWED_KINDS = {"document", "sub_frame", "frame", "xhr", "fetch"}
STATIC_EXT_RE = re.compile(
    r"\.(js|mjs|cjs|css|map|png|jpe?g|gif|webp|svg|ico|bmp|avif|woff2?|ttf|eot|otf|mp4|webm|mp3|ogg|wav|m4s|m4v|m4a|m3u8|mpd|ts|wasm)(\?|$)",
    re.I,
)
BINARY_CT_RE = re.compile(
    r"^(image|video|audio|font)/|application/(octet-stream|pdf|wasm|zip|gzip|vnd\.yt-ump)",
    re.I,
)

SCHEMA = """
CREATE TABLE IF NOT EXISTS requests (
  id INTEGER PRIMARY KEY,
  t REAL NOT NULL,
  tab_id INTEGER,
  source TEXT DEFAULT 'user',
  task_id TEXT,
  origin TEXT,
  host TEXT,
  method TEXT,
  path TEXT,
  query_string TEXT,
  url TEXT,
  final_url TEXT,
  kind TEXT,
  tab_url TEXT,
  referer TEXT,
  req_headers TEXT,
  req_cookies TEXT,
  req_body TEXT,
  req_type TEXT,
  req_size INTEGER DEFAULT 0,
  status INTEGER,
  location TEXT,
  resp_headers TEXT,
  resp_type TEXT,
  resp_body TEXT,
  resp_size INTEGER DEFAULT 0,
  csrf_src TEXT,
  user_s REAL,
  fp TEXT,
  count INTEGER DEFAULT 1,
  last_t REAL
);
CREATE INDEX IF NOT EXISTS requests_origin_t ON requests(origin, t);
CREATE INDEX IF NOT EXISTS requests_host_t ON requests(host, t);
CREATE INDEX IF NOT EXISTS requests_task ON requests(task_id);
CREATE INDEX IF NOT EXISTS requests_fp ON requests(fp);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY,
  t REAL NOT NULL,
  tab_id INTEGER,
  source TEXT DEFAULT 'user',
  task_id TEXT,
  type TEXT,
  url TEXT,
  host TEXT,
  target TEXT,
  value TEXT,
  context TEXT
);
CREATE INDEX IF NOT EXISTS events_host_t ON events(host, t);
CREATE INDEX IF NOT EXISTS events_t ON events(t);

CREATE TABLE IF NOT EXISTS pages (
  id INTEGER PRIMARY KEY,
  t REAL NOT NULL,
  tab_id INTEGER,
  source TEXT DEFAULT 'user',
  task_id TEXT,
  url TEXT,
  host TEXT,
  title TEXT,
  html TEXT,
  html_size INTEGER DEFAULT 0,
  hash TEXT
);
CREATE INDEX IF NOT EXISTS pages_url_hash ON pages(url, hash);
CREATE INDEX IF NOT EXISTS pages_host_t ON pages(host, t);

CREATE TABLE IF NOT EXISTS cookies (
  domain TEXT,
  name TEXT,
  path TEXT,
  value TEXT,
  secure INTEGER,
  http_only INTEGER,
  same_site TEXT,
  expires REAL,
  host_only INTEGER,
  updated REAL,
  PRIMARY KEY (domain, name, path)
);

CREATE TABLE IF NOT EXISTS episodes (
  id INTEGER PRIMARY KEY,
  t REAL,
  task_id TEXT,
  origin TEXT,
  model TEXT,
  task TEXT,
  answer TEXT,
  error TEXT,
  stats TEXT,
  trajectory TEXT,
  cards TEXT
);
"""


def _j(v) -> str | None:
    if v is None:
        return None
    if isinstance(v, str):
        return v
    return json.dumps(v, ensure_ascii=False, default=str)


def normalize_kind(kind: str | None) -> str:
    k = (kind or "").lower().strip()
    if k == "sub_frame":
        return "frame"
    if k == "main_frame":
        return "document"
    if k == "xmlhttprequest":
        return "xhr"
    return k


def normalize_source(source: str | None) -> str:
    s = (source or "user").lower().strip()
    return "user" if s in ("", "browse", "user") else s


def should_record(url: str, kind: str | None) -> bool:
    u = urlsplit(url or "")
    if u.scheme not in ("http", "https"):
        return False
    k = normalize_kind(kind)
    if k and k not in ALLOWED_KINDS:
        return False
    if STATIC_EXT_RE.search(u.path or ""):
        return False
    return True


def clean_body(body: str | bytes | None, ctype: str | None) -> tuple[str, int]:
    if body is None:
        return "", 0
    if isinstance(body, bytes):
        n = len(body)
        if BINARY_CT_RE.search(ctype or ""):
            return f"<binary {n} bytes>", n
        text = body.decode("utf-8", "replace")
    else:
        text = str(body)
        n = len(text)
        if n and BINARY_CT_RE.search(ctype or ""):
            return f"<binary {n} bytes>", n
    if len(text) > MAX_TEXT_BODY:
        return text[:MAX_TEXT_BODY], len(text)
    return text, len(text)


class Store:
    def __init__(self, path: Path | str = DEFAULT_PATH, *, journal_mode: str = "WAL", file_mode: int = 0o600):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        new = not self.path.exists()
        self.db = sqlite3.connect(self.path, check_same_thread=False, isolation_level=None)
        self.lock = threading.Lock()
        self.db.execute("PRAGMA busy_timeout = 5000")
        self.db.execute(f"PRAGMA journal_mode = {journal_mode}")
        self.db.executescript(SCHEMA)
        self._migrate()
        if new:
            try:
                os.chmod(self.path, file_mode)
            except OSError:
                pass

    def _migrate(self):
        """Ensure upgraded columns exist on an older DB file."""
        req_cols = {r[1] for r in self.db.execute("PRAGMA table_info(requests)")}
        added_path = False
        for name, ddl in (
            ("tab_id", "INTEGER"),
            ("path", "TEXT"),
            ("query_string", "TEXT"),
            ("final_url", "TEXT"),
            ("req_type", "TEXT"),
            ("req_size", "INTEGER DEFAULT 0"),
            ("resp_size", "INTEGER DEFAULT 0"),
            ("fp", "TEXT"),
            ("count", "INTEGER DEFAULT 1"),
            ("last_t", "REAL"),
        ):
            if name not in req_cols:
                self.db.execute(f"ALTER TABLE requests ADD COLUMN {name} {ddl}")
                if name in ("path", "query_string"):
                    added_path = True
        self.db.execute("CREATE INDEX IF NOT EXISTS requests_host_path ON requests(host, path)")
        self.db.execute("CREATE INDEX IF NOT EXISTS requests_last_t ON requests(last_t)")
        self.db.execute("CREATE INDEX IF NOT EXISTS requests_host_last_t ON requests(host, last_t)")
        if self.db.execute("SELECT 1 FROM requests WHERE last_t IS NULL LIMIT 1").fetchone():
            self.db.execute("UPDATE requests SET last_t = t WHERE last_t IS NULL")
        if added_path:
            rows = self.db.execute("SELECT id, url FROM requests WHERE path IS NULL").fetchall()
            if rows:
                updates = []
                for rid, url in rows:
                    u = urlsplit(url or "")
                    updates.append((u.path or "/", u.query or "", rid))
                self.db.executemany("UPDATE requests SET path = ?, query_string = ? WHERE id = ?", updates)
        pg_cols = {r[1] for r in self.db.execute("PRAGMA table_info(pages)")}
        for name, ddl in (
            ("tab_id", "INTEGER"),
            ("source", "TEXT DEFAULT 'user'"),
            ("task_id", "TEXT"),
            ("host", "TEXT"),
            ("html_size", "INTEGER DEFAULT 0"),
            ("hash", "TEXT"),
        ):
            if name not in pg_cols:
                self.db.execute(f"ALTER TABLE pages ADD COLUMN {name} {ddl}")

    def close(self):
        with self.lock:
            self.db.close()

    # ---------------------------------------------------------------- writes
    def requests(self, items: list[dict], source: str = "user", task_id: str | None = None) -> list[int]:
        """Store request rows; returns the row IDs (inserted or folded) in order."""
        ids: list[int] = []
        with self.lock:
            for e in items:
                url = e.get("url") or ""
                kind = normalize_kind(e.get("kind")) or "fetch"
                if not should_record(url, kind):
                    continue
                u = urlsplit(url)
                t = float(e.get("t") or time.time())
                src = normalize_source(e.get("source") or source)
                tid = e.get("task_id") if e.get("task_id") is not None else task_id
                method = (e.get("method") or "GET").upper()
                h = {str(k).lower(): v for k, v in (e.get("headers") or e.get("req_headers") or {}).items()}
                rh = {str(k).lower(): v for k, v in (e.get("resp_headers") or {}).items()}
                req_type = e.get("req_type") or h.get("content-type") or ""
                resp_type = e.get("resp_type") or rh.get("content-type") or ""
                req_cookies = e.get("req_cookies") or h.get("cookie") or ""
                req_body, req_size = clean_body(e.get("body") if "body" in e else e.get("req_body"), req_type)
                resp_body, resp_size = clean_body(e.get("resp") if "resp" in e else e.get("resp_body"), resp_type)
                status = int(e["status"]) if e.get("status") is not None else None
                location = e.get("location") or rh.get("location") or ""
                final_url = e.get("final_url") or url
                tab_url = e.get("tab_url") or ""
                referer = e.get("referer") or h.get("referer") or ""
                tab_id = e.get("tab_id")

                # Fold ONLY repeated identical user non-3xx GETs. Never fold writes, redirects, or agent rows.
                can_fold = src == "user" and method == "GET" and not (status and 300 <= status < 400)
                fp = None
                if can_fold:
                    resp_hash = hashlib.sha1(resp_body.encode("utf-8", "replace")).hexdigest()
                    fp = hashlib.sha1(
                        "\x1f".join(
                            str(x) for x in (src, tid, method, url, req_body, status, location, tab_url, resp_hash)
                        ).encode("utf-8", "replace")
                    ).hexdigest()
                    dup = self.db.execute("SELECT id FROM requests WHERE fp = ?", (fp,)).fetchone()
                    if dup:
                        self.db.execute(
                            "UPDATE requests SET count = count + 1, last_t = MAX(COALESCE(last_t, t), ?) WHERE id = ?",
                            (t, dup[0]),
                        )
                        ids.append(dup[0])
                        continue

                cur = self.db.execute(
                    "INSERT INTO requests (t, tab_id, source, task_id, origin, host, method, path, query_string, url, final_url, kind, "
                    "tab_url, referer, req_headers, req_cookies, req_body, req_type, req_size, status, location, "
                    "resp_headers, resp_type, resp_body, resp_size, csrf_src, user_s, fp, count, last_t) "
                    "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    (
                        t, tab_id, src, tid, f"{u.scheme}://{u.netloc}", u.netloc, method, u.path or "/", u.query or "", url, final_url, kind,
                        tab_url, referer, _j(h), req_cookies, req_body, req_type, req_size, status, location,
                        _j(rh), resp_type, resp_body, resp_size, _j(e.get("csrf_src")), e.get("user_s"), fp, 1, t,
                    ),
                )
                ids.append(cur.lastrowid)
        return ids

    def events(self, items: list[dict], source: str = "user", task_id: str | None = None) -> int:
        rows = []
        for e in items:
            url = e.get("url") or ""
            u = urlsplit(url)
            if u.scheme not in ("http", "https"):
                continue
            rows.append((
                float(e.get("t") or time.time()),
                e.get("tab_id"),
                normalize_source(e.get("source") or source),
                e.get("task_id") if e.get("task_id") is not None else task_id,
                (e.get("type") or "").lower(),
                url,
                u.netloc,
                (e.get("target") or "")[:500],
                (e.get("value") or "")[:4000],
                _j(e.get("context") or e.get("detail")),
            ))
        if rows:
            with self.lock:
                self.db.executemany(
                    "INSERT INTO events (t, tab_id, source, task_id, type, url, host, target, value, context) "
                    "VALUES (?,?,?,?,?,?,?,?,?,?)",
                    rows,
                )
        return len(rows)

    def cookies(self, items: list[dict]):
        now = time.time()
        rows = [
            (
                c.get("domain") or "",
                c.get("name"),
                c.get("path") or "/",
                c.get("value") or "",
                int(bool(c.get("secure"))),
                int(bool(c.get("httpOnly") if "httpOnly" in c else c.get("http_only"))),
                c.get("sameSite") if "sameSite" in c else c.get("same_site"),
                c.get("expirationDate") if "expirationDate" in c else c.get("expires"),
                int(bool(c.get("hostOnly") if "hostOnly" in c else c.get("host_only"))),
                now,
            )
            for c in items
            if c.get("name") is not None
        ]
        if rows:
            with self.lock:
                self.db.executemany("INSERT OR REPLACE INTO cookies VALUES (?,?,?,?,?,?,?,?,?,?)", rows)

    def delete_cookie(self, domain: str, name: str, path: str = "/"):
        with self.lock:
            self.db.execute("DELETE FROM cookies WHERE domain = ? AND name = ? AND path = ?", (domain, name, path))

    def page(
        self,
        url: str,
        html: str,
        title: str | None = None,
        t: float | None = None,
        *,
        tab_id: int | None = None,
        source: str = "user",
        task_id: str | None = None,
    ):
        u = urlsplit(url or "")
        if u.scheme not in ("http", "https") or not html:
            return
        html_clean, html_size = clean_body(html, "text/html")
        h = hashlib.sha1(html_clean.encode("utf-8", "replace")).hexdigest()
        ts = t or time.time()
        with self.lock:
            # Backfill the most recent matching document request if MV3 webRequest had no response body
            doc = self.db.execute(
                "SELECT id FROM requests WHERE kind = 'document' AND url = ? AND resp_size = 0 AND ABS(t - ?) < 15 "
                "ORDER BY t DESC LIMIT 1",
                (url, ts),
            ).fetchone()
            if doc:
                self.db.execute(
                    "UPDATE requests SET resp_body = ?, resp_size = ?, resp_type = CASE WHEN resp_type='' THEN 'text/html' ELSE resp_type END WHERE id = ?",
                    (html_clean, html_size, doc[0]),
                )
            if self.db.execute("SELECT 1 FROM pages WHERE url = ? AND hash = ? LIMIT 1", (url, h)).fetchone():
                return
            self.db.execute(
                "INSERT INTO pages (t, tab_id, source, task_id, url, host, title, html, html_size, hash) "
                "VALUES (?,?,?,?,?,?,?,?,?,?)",
                (ts, tab_id, normalize_source(source), task_id, url, u.netloc, title or "", html_clean, html_size, h),
            )

    def episode(self, task_id: str | None, origin: str, model: str, ep: dict):
        with self.lock:
            self.db.execute(
                "INSERT INTO episodes (t, task_id, origin, model, task, answer, error, stats, trajectory, cards) "
                "VALUES (?,?,?,?,?,?,?,?,?,?)",
                (
                    time.time(), task_id, origin, model, ep.get("task"), ep.get("answer"), ep.get("error"),
                    _j(ep.get("stats")), _j(ep.get("trajectory")), _j(ep.get("cards")),
                ),
            )

    def ingest(self, items: list[dict]) -> int:
        """A batch from the extension: [{item: 'request'|'event'|'cookies'|'cookie_del'|'page', ...}]."""
        reqs, evs, pgs = [], [], []
        for it in items:
            k = it.get("item")
            if k == "cookies":
                self.cookies(it.get("cookies") or [])
            elif k == "cookie_del":
                self.delete_cookie(it.get("domain") or "", it.get("name") or "", it.get("path") or "/")
            elif k == "page":
                pgs.append(it)
            elif k == "event":
                evs.append(it)
            else:
                reqs.append(it)
        n = 0
        if reqs:
            n += len(self.requests(reqs))
        # Process pages AFTER requests so document requests in the same batch get backfilled with HTML/resp_size
        for it in pgs:
            self.page(
                it.get("url") or "",
                it.get("html") or "",
                it.get("title"),
                it.get("t"),
                tab_id=it.get("tab_id"),
                source=it.get("source") or "user",
                task_id=it.get("task_id"),
            )
        if evs:
            n += self.events(evs)
        return n

    def copy_for_eval(self, dest: Path, *, relabel_user: bool = False, drop_episodes: bool = True) -> "Store":
        """Create an isolated DELETE-journal copy (readable by sandboxed bash uid)."""
        dest.parent.mkdir(parents=True, exist_ok=True)
        with self.lock:
            self.db.execute("PRAGMA wal_checkpoint(TRUNCATE)")
            out = Store(dest, journal_mode="DELETE", file_mode=0o644)
            self.db.backup(out.db)
        with out.lock:
            out.db.execute("PRAGMA journal_mode = DELETE")
            if drop_episodes:
                out.db.execute("DELETE FROM episodes")
            if relabel_user:
                out.db.execute("UPDATE requests SET source = 'user', task_id = NULL")
                out.db.execute("UPDATE events SET source = 'user', task_id = NULL")
                out.db.execute("UPDATE pages SET source = 'user', task_id = NULL")
            try:
                os.chmod(dest, 0o644)
            except OSError:
                pass
        return out

    # ---------------------------------------------------------------- reads & history UI
    def stats(self) -> dict:
        with self.lock:
            q = lambda s: self.db.execute(s).fetchone()[0]
            return {
                "path": str(self.path),
                "bytes": sum(p.stat().st_size for p in (self.path, Path(str(self.path) + "-wal")) if p.exists()),
                "requests": q("SELECT COUNT(*) FROM requests"),
                "events": q("SELECT COUNT(*) FROM events"),
                "pages": q("SELECT COUNT(*) FROM pages"),
                "cookies": q("SELECT COUNT(*) FROM cookies"),
                "hosts": q("SELECT COUNT(DISTINCT host) FROM requests"),
                "episodes": q("SELECT COUNT(*) FROM episodes"),
            }

    def domains(self, search: str = "") -> list[dict]:
        """Per-host summary for the extension History & Debug Explorer."""
        pat = f"%{search.strip().lower()}%" if search.strip() else "%"
        with self.lock:
            rows = self.db.execute(
                """
                WITH all_hosts AS (
                  SELECT host FROM requests WHERE host IS NOT NULL AND host != ''
                  UNION SELECT host FROM events WHERE host IS NOT NULL AND host != ''
                  UNION SELECT host FROM pages WHERE host IS NOT NULL AND host != ''
                ),
                r_agg AS (
                  SELECT host, COUNT(*) AS reqs,
                         SUM(CASE WHEN kind='document' THEN 1 ELSE 0 END) AS doc_reqs,
                         SUM(COALESCE(req_size,0) + COALESCE(resp_size,0)) AS bytes,
                         MAX(COALESCE(last_t, t)) AS last_t
                  FROM requests GROUP BY host
                ),
                e_agg AS (
                  SELECT host, COUNT(*) AS evs,
                         SUM(CASE WHEN type='navigate' THEN 1 ELSE 0 END) AS visits,
                         MAX(t) AS last_t
                  FROM events GROUP BY host
                ),
                p_agg AS (
                  SELECT host, COUNT(*) AS pgs, MAX(t) AS last_t FROM pages GROUP BY host
                )
                SELECT h.host,
                       COALESCE(e.visits, 0) + CASE WHEN COALESCE(e.visits,0)=0 THEN COALESCE(r.doc_reqs,0) ELSE 0 END AS visits,
                       COALESCE(r.reqs, 0) AS requests,
                       COALESCE(e.evs, 0) AS events,
                       COALESCE(p.pgs, 0) AS pages,
                       COALESCE(r.bytes, 0) AS bytes,
                       MAX(COALESCE(r.last_t,0), COALESCE(e.last_t,0), COALESCE(p.last_t,0)) AS last_t
                FROM all_hosts h
                LEFT JOIN r_agg r ON r.host = h.host
                LEFT JOIN e_agg e ON e.host = h.host
                LEFT JOIN p_agg p ON p.host = h.host
                WHERE LOWER(h.host) LIKE ?
                ORDER BY last_t DESC
                LIMIT 200
                """,
                (pat,),
            ).fetchall()
            cookie_rows = self.db.execute("SELECT domain, COUNT(*) FROM cookies GROUP BY domain").fetchall()
        ck_by_dom = [(d.lstrip(".").lower(), c) for d, c in cookie_rows]
        out = []
        for host, visits, reqs, evs, pgs, nbytes, last_t in rows:
            hl = host.split(":")[0].lower()
            ck = sum(c for d, c in ck_by_dom if hl == d or hl.endswith("." + d))
            out.append({
                "host": host, "visits": visits, "requests": reqs, "events": evs,
                "pages": pgs, "cookies": ck, "bytes": nbytes, "last_t": last_t,
            })
        return out

    def domain_requests(self, host: str, search: str = "", limit: int = 100, offset: int = 0) -> list[dict]:
        pat = f"%{search.strip().lower()}%" if search.strip() else "%"
        with self.lock:
            cur = self.db.execute(
                "SELECT id, t, last_t, count, source, host, method, path, url, final_url, kind, status, req_type, req_size, "
                "resp_type, resp_size, location, tab_id FROM requests "
                "WHERE host = ? AND (LOWER(url) LIKE ? OR LOWER(method) LIKE ? OR CAST(status AS TEXT) LIKE ?) "
                "ORDER BY COALESCE(last_t, t) DESC LIMIT ? OFFSET ?",
                (host, pat, pat, pat, limit, offset),
            )
            cols = [c[0] for c in cur.description]
            return [dict(zip(cols, r)) for r in cur.fetchall()]

    def timeline(
        self,
        *,
        search: str = "",
        host: str = "",
        since: float = 0.0,
        order: str = "desc",
        req_limit: int = 60,
        req_offset: int = 0,
        event_limit: int = 60,
        event_offset: int = 0,
    ) -> dict:
        """Paginated chronological requests and DOM events across all hosts (or filtered by host/time/search)."""
        q = search.strip().lower()
        pat = f"%{q}%" if q else ""
        sql_dir = "ASC" if str(order).lower() == "asc" else "DESC"
        rlim = max(0, int(req_limit))
        roff = max(0, int(req_offset))
        elim = max(0, int(event_limit))
        eoff = max(0, int(event_offset))

        req_where = ["1=1"]
        req_params: list = []
        if host:
            req_where.append("host = ?")
            req_params.append(host)
        if since and since > 0:
            req_where.append("last_t >= ?")
            req_params.append(float(since))
        if pat:
            req_where.append(
                "(LOWER(url) LIKE ? OR LOWER(COALESCE(host, '')) LIKE ? OR LOWER(COALESCE(method, '')) LIKE ? "
                "OR CAST(COALESCE(status, '') AS TEXT) LIKE ? OR LOWER(COALESCE(resp_type, '')) LIKE ?)"
            )
            req_params.extend([pat, pat, pat, pat, pat])
        req_params.extend([rlim + 1, roff])

        ev_where = ["1=1"]
        ev_params: list = []
        if host:
            ev_where.append("host = ?")
            ev_params.append(host)
        if since and since > 0:
            ev_where.append("t >= ?")
            ev_params.append(float(since))
        if pat:
            ev_where.append(
                "(LOWER(COALESCE(url, '')) LIKE ? OR LOWER(COALESCE(host, '')) LIKE ? OR LOWER(COALESCE(type, '')) LIKE ? "
                "OR LOWER(COALESCE(target, '')) LIKE ? OR LOWER(COALESCE(value, '')) LIKE ?)"
            )
            ev_params.extend([pat, pat, pat, pat, pat])
        ev_params.extend([elim + 1, eoff])

        requests_out: list[dict] = []
        events_out: list[dict] = []
        has_more_requests = False
        has_more_events = False
        with self.lock:
            if rlim > 0:
                rcur = self.db.execute(
                    "SELECT id, t, last_t, count, source, host, method, path, url, final_url, kind, status, req_type, req_size, "
                    "resp_type, resp_size, location, tab_id FROM requests "
                    f"WHERE {' AND '.join(req_where)} "
                    f"ORDER BY last_t {sql_dir}, id {sql_dir} LIMIT ? OFFSET ?",
                    req_params,
                )
                rcols = [c[0] for c in rcur.description]
                rrows = rcur.fetchall()
                has_more_requests = len(rrows) > rlim
                requests_out = [dict(zip(rcols, r)) for r in rrows[:rlim]]

            if elim > 0:
                ecur = self.db.execute(
                    "SELECT id, t, tab_id, source, type, host, url, target, value, context FROM events "
                    f"WHERE {' AND '.join(ev_where)} "
                    f"ORDER BY t {sql_dir}, id {sql_dir} LIMIT ? OFFSET ?",
                    ev_params,
                )
                ecols = [c[0] for c in ecur.description]
                erows = ecur.fetchall()
                has_more_events = len(erows) > elim
                for r in erows[:elim]:
                    d = dict(zip(ecols, r))
                    if d.get("context"):
                        try:
                            d["context"] = json.loads(d["context"])
                        except Exception:
                            pass
                    events_out.append(d)
        return {
            "requests": requests_out,
            "events": events_out,
            "has_more_requests": has_more_requests,
            "has_more_events": has_more_events,
            "has_more": has_more_requests or has_more_events,
        }

    def request_detail(self, req_id: int) -> dict | None:
        with self.lock:
            cur = self.db.execute("SELECT * FROM requests WHERE id = ?", (req_id,))
            row = cur.fetchone()
            if not row:
                return None
            d = dict(zip([c[0] for c in cur.description], row))
        for k in ("req_headers", "resp_headers", "csrf_src"):
            if d.get(k):
                try:
                    d[k] = json.loads(d[k])
                except Exception:
                    pass
        return d

    def domain_events(self, host: str, limit: int = 150, offset: int = 0) -> list[dict]:
        with self.lock:
            cur = self.db.execute(
                "SELECT id, t, tab_id, source, type, host, url, target, value, context FROM events "
                "WHERE host = ? ORDER BY t DESC LIMIT ? OFFSET ?",
                (host, limit, offset),
            )
            cols = [c[0] for c in cur.description]
            out = []
            for r in cur.fetchall():
                d = dict(zip(cols, r))
                if d.get("context"):
                    try:
                        d["context"] = json.loads(d["context"])
                    except Exception:
                        pass
                out.append(d)
            return out

    def domain_cookies(self, host: str) -> list[dict]:
        hl = host.split(":")[0].lower()
        with self.lock:
            cur = self.db.execute("SELECT domain, name, path, value, secure, http_only, same_site, expires, updated FROM cookies ORDER BY domain, name")
            cols = [c[0] for c in cur.description]
            out = []
            for r in cur.fetchall():
                d = dict(zip(cols, r))
                dom = (d["domain"] or "").lstrip(".").lower()
                if hl == dom or hl.endswith("." + dom):
                    out.append(d)
            return out

    def all_cookies(self, host: str = "", search: str = "", limit: int = 500) -> list[dict]:
        q = search.strip().lower()
        if host:
            out = self.domain_cookies(host)
            if q:
                out = [
                    c for c in out
                    if q in (c.get("name") or "").lower()
                    or q in (c.get("domain") or "").lower()
                    or q in (c.get("value") or "").lower()
                ]
            return out[:limit]
        pat = f"%{q}%" if q else "%"
        with self.lock:
            cur = self.db.execute(
                "SELECT domain, name, path, value, secure, http_only, same_site, expires, updated FROM cookies "
                "WHERE LOWER(COALESCE(domain, '')) LIKE ? OR LOWER(COALESCE(name, '')) LIKE ? OR LOWER(COALESCE(value, '')) LIKE ? "
                "ORDER BY COALESCE(updated, 0) DESC, domain, name LIMIT ?",
                (pat, pat, pat, int(limit)),
            )
            cols = [c[0] for c in cur.description]
            return [dict(zip(cols, r)) for r in cur.fetchall()]

    def clear(self, host: str | None = None):
        with self.lock:
            if host:
                self.db.execute("DELETE FROM requests WHERE host = ?", (host,))
                self.db.execute("DELETE FROM events WHERE host = ?", (host,))
                self.db.execute("DELETE FROM pages WHERE host = ?", (host,))
                hl = host.split(":")[0].lower()
                self.db.execute("DELETE FROM cookies WHERE LOWER(LTRIM(domain, '.')) = ?", (hl,))
            else:
                for tbl in ("requests", "events", "pages", "cookies", "episodes"):
                    self.db.execute(f"DELETE FROM {tbl}")
                self.db.execute("VACUUM")

    def export(self, out, since: float = 0, origin: str | None = None) -> int:
        with self.lock:
            cur = self.db.execute(
                "SELECT * FROM requests WHERE t >= ?" + (" AND origin = ?" if origin else "") + " ORDER BY t",
                (since, origin) if origin else (since,),
            )
            cols = [c[0] for c in cur.description]
            rows = cur.fetchall()
        n = 0
        for row in rows:
            d = dict(zip(cols, row))
            for k in ("req_headers", "resp_headers", "csrf_src"):
                if d.get(k):
                    try:
                        d[k] = json.loads(d[k])
                    except Exception:
                        pass
            out.write(json.dumps(d, ensure_ascii=False) + "\n")
            n += 1
        return n


if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else "stats"
    s = Store()
    if cmd == "stats":
        print(json.dumps(s.stats(), indent=2))
    elif cmd == "clear":
        s.clear(sys.argv[2] if len(sys.argv) > 2 else None)
        print("cleared")
    elif cmd == "export":
        args = sys.argv[2:]
        dest = args[0] if args and not args[0].startswith("--") else "-"
        opt = lambda f: args[args.index(f) + 1] if f in args else None
        with (sys.stdout if dest == "-" else open(dest, "w")) as f:
            n = s.export(f, float(opt("--since") or 0), opt("--origin"))
        print(f"exported {n} requests", file=sys.stderr)
    else:
        sys.exit("usage: recall_store.py [stats | clear [HOST] | export OUT.jsonl [--since EPOCH] [--origin ORIGIN]]")
