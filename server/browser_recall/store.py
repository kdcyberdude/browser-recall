"""Unified full-fidelity Browser Recall capture store (SQLite).

Used by both the Recall Server (`server/`) and Halo's eval/training harness (`recall_agent`).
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
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import urlsplit

DEFAULT_PATH = Path(os.environ.get("BROWSER_RECALL_DB", Path.home() / ".local/share/browser-recall/capture.db"))
MAX_TEXT_BODY = 5_000_000
MAX_USER_HTML_BODY = int(os.environ.get("BROWSER_RECALL_MAX_HTML", "524288"))
DEFAULT_MAX_PER_URL = int(os.environ.get("BROWSER_RECALL_MAX_PER_URL", "15"))
DEFAULT_MAX_PER_PATH = int(os.environ.get("BROWSER_RECALL_MAX_PER_PATH", "40"))
DEFAULT_MAX_PAGES_PER_URL = int(os.environ.get("BROWSER_RECALL_MAX_PAGES_PER_URL", "3"))
DEFAULT_MAX_DB_MB = int(os.environ.get("BROWSER_RECALL_MAX_MB", "500"))
AUTO_MAINTAIN_WRITES = 1000
KEEP_NOISE = os.environ.get("BROWSER_RECALL_KEEP_NOISE", "").lower() in ("1", "true", "yes")
KEEP_ALL_HEADERS = os.environ.get("BROWSER_RECALL_KEEP_ALL_HEADERS", "").lower() in ("1", "true", "yes")

ALLOWED_KINDS = {"document", "sub_frame", "frame", "xhr", "fetch"}
STATIC_EXT_RE = re.compile(
    r"\.(js|mjs|cjs|css|map|png|jpe?g|gif|webp|svg|ico|cur|bmp|avif|tiff?|woff2?|ttf|eot|otf|mp4|webm|mp3|ogg|wav|m4s|m4v|m4a|m4b|aac|fmp4|flac|opus|m3u8|mpd|ts|vtt|srt|wasm|br|gz)(\?|$)",
    re.I,
)
BINARY_CT_RE = re.compile(
    r"^(image|video|audio|font)/|application/(octet-stream|pdf|wasm|zip|gzip|vnd\.yt-ump)",
    re.I,
)
SKIP_USER_RESP_CT_RE = re.compile(
    r"^(video|audio|font|image)/|application/(x-mpegurl|vnd\.apple\.mpegurl|dash\+xml|vnd\.yt-ump|wasm|javascript|x-javascript)|text/(javascript|css|vtt)",
    re.I,
)
# Pure ad, analytics, telemetry, anti-bot WAF/CAPTCHA, connectivity-ping, and media-CDN hosts skipped for user traffic
NOISE_HOST_RE = re.compile(
    r"(?:^|\.)("
    r"doubleclick\.net|googlesyndication\.com|googleadservices\.com|adservice\.google\.[a-z.]+|"
    r"adnxs\.com|adsrvr\.org|criteo\.com|outbrain\.com|taboola\.com|amazon-adsystem\.com|"
    r"pubmatic\.com|rubiconproject\.com|openx\.net|casalemedia\.com|moatads\.com|ads-twitter\.com|"
    r"google-analytics\.com|googletagmanager\.com|sentry\.io|browser-intake-datadoghq\.[a-z.]+|"
    r"segment\.io|segment\.com|mixpanel\.com|amplitude\.com|clarity\.ms|hotjar\.com|fullstory\.com|"
    r"heap-api\.com|plausible\.io|posthog\.com|newrelic\.com|nr-data\.net|bugsnag\.com|rollbar\.com|"
    r"logrocket\.com|events\.launchdarkly\.com|analytics\.tiktok\.com|"
    r"awswaf\.com|challenges\.cloudflare\.com|hcaptcha\.com|"
    r"waa-pa\.clients6\.google\.com|signaler-pa\.clients6\.google\.com|espresso-pa\.clients6\.google\.com|"
    r"feedback-pa\.clients6\.google\.com|speechs3proto2-pa\.clients6\.google\.com|ogads-pa\.clients6\.google\.com|"
    r"icanhazip\.com|one\.one\.one\.one|connectivitycheck\.gstatic\.com|clients3\.google\.com|"
    r"video\.twimg\.com|pbs\.twimg\.com|abs\.twimg\.com|static\.cdninstagram\.com|googlevideo\.com"
    r")$",
    re.I,
)
# Known beacon, heartbeat, bot-check, and long-poll noise paths on otherwise useful hosts
NOISE_PATH_RE = re.compile(
    r"(?:/generate_204|/gen_204|/client_204|/rotatecookies|/jserror|/csp-?report|/report-csp|"
    r"/web-?vitals|/vitals|/youtubei/v1/(?:player/heartbeat|log_event|att/log)|"
    r"/api/stats/(?:watchtime|qoe|playback|atr)|/ptracking|/pcs/activeview|"
    r"/recaptcha/(?:api2|enterprise)/(?:clr|reload)|"
    r"/1\.1/live_pipeline/update_subscriptions|"
    r"/punctual/multi-watch/channel|/punctual/v1/(?:refreshcreds|chooseserver)|"
    r"/document/d/[^/]+/hib)$",
    re.I,
)
NOISE_204_PATH_RE = re.compile(
    r"/(?:analytics|telemetry|beacon|log|logs|logging|metrics|events|collect|track|jserror|heartbeat|ping|vitals)(?:/|$)",
    re.I,
)
# Boilerplate headers stripped from user rows (cookie is already stored in req_cookies; CSP/report-to are multi-KB noise)
DROP_REQ_HEADERS = frozenset({
    "cookie", "user-agent", "accept-encoding", "accept-language", "connection",
    "content-length", "host", "dnt", "pragma", "cache-control", "te", "priority",
    "upgrade-insecure-requests",
})
DROP_RESP_HEADERS = frozenset({
    "content-security-policy", "content-security-policy-report-only", "report-to",
    "reporting-endpoints", "nel", "permissions-policy", "feature-policy", "expect-ct",
    "alt-svc", "server-timing", "strict-transport-security", "cross-origin-opener-policy",
    "cross-origin-embedder-policy", "cross-origin-resource-policy", "x-content-type-options",
    "x-frame-options", "x-xss-protection", "x-permitted-cross-domain-policies",
    "origin-agent-cluster", "document-policy", "accept-ch", "critical-ch", "vary", "p3p",
    "timing-allow-origin", "date", "expires", "via", "x-served-by", "x-cache", "x-cache-hits",
    "x-timer", "cf-ray", "cf-cache-status", "x-amz-cf-id", "x-amz-cf-pop",
    "x-fb-debug", "x-fb-connection-quality", "x-fb-trip-id", "x-powered-by",
})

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


def is_api_path(path: str | None) -> bool:
    path_low = (path or "").lower()
    return "/api/" in path_low or path_low.startswith("/api") or "/graphql" in path_low


def should_record(url: str, kind: str | None, method: str | None = None, *, source: str = "user") -> bool:
    u = urlsplit(url or "")
    if u.scheme not in ("http", "https"):
        return False
    src = normalize_source(source)
    if src == "user" and (method or "").upper() == "OPTIONS":
        return False
    api = is_api_path(u.path)
    k = normalize_kind(kind)
    if k and k not in ALLOWED_KINDS and not (k == "image" and api):
        return False
    if not api and STATIC_EXT_RE.search(u.path or ""):
        return False
    if src == "user" and not KEEP_NOISE:
        host = (u.hostname or "").lower()
        if host and NOISE_HOST_RE.search(host):
            return False
        if NOISE_PATH_RE.search(u.path or ""):
            return False
    return True


def should_skip_user_response(url: str, method: str | None, resp_type: str | None, status: int | None = None) -> bool:
    """Skip pure media/static or 204 telemetry beacon responses for user traffic (never skips agent or API paths)."""
    m = (method or "GET").upper()
    if m == "OPTIONS":
        return True
    u = urlsplit(url or "")
    if not KEEP_NOISE and status == 204 and NOISE_204_PATH_RE.search(u.path or ""):
        return True
    if m not in ("GET", "HEAD") or not resp_type:
        return False
    if is_api_path(u.path):
        return False
    return bool(SKIP_USER_RESP_CT_RE.search(resp_type))


def clean_req_headers(h: dict[str, str]) -> dict[str, str]:
    """Strip duplicate `cookie` (stored in `req_cookies`), HTTP/2 pseudo-headers, and browser boilerplate."""
    if KEEP_ALL_HEADERS:
        return h
    return {
        k: v for k, v in h.items()
        if k and not k.startswith((":", "sec-ch-", "sec-fetch-")) and k not in DROP_REQ_HEADERS
    }


def clean_resp_headers(rh: dict[str, str]) -> dict[str, str]:
    """Strip multi-KB security/CDN/reporting headers while keeping auth, content-type, redirect, and app headers."""
    if KEEP_ALL_HEADERS:
        return rh
    return {k: v for k, v in rh.items() if k and not k.startswith(":") and k not in DROP_RESP_HEADERS}


def clean_body(body: str | bytes | None, ctype: str | None, *, max_chars: int = MAX_TEXT_BODY) -> tuple[str, int]:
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
    if len(text) > max_chars:
        return text[:max_chars], len(text)
    return text, len(text)


class Store:
    def __init__(
        self,
        path: Path | str = DEFAULT_PATH,
        *,
        journal_mode: str = "WAL",
        file_mode: int = 0o600,
        max_per_url: int | None = None,
        max_per_path: int | None = None,
        max_pages_per_url: int | None = None,
        max_db_mb: int | None = None,
    ):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        new = not self.path.exists()
        self._journal_mode = journal_mode.upper()
        self.max_per_url = DEFAULT_MAX_PER_URL if max_per_url is None else int(max_per_url)
        self.max_per_path = DEFAULT_MAX_PER_PATH if max_per_path is None else int(max_per_path)
        self.max_pages_per_url = DEFAULT_MAX_PAGES_PER_URL if max_pages_per_url is None else int(max_pages_per_url)
        self.max_db_mb = DEFAULT_MAX_DB_MB if max_db_mb is None else int(max_db_mb)
        self._writes_since_maint = 0
        self.db = sqlite3.connect(self.path, check_same_thread=False, isolation_level=None)
        self.lock = threading.Lock()
        self._ro_local = threading.local()
        self._ro_conns: list[sqlite3.Connection] = []
        self._ro_lock = threading.Lock()
        self.db.execute("PRAGMA busy_timeout = 5000")
        if new:
            self.db.execute("PRAGMA auto_vacuum = INCREMENTAL")
        self.db.execute(f"PRAGMA journal_mode = {journal_mode}")
        if self._journal_mode == "WAL":
            self.db.execute("PRAGMA synchronous = NORMAL")
            self.db.execute("PRAGMA wal_autocheckpoint = 1000")
        self.db.executescript(SCHEMA)
        self._migrate()
        if new:
            try:
                os.chmod(self.path, file_mode)
            except OSError:
                pass

    @contextmanager
    def _reader(self):
        """Yield a read connection; in WAL mode uses a dedicated thread-local read-only connection so
        reads run concurrently without blocking CDP writes on `self.lock`."""
        if self._journal_mode == "WAL" and str(self.path) != ":memory:" and self.path.exists():
            conn = getattr(self._ro_local, "conn", None)
            if conn is None:
                conn = sqlite3.connect(f"file:{self.path}?mode=ro", uri=True, isolation_level=None)
                conn.execute("PRAGMA busy_timeout = 5000")
                conn.execute("PRAGMA query_only = ON")
                self._ro_local.conn = conn
                with self._ro_lock:
                    self._ro_conns.append(conn)
            yield conn
            return
        with self.lock:
            yield self.db

    def _migrate(self):
        """Ensure upgraded columns and covering indexes exist on an older DB file."""
        req_cols = {r[1] for r in self.db.execute("PRAGMA table_info(requests)")}
        for name, ddl in (
            ("tab_id", "INTEGER"),
            ("source", "TEXT DEFAULT 'user'"),
            ("path", "TEXT"),
            ("query_string", "TEXT"),
            ("final_url", "TEXT"),
            ("kind", "TEXT"),
            ("req_type", "TEXT"),
            ("req_size", "INTEGER DEFAULT 0"),
            ("resp_size", "INTEGER DEFAULT 0"),
            ("fp", "TEXT"),
            ("count", "INTEGER DEFAULT 1"),
            ("last_t", "REAL"),
        ):
            if name not in req_cols:
                self.db.execute(f"ALTER TABLE requests ADD COLUMN {name} {ddl}")
        self.db.execute("CREATE INDEX IF NOT EXISTS requests_host_path ON requests(host, path)")
        self.db.execute("CREATE INDEX IF NOT EXISTS requests_last_t ON requests(last_t)")
        # Covering indexes for Store.domains() so host aggregation never reads resp_body overflow pages
        self.db.execute("CREATE INDEX IF NOT EXISTS requests_host_agg ON requests(host, last_t, kind, req_size, resp_size)")
        self.db.execute("CREATE INDEX IF NOT EXISTS events_host_agg ON events(host, t, type)")
        self.db.execute(
            "CREATE INDEX IF NOT EXISTS requests_user_method_url_t ON requests(method, url, last_t) WHERE source = 'user'"
        )
        self.db.execute(
            "CREATE INDEX IF NOT EXISTS requests_user_host_path_t ON requests(host, method, path, last_t) "
            "WHERE source = 'user' AND kind IN ('xhr', 'fetch')"
        )
        # Drop indexes fully subsumed by the covering indexes above
        self.db.execute("DROP INDEX IF EXISTS requests_host_last_t")
        self.db.execute("DROP INDEX IF EXISTS events_host_t")
        if self.db.execute("SELECT 1 FROM requests WHERE last_t IS NULL LIMIT 1").fetchone():
            self.db.execute("UPDATE requests SET last_t = t WHERE last_t IS NULL")
        if self.db.execute("SELECT 1 FROM requests WHERE path IS NULL LIMIT 1").fetchone():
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
        with self._ro_lock:
            for conn in self._ro_conns:
                try:
                    conn.close()
                except Exception:
                    pass
            self._ro_conns.clear()
        with self.lock:
            self.db.close()

    # ---------------------------------------------------------------- writes
    def requests(self, items: list[dict], source: str = "user", task_id: str | None = None) -> list[int]:
        """Store request rows; returns the row IDs (inserted or folded) in order."""
        ids: list[int] = []
        need_maint = False
        with self.lock:
            for e in items:
                url = e.get("url") or ""
                kind = normalize_kind(e.get("kind")) or "fetch"
                src = normalize_source(e.get("source") or source)
                method = (e.get("method") or "GET").upper()
                if not should_record(url, kind, method, source=src):
                    continue
                u = urlsplit(url)
                t = float(e.get("t") or time.time())
                tid = e.get("task_id") if e.get("task_id") is not None else task_id
                h = {str(k).lower(): v for k, v in (e.get("headers") or e.get("req_headers") or {}).items()}
                rh = {str(k).lower(): v for k, v in (e.get("resp_headers") or {}).items()}
                req_type = e.get("req_type") or h.get("content-type") or ""
                resp_type = e.get("resp_type") or rh.get("content-type") or ""
                status = int(e["status"]) if e.get("status") is not None else None
                if src == "user" and should_skip_user_response(url, method, resp_type, status):
                    continue
                req_cookies = e.get("req_cookies") or h.get("cookie") or ""
                referer = e.get("referer") or h.get("referer") or ""
                location = e.get("location") or rh.get("location") or ""
                if src == "user":
                    h = clean_req_headers(h)
                    rh = clean_resp_headers(rh)
                req_body, req_size = clean_body(e.get("body") if "body" in e else e.get("req_body"), req_type)
                body_cap = (
                    MAX_USER_HTML_BODY
                    if src == "user" and "html" in (resp_type or "").lower()
                    else MAX_TEXT_BODY
                )
                resp_body, resp_size = clean_body(
                    e.get("resp") if "resp" in e else e.get("resp_body"), resp_type, max_chars=body_cap
                )
                final_url = e.get("final_url") or url
                tab_url = e.get("tab_url") or ""
                tab_id = e.get("tab_id")
                path_str = u.path or "/"

                # Fold repeated identical user non-3xx GET/HEAD across tabs. Never fold writes, redirects, or agent rows.
                can_fold = src == "user" and method in ("GET", "HEAD") and not (status and 300 <= status < 400)
                fp = None
                if can_fold:
                    resp_hash = hashlib.sha1(resp_body.encode("utf-8", "replace")).hexdigest()
                    fp = hashlib.sha1(
                        "\x1f".join(
                            str(x) for x in (src, tid, method, url, req_body, status, location, resp_hash)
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
                        t, tab_id, src, tid, f"{u.scheme}://{u.netloc}", u.netloc, method, path_str, u.query or "", url, final_url, kind,
                        tab_url, referer, _j(h), req_cookies, req_body, req_type, req_size, status, location,
                        _j(rh), resp_type, resp_body, resp_size, _j(e.get("csrf_src")), e.get("user_s"), fp, 1, t,
                    ),
                )
                ids.append(cur.lastrowid)
                self._writes_since_maint += 1
                # Cap high-frequency user polling loops per exact (method, url)
                if src == "user" and self.max_per_url > 0:
                    cut = self.db.execute(
                        "SELECT last_t, id FROM requests WHERE source = 'user' AND method = ? AND url = ? "
                        "ORDER BY last_t DESC, id DESC LIMIT 1 OFFSET ?",
                        (method, url, self.max_per_url),
                    ).fetchone()
                    if cut:
                        self.db.execute(
                            "DELETE FROM requests WHERE source = 'user' AND method = ? AND url = ? "
                            "AND (last_t < ? OR (last_t = ? AND id <= ?))",
                            (method, url, cut[0], cut[0], cut[1]),
                        )
                # Cap query-string-busted XHR/fetch pollers per (host, method, path) without capping document navigations
                if src == "user" and self.max_per_path > 0 and kind in ("xhr", "fetch"):
                    cut_p = self.db.execute(
                        "SELECT last_t, id FROM requests "
                        "WHERE source = 'user' AND kind IN ('xhr', 'fetch') AND host = ? AND method = ? AND path = ? "
                        "ORDER BY last_t DESC, id DESC LIMIT 1 OFFSET ?",
                        (u.netloc, method, path_str, self.max_per_path),
                    ).fetchone()
                    if cut_p:
                        self.db.execute(
                            "DELETE FROM requests "
                            "WHERE source = 'user' AND kind IN ('xhr', 'fetch') AND host = ? AND method = ? AND path = ? "
                            "AND (last_t < ? OR (last_t = ? AND id <= ?))",
                            (u.netloc, method, path_str, cut_p[0], cut_p[0], cut_p[1]),
                        )
            if self._writes_since_maint >= AUTO_MAINTAIN_WRITES:
                self._writes_since_maint = 0
                need_maint = True
        if need_maint:
            self.maintain()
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
        src = normalize_source(source)
        html_clean, html_size = clean_body(
            html, "text/html", max_chars=MAX_USER_HTML_BODY if src == "user" else MAX_TEXT_BODY
        )
        h = hashlib.sha1(html_clean.encode("utf-8", "replace")).hexdigest()
        ts = t or time.time()
        with self.lock:
            # Backfill the most recent matching document request if MV3 webRequest had no response body
            doc = self.db.execute(
                "SELECT id FROM requests WHERE host = ? AND last_t >= ? AND last_t <= ? AND kind = 'document' "
                "AND resp_size = 0 AND url = ? ORDER BY last_t DESC LIMIT 1",
                (u.netloc, ts - 15, ts + 15, url),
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
                (ts, tab_id, src, task_id, url, u.netloc, title or "", html_clean, html_size, h),
            )
            if src == "user" and self.max_pages_per_url > 0:
                cut = self.db.execute(
                    "SELECT t, id FROM pages WHERE source = 'user' AND url = ? ORDER BY t DESC, id DESC LIMIT 1 OFFSET ?",
                    (url, self.max_pages_per_url),
                ).fetchone()
                if cut:
                    self.db.execute(
                        "DELETE FROM pages WHERE source = 'user' AND url = ? AND (t < ? OR (t = ? AND id <= ?))",
                        (url, cut[0], cut[0], cut[1]),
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
    def _disk_bytes(self) -> int:
        return sum(p.stat().st_size for p in (self.path, Path(str(self.path) + "-wal")) if p.exists())

    def stats(self) -> dict:
        with self._reader() as conn:
            q = lambda s: conn.execute(s).fetchone()[0]
            return {
                "path": str(self.path),
                "bytes": self._disk_bytes(),
                "requests": q("SELECT COUNT(*) FROM requests"),
                "events": q("SELECT COUNT(*) FROM events"),
                "pages": q("SELECT COUNT(*) FROM pages"),
                "cookies": q("SELECT COUNT(*) FROM cookies"),
                "hosts": q("SELECT COUNT(DISTINCT host) FROM requests"),
                "episodes": q("SELECT COUNT(*) FROM episodes"),
            }

    def domains(self, search: str = "") -> list[dict]:
        """Per-host summary for the extension History & Debug Explorer (uses covering indexes)."""
        pat = f"%{search.strip().lower()}%" if search.strip() else "%"
        with self._reader() as conn:
            rows = conn.execute(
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
                         MAX(last_t) AS last_t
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
            cookie_rows = conn.execute("SELECT domain, COUNT(*) FROM cookies GROUP BY domain").fetchall()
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
        with self._reader() as conn:
            cur = conn.execute(
                "SELECT id, t, last_t, count, source, host, method, path, url, final_url, kind, status, req_type, req_size, "
                "resp_type, resp_size, location, tab_id FROM requests "
                "WHERE host = ? AND (LOWER(url) LIKE ? OR LOWER(method) LIKE ? OR CAST(status AS TEXT) LIKE ?) "
                "ORDER BY last_t DESC, id DESC LIMIT ? OFFSET ?",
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
        with self._reader() as conn:
            if rlim > 0:
                rcur = conn.execute(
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
                ecur = conn.execute(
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
        with self._reader() as conn:
            cur = conn.execute("SELECT * FROM requests WHERE id = ?", (req_id,))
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
        with self._reader() as conn:
            cur = conn.execute(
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
        with self._reader() as conn:
            cur = conn.execute("SELECT domain, name, path, value, secure, http_only, same_site, expires, updated FROM cookies ORDER BY domain, name")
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
        with self._reader() as conn:
            cur = conn.execute(
                "SELECT domain, name, path, value, secure, http_only, same_site, expires, updated FROM cookies "
                "WHERE LOWER(COALESCE(domain, '')) LIKE ? OR LOWER(COALESCE(name, '')) LIKE ? OR LOWER(COALESCE(value, '')) LIKE ? "
                "ORDER BY COALESCE(updated, 0) DESC, domain, name LIMIT ?",
                (pat, pat, pat, int(limit)),
            )
            cols = [c[0] for c in cur.description]
            return [dict(zip(cols, r)) for r in cur.fetchall()]

    # ---------------------------------------------------------------- automatic optimization & maintenance
    def _live_bytes_locked(self) -> int:
        """Exact live SQLite data size `(page_count - freelist_count) * page_size` (immune to WAL double-counting)."""
        page_size = int(self.db.execute("PRAGMA page_size").fetchone()[0] or 4096)
        page_count = int(self.db.execute("PRAGMA page_count").fetchone()[0] or 0)
        freelist = int(self.db.execute("PRAGMA freelist_count").fetchone()[0] or 0)
        return max(0, page_count - freelist) * page_size

    def prune_to_budget(self, max_mb: int | None = None) -> int:
        """Trim oldest `source='user'` rows when live DB exceeds `max_mb` (never touches `source='agent'` or `episodes`)."""
        limit_mb = self.max_db_mb if max_mb is None else int(max_mb)
        if limit_mb <= 0 or str(self.path) == ":memory:":
            return 0
        limit_bytes = limit_mb * 1048576
        if self._disk_bytes() <= limit_bytes:
            return 0
        target_bytes = int(limit_bytes * 0.85)
        deleted = 0
        with self.lock:
            # First reclaim any already-free pages and checkpoint WAL before deleting live data
            self.db.execute("PRAGMA incremental_vacuum(4000)")
            if self._journal_mode == "WAL":
                self.db.execute("PRAGMA wal_checkpoint(TRUNCATE)")
            if self._live_bytes_locked() <= limit_bytes:
                return 0
            for _ in range(200):
                live = self._live_bytes_locked()
                if live <= target_bytes:
                    break
                excess = live - target_bytes
                req_batch = max(10, min(500, excess // 100_000))
                cur = self.db.execute(
                    "DELETE FROM requests WHERE id IN ("
                    "  SELECT id FROM requests WHERE source = 'user' ORDER BY last_t ASC, id ASC LIMIT ?"
                    ")",
                    (req_batch,),
                )
                n_req = cur.rowcount or 0
                n_pg = 0
                # Only trim old pages if requests alone did not bring live size under target
                if self._live_bytes_locked() > target_bytes:
                    pg_batch = max(5, min(50, excess // 500_000))
                    cur_p = self.db.execute(
                        "DELETE FROM pages WHERE id IN ("
                        "  SELECT id FROM pages WHERE source = 'user' ORDER BY t ASC, id ASC LIMIT ?"
                        ")",
                        (pg_batch,),
                    )
                    n_pg = cur_p.rowcount or 0
                deleted += n_req + n_pg
                if n_req == 0 and n_pg == 0:
                    break
            self.db.execute("PRAGMA incremental_vacuum(8000)")
            if self._journal_mode == "WAL":
                self.db.execute("PRAGMA wal_checkpoint(PASSIVE)")
        return deleted

    def maintain(self) -> dict:
        """Lightweight periodic maintenance safe to run in the background while the server is active."""
        pruned = self.prune_to_budget()
        with self.lock:
            freelist = int(self.db.execute("PRAGMA freelist_count").fetchone()[0] or 0)
            if freelist > 500:
                self.db.execute("PRAGMA incremental_vacuum(2000)")
            if self._journal_mode == "WAL":
                self.db.execute("PRAGMA wal_checkpoint(PASSIVE)")
            self.db.execute("PRAGMA optimize")
        return {"pruned": pruned, "bytes": self._disk_bytes()}

    def optimize(
        self,
        *,
        vacuum: bool = False,
        max_per_url: int | None = None,
        max_per_path: int | None = None,
        max_pages_per_url: int | None = None,
        max_mb: int | None = None,
    ) -> dict:
        """Clean historical noise/polling/duplicate/header bloat, backfill missing columns, and optionally VACUUM."""
        before_bytes = self._disk_bytes()
        cap_url = self.max_per_url if max_per_url is None else int(max_per_url)
        cap_path = self.max_per_path if max_per_path is None else int(max_per_path)
        cap_pg = self.max_pages_per_url if max_pages_per_url is None else int(max_pages_per_url)
        deleted_noise = 0
        folded_dups = 0
        trimmed_polling = 0
        trimmed_pages = 0
        compacted_headers = 0

        with self.lock:
            # 1. Remove user noise/static/media/OPTIONS/204-beacon rows
            cand_rows = self.db.execute(
                "SELECT id, url, method, kind, resp_type, status FROM requests WHERE source = 'user'"
            ).fetchall()
            drop_ids = [
                (rid,)
                for rid, url, method, kind, resp_type, status in cand_rows
                if not should_record(url or "", kind, method, source="user")
                or should_skip_user_response(url or "", method, resp_type, status)
            ]
            if drop_ids:
                self.db.executemany("DELETE FROM requests WHERE id = ?", drop_ids)
                deleted_noise = len(drop_ids)

            # 2. Cross-tab fold duplicate user non-3xx GET/HEAD rows (identical method, url, req_body, status, location, resp_body)
            fold_rows = self.db.execute(
                "SELECT id, task_id, method, url, COALESCE(req_body, ''), status, COALESCE(location, ''), "
                "COALESCE(resp_body, ''), COALESCE(count, 1), COALESCE(last_t, t) "
                "FROM requests WHERE source = 'user' AND method IN ('GET', 'HEAD') "
                "AND (status IS NULL OR status < 300 OR status >= 400) "
                "ORDER BY COALESCE(last_t, t) DESC, id DESC"
            ).fetchall()
            seen_fp: dict[str, list] = {}  # fp -> [keep_id, total_hits, max_t, drop_ids]
            for rid, tid, method, url, rbody, status, loc, resp_b, cnt, lt in fold_rows:
                resp_hash = hashlib.sha1(resp_b.encode("utf-8", "replace")).hexdigest()
                fp = hashlib.sha1(
                    "\x1f".join(str(x) for x in ("user", tid, method, url, rbody, status, loc, resp_hash)).encode("utf-8", "replace")
                ).hexdigest()
                entry = seen_fp.get(fp)
                if entry is None:
                    seen_fp[fp] = [rid, cnt, lt, []]
                else:
                    entry[1] += cnt
                    if lt > entry[2]:
                        entry[2] = lt
                    entry[3].append((rid,))
            fold_updates = []
            fold_deletes = []
            for fp, (keep_id, total_hits, max_t, drops) in seen_fp.items():
                if drops:
                    fold_updates.append((total_hits, max_t, fp, keep_id))
                    fold_deletes.extend(drops)
            if fold_updates:
                self.db.executemany("UPDATE requests SET count = ?, last_t = ?, fp = ? WHERE id = ?", fold_updates)
                self.db.executemany("DELETE FROM requests WHERE id = ?", fold_deletes)
                folded_dups = len(fold_deletes)

            # 3. Backfill missing last_t / path / query_string before path caps
            self.db.execute("UPDATE requests SET last_t = t WHERE last_t IS NULL")
            null_paths = self.db.execute("SELECT id, url FROM requests WHERE path IS NULL").fetchall()
            if null_paths:
                updates = []
                for rid, url in null_paths:
                    u = urlsplit(url or "")
                    updates.append((u.path or "/", u.query or "", rid))
                self.db.executemany("UPDATE requests SET path = ?, query_string = ? WHERE id = ?", updates)

            # 4. Enforce per-URL rolling cap for high-frequency polling loops (keep newest cap_url rows)
            if cap_url > 0:
                hot_urls = self.db.execute(
                    "SELECT method, url FROM requests WHERE source = 'user' "
                    "GROUP BY method, url HAVING COUNT(*) > ?",
                    (cap_url,),
                ).fetchall()
                for method, url in hot_urls:
                    cut = self.db.execute(
                        "SELECT last_t, id FROM requests WHERE source = 'user' AND method = ? AND url = ? "
                        "ORDER BY last_t DESC, id DESC LIMIT 1 OFFSET ?",
                        (method, url, cap_url),
                    ).fetchone()
                    if cut:
                        cur = self.db.execute(
                            "DELETE FROM requests WHERE source = 'user' AND method = ? AND url = ? "
                            "AND (last_t < ? OR (last_t = ? AND id <= ?))",
                            (method, url, cut[0], cut[0], cut[1]),
                        )
                        trimmed_polling += cur.rowcount or 0

            # 5. Enforce per-path rolling cap for query-string-busted XHR/fetch pollers
            if cap_path > 0:
                hot_paths = self.db.execute(
                    "SELECT host, method, path FROM requests "
                    "WHERE source = 'user' AND kind IN ('xhr', 'fetch') "
                    "GROUP BY host, method, path HAVING COUNT(*) > ?",
                    (cap_path,),
                ).fetchall()
                for host, method, path_str in hot_paths:
                    cut_p = self.db.execute(
                        "SELECT last_t, id FROM requests "
                        "WHERE source = 'user' AND kind IN ('xhr', 'fetch') AND host = ? AND method = ? AND path = ? "
                        "ORDER BY last_t DESC, id DESC LIMIT 1 OFFSET ?",
                        (host, method, path_str, cap_path),
                    ).fetchone()
                    if cut_p:
                        cur = self.db.execute(
                            "DELETE FROM requests "
                            "WHERE source = 'user' AND kind IN ('xhr', 'fetch') AND host = ? AND method = ? AND path = ? "
                            "AND (last_t < ? OR (last_t = ? AND id <= ?))",
                            (host, method, path_str, cut_p[0], cut_p[0], cut_p[1]),
                        )
                        trimmed_polling += cur.rowcount or 0

            # 6. Compact boilerplate headers & oversized HTML bodies on existing user rows
            if not KEEP_ALL_HEADERS:
                hdr_rows = self.db.execute(
                    "SELECT id, req_headers, resp_headers, resp_type, resp_body FROM requests WHERE source = 'user'"
                ).fetchall()
                hdr_updates = []
                for rid, req_h_s, resp_h_s, resp_t, resp_b in hdr_rows:
                    changed = False
                    new_req_h = req_h_s
                    new_resp_h = resp_h_s
                    new_resp_b = resp_b
                    if req_h_s:
                        try:
                            d = json.loads(req_h_s)
                            if isinstance(d, dict):
                                cd = clean_req_headers({str(k).lower(): v for k, v in d.items()})
                                if len(cd) != len(d):
                                    new_req_h = _j(cd)
                                    changed = True
                        except Exception:
                            pass
                    if resp_h_s:
                        try:
                            d = json.loads(resp_h_s)
                            if isinstance(d, dict):
                                cd = clean_resp_headers({str(k).lower(): v for k, v in d.items()})
                                if len(cd) != len(d):
                                    new_resp_h = _j(cd)
                                    changed = True
                        except Exception:
                            pass
                    if resp_b and "html" in (resp_t or "").lower() and len(resp_b) > MAX_USER_HTML_BODY:
                        new_resp_b = resp_b[:MAX_USER_HTML_BODY]
                        changed = True
                    if changed:
                        hdr_updates.append((new_req_h, new_resp_h, new_resp_b, rid))
                if hdr_updates:
                    self.db.executemany(
                        "UPDATE requests SET req_headers = ?, resp_headers = ?, resp_body = ? WHERE id = ?",
                        hdr_updates,
                    )
                    compacted_headers = len(hdr_updates)

            # 7. Cap repeated page HTML snapshots per URL
            if cap_pg > 0:
                hot_pages = self.db.execute(
                    "SELECT url FROM pages WHERE source = 'user' GROUP BY url HAVING COUNT(*) > ?",
                    (cap_pg,),
                ).fetchall()
                for (url,) in hot_pages:
                    cut = self.db.execute(
                        "SELECT t, id FROM pages WHERE source = 'user' AND url = ? ORDER BY t DESC, id DESC LIMIT 1 OFFSET ?",
                        (url, cap_pg),
                    ).fetchone()
                    if cut:
                        cur = self.db.execute(
                            "DELETE FROM pages WHERE source = 'user' AND url = ? AND (t < ? OR (t = ? AND id <= ?))",
                            (url, cut[0], cut[0], cut[1]),
                        )
                        trimmed_pages += cur.rowcount or 0

            if vacuum:
                # Close read-only handles before VACUUM so SQLite can rebuild cleanly
                with self._ro_lock:
                    for conn in self._ro_conns:
                        try:
                            conn.close()
                        except Exception:
                            pass
                    self._ro_conns.clear()
                    if hasattr(self._ro_local, "conn"):
                        delattr(self._ro_local, "conn")
                self.db.execute("PRAGMA auto_vacuum = INCREMENTAL")
                self.db.execute("VACUUM")
                if self._journal_mode == "WAL":
                    self.db.execute("PRAGMA wal_checkpoint(TRUNCATE)")
            else:
                self.db.execute("PRAGMA incremental_vacuum(8000)")
            self.db.execute("PRAGMA optimize")

        pruned_budget = self.prune_to_budget(max_mb=max_mb)
        if pruned_budget and vacuum:
            with self.lock:
                self.db.execute("VACUUM")
                if self._journal_mode == "WAL":
                    self.db.execute("PRAGMA wal_checkpoint(TRUNCATE)")

        return {
            "before_bytes": before_bytes,
            "after_bytes": self._disk_bytes(),
            "deleted_static": deleted_noise,
            "deleted_noise": deleted_noise,
            "folded_head_options": folded_dups,
            "folded_dups": folded_dups,
            "trimmed_polling": trimmed_polling,
            "compacted_headers": compacted_headers,
            "trimmed_pages": trimmed_pages,
            "pruned_budget": pruned_budget,
        }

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
        with self._reader() as conn:
            cur = conn.execute(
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
    elif cmd == "optimize":
        print(json.dumps(s.optimize(vacuum="--no-vacuum" not in sys.argv), indent=2))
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
        sys.exit("usage: recall_store.py [stats | optimize [--no-vacuum] | clear [HOST] | export OUT.jsonl [--since EPOCH] [--origin ORIGIN]]")
