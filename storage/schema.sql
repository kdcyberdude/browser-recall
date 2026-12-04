-- Recall project SQLite schema
-- All timestamps stored as ISO 8601 strings (UTC)
-- Run via db.js runSchema() on startup

CREATE TABLE IF NOT EXISTS browser_sessions (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  browser_name         TEXT    NOT NULL,
  user_data_dir        TEXT,
  started_at           TEXT    NOT NULL,
  ended_at             TEXT,
  browser_version      TEXT,
  protocol_version     TEXT,
  websocket_url_hash   TEXT
);

CREATE TABLE IF NOT EXISTS target_sessions (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  browser_session_id   INTEGER NOT NULL REFERENCES browser_sessions(id),
  target_id            TEXT    NOT NULL,
  target_type          TEXT    NOT NULL,
  parent_target_id     TEXT,
  attached_at          TEXT    NOT NULL,
  detached_at          TEXT,
  url_at_attach        TEXT
);

CREATE TABLE IF NOT EXISTS page_visits (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  browser_session_id   INTEGER NOT NULL REFERENCES browser_sessions(id),
  target_session_id    INTEGER NOT NULL REFERENCES target_sessions(id),
  tab_target_id        TEXT,
  frame_id             TEXT,
  loader_id            TEXT,
  url                  TEXT    NOT NULL,
  domain               TEXT,
  title                TEXT,
  navigation_type      TEXT,
  referrer_url         TEXT,
  started_at           TEXT    NOT NULL,
  ended_at             TEXT
);

CREATE TABLE IF NOT EXISTS ax_snapshots (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  page_visit_id        INTEGER REFERENCES page_visits(id),
  target_session_id    INTEGER NOT NULL REFERENCES target_sessions(id),
  frame_id             TEXT,
  captured_at          TEXT    NOT NULL,
  trigger              TEXT,
  tree_text            TEXT,
  node_count           INTEGER,
  snapshot_hash        TEXT
);

CREATE TABLE IF NOT EXISTS interactions (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  page_visit_id        INTEGER REFERENCES page_visits(id),
  target_session_id    INTEGER REFERENCES target_sessions(id),
  frame_id             TEXT,
  type                 TEXT    NOT NULL,
  timestamp            TEXT    NOT NULL,
  element_role         TEXT,
  element_name         TEXT,
  element_text         TEXT,
  element_tag          TEXT,
  element_path         TEXT,
  element_href         TEXT,
  field_label          TEXT,
  field_type           TEXT,
  field_value          TEXT,
  key                  TEXT,
  modifiers            TEXT,
  x                    REAL,
  y                    REAL
);

CREATE TABLE IF NOT EXISTS network_requests (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  browser_session_id   INTEGER NOT NULL REFERENCES browser_sessions(id),
  target_session_id    INTEGER REFERENCES target_sessions(id),
  frame_id             TEXT,
  page_visit_id        INTEGER REFERENCES page_visits(id),
  cdp_request_id       TEXT,
  loader_id            TEXT,
  url                  TEXT    NOT NULL,
  method               TEXT,
  resource_type        TEXT,
  initiator_type       TEXT,
  request_headers      TEXT,
  request_body         TEXT,
  request_body_json    TEXT,
  started_at           TEXT    NOT NULL,
  completed_at         TEXT,
  status               INTEGER,
  error_text           TEXT
);

CREATE TABLE IF NOT EXISTS network_responses (
  id                        INTEGER PRIMARY KEY AUTOINCREMENT,
  network_request_id        INTEGER NOT NULL REFERENCES network_requests(id),
  status_code               INTEGER,
  status_text               TEXT,
  mime_type                 TEXT,
  response_headers          TEXT,
  response_body             TEXT,
  response_body_json        TEXT,
  response_body_truncated   INTEGER DEFAULT 0,
  ttfb_ms                   REAL,
  duration_ms               REAL,
  body_size_bytes           INTEGER,
  source                    TEXT,
  capture_success           INTEGER DEFAULT 1,
  content_hash              TEXT,               -- SHA-256 prefix of raw body (first 32 hex chars)
  dedupe_of_response_id     INTEGER REFERENCES network_responses(id)  -- pointer when body already stored
);

CREATE TABLE IF NOT EXISTS cookie_snapshots (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  browser_session_id   INTEGER NOT NULL REFERENCES browser_sessions(id),
  captured_at          TEXT    NOT NULL,
  trigger              TEXT,
  cookie_count         INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS cookies (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  snapshot_id          INTEGER NOT NULL REFERENCES cookie_snapshots(id),
  name                 TEXT,
  value                TEXT,
  domain               TEXT,
  path                 TEXT,
  expires              TEXT,
  http_only            INTEGER DEFAULT 0,
  secure               INTEGER DEFAULT 0,
  same_site            TEXT,
  session              INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS websocket_sessions (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  browser_session_id   INTEGER NOT NULL REFERENCES browser_sessions(id),
  target_session_id    INTEGER REFERENCES target_sessions(id),
  page_visit_id        INTEGER REFERENCES page_visits(id),
  url                  TEXT    NOT NULL,
  opened_at            TEXT    NOT NULL,
  closed_at            TEXT
);

CREATE TABLE IF NOT EXISTS websocket_messages (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  ws_session_id        INTEGER NOT NULL REFERENCES websocket_sessions(id),
  direction            TEXT    NOT NULL,
  payload              TEXT,
  payload_size         INTEGER,
  is_binary            INTEGER DEFAULT 0,
  captured_at          TEXT    NOT NULL
);

CREATE TABLE IF NOT EXISTS correlations (
  id                        INTEGER PRIMARY KEY AUTOINCREMENT,
  interaction_id            INTEGER REFERENCES interactions(id),
  network_request_id        INTEGER REFERENCES network_requests(id),
  resulting_ax_snapshot_id  INTEGER REFERENCES ax_snapshots(id),
  correlation_type          TEXT,
  confidence_score          REAL,
  inferred_by               TEXT,
  created_at                TEXT    NOT NULL
);

CREATE TABLE IF NOT EXISTS metrics (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  recorded_at          TEXT    NOT NULL,
  metric_name          TEXT    NOT NULL,
  metric_value         REAL,
  tags                 TEXT
);

-- Indexes for common query patterns
CREATE INDEX IF NOT EXISTS idx_target_sessions_browser_session  ON target_sessions(browser_session_id);
CREATE INDEX IF NOT EXISTS idx_page_visits_target_session       ON page_visits(target_session_id);
CREATE INDEX IF NOT EXISTS idx_ax_snapshots_page_visit          ON ax_snapshots(page_visit_id);
CREATE INDEX IF NOT EXISTS idx_interactions_page_visit          ON interactions(page_visit_id);
CREATE INDEX IF NOT EXISTS idx_network_requests_browser_session ON network_requests(browser_session_id);
CREATE INDEX IF NOT EXISTS idx_network_requests_page_visit      ON network_requests(page_visit_id);
CREATE INDEX IF NOT EXISTS idx_network_responses_request        ON network_responses(network_request_id);
CREATE INDEX IF NOT EXISTS idx_cookie_snapshots_browser_session ON cookie_snapshots(browser_session_id);
CREATE INDEX IF NOT EXISTS idx_cookies_snapshot                 ON cookies(snapshot_id);
CREATE INDEX IF NOT EXISTS idx_ws_sessions_page_visit           ON websocket_sessions(page_visit_id);
CREATE INDEX IF NOT EXISTS idx_ws_messages_session              ON websocket_messages(ws_session_id);
CREATE INDEX IF NOT EXISTS idx_correlations_interaction         ON correlations(interaction_id);
CREATE INDEX IF NOT EXISTS idx_metrics_name_time               ON metrics(metric_name, recorded_at);
-- idx_network_responses_content_hash: created in db.js migrateNetworkResponses()
-- (must run after ALTERs on existing DBs that predate content_hash)

-- ── Knowledge Layer Tables ──────────────────────────────────────────────────
-- Derived from raw evidence; continuously updated by the knowledge extractor.
-- These tables are safe to rebuild from scratch by re-running the extractor.

CREATE TABLE IF NOT EXISTS api_endpoints (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  domain               TEXT    NOT NULL,
  method               TEXT    NOT NULL,
  path_pattern         TEXT    NOT NULL,  -- /api/v2/users/:id (params normalized)
  resource_type        TEXT,
  first_seen_at        TEXT    NOT NULL,
  last_seen_at         TEXT    NOT NULL,
  call_count           INTEGER DEFAULT 1,
  request_schema       TEXT,   -- JSON Schema (object) for request body / query params
  response_schema      TEXT,   -- JSON Schema (object) for response body
  auth_pattern         TEXT,   -- "bearer" | "cookie" | "api-key" | "none" | null
  UNIQUE(domain, method, path_pattern)
);

CREATE TABLE IF NOT EXISTS api_endpoint_examples (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  endpoint_id           INTEGER NOT NULL REFERENCES api_endpoints(id) ON DELETE CASCADE,
  network_request_id    INTEGER REFERENCES network_requests(id),
  captured_at           TEXT    NOT NULL,
  request_body_example  TEXT,
  response_body_example TEXT,
  status_code           INTEGER
);

CREATE TABLE IF NOT EXISTS ax_diffs (
  id                     INTEGER PRIMARY KEY AUTOINCREMENT,
  target_session_id      INTEGER NOT NULL REFERENCES target_sessions(id),
  page_visit_id          INTEGER REFERENCES page_visits(id),
  base_snapshot_id       INTEGER REFERENCES ax_snapshots(id),   -- state before
  resulting_snapshot_id  INTEGER REFERENCES ax_snapshots(id),   -- state after
  interaction_id         INTEGER REFERENCES interactions(id),   -- cause (if interaction)
  network_request_id     INTEGER REFERENCES network_requests(id), -- cause (if API)
  diff_text              TEXT,    -- unified diff (Myers) of tree_text lines
  nodes_added            INTEGER DEFAULT 0,
  nodes_removed          INTEGER DEFAULT 0,
  nodes_changed          INTEGER DEFAULT 0,
  captured_at            TEXT    NOT NULL
);

CREATE TABLE IF NOT EXISTS domain_knowledge (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  domain               TEXT    NOT NULL UNIQUE,
  generated_at         TEXT    NOT NULL,
  last_updated_at      TEXT    NOT NULL,
  page_visit_count     INTEGER DEFAULT 0,
  api_endpoint_count   INTEGER DEFAULT 0,
  interaction_count    INTEGER DEFAULT 0,
  inferred_app_type    TEXT,   -- "spa" | "ssr" | "mixed"
  auth_mechanism       TEXT,   -- "cookie-session" | "bearer-jwt" | "api-key" | "none"
  summary_markdown     TEXT,   -- LLM-ready structured documentation
  key_workflows_json   TEXT    -- JSON array of { name, steps[] } workflow sequences
);

-- Indexes for knowledge tables
CREATE INDEX IF NOT EXISTS idx_api_endpoints_domain         ON api_endpoints(domain);
CREATE INDEX IF NOT EXISTS idx_api_endpoint_examples_ep     ON api_endpoint_examples(endpoint_id);
CREATE INDEX IF NOT EXISTS idx_ax_diffs_target_session      ON ax_diffs(target_session_id);
CREATE INDEX IF NOT EXISTS idx_ax_diffs_interaction         ON ax_diffs(interaction_id);
CREATE INDEX IF NOT EXISTS idx_ax_diffs_page_visit          ON ax_diffs(page_visit_id);

-- ── Full-Text Search (FTS5) virtual tables ────────────────────────────────────
-- These shadow the raw tables for fast MATCH queries in search_history.
-- Populated by triggers; rebuilt by knowledge/fts.js on first run if missing.

CREATE VIRTUAL TABLE IF NOT EXISTS fts_page_visits USING fts5(
  title, url, domain,
  content='page_visits',
  content_rowid='id',
  tokenize='unicode61'
);

CREATE VIRTUAL TABLE IF NOT EXISTS fts_ax_snapshots USING fts5(
  tree_text,
  content='ax_snapshots',
  content_rowid='id',
  tokenize='unicode61'
);

CREATE VIRTUAL TABLE IF NOT EXISTS fts_network_responses USING fts5(
  response_body,
  content='network_responses',
  content_rowid='id',
  tokenize='unicode61'
);

-- Triggers to keep FTS tables in sync with raw tables
CREATE TRIGGER IF NOT EXISTS fts_page_visits_ai
  AFTER INSERT ON page_visits BEGIN
    INSERT INTO fts_page_visits(rowid, title, url, domain)
    VALUES (new.id, new.title, new.url, new.domain);
  END;

CREATE TRIGGER IF NOT EXISTS fts_page_visits_au
  AFTER UPDATE ON page_visits BEGIN
    INSERT INTO fts_page_visits(fts_page_visits, rowid, title, url, domain)
    VALUES ('delete', old.id, old.title, old.url, old.domain);
    INSERT INTO fts_page_visits(rowid, title, url, domain)
    VALUES (new.id, new.title, new.url, new.domain);
  END;

CREATE TRIGGER IF NOT EXISTS fts_page_visits_ad
  AFTER DELETE ON page_visits BEGIN
    INSERT INTO fts_page_visits(fts_page_visits, rowid, title, url, domain)
    VALUES ('delete', old.id, old.title, old.url, old.domain);
  END;

CREATE TRIGGER IF NOT EXISTS fts_ax_snapshots_ai
  AFTER INSERT ON ax_snapshots BEGIN
    INSERT INTO fts_ax_snapshots(rowid, tree_text)
    VALUES (new.id, new.tree_text);
  END;

CREATE TRIGGER IF NOT EXISTS fts_ax_snapshots_ad
  AFTER DELETE ON ax_snapshots BEGIN
    INSERT INTO fts_ax_snapshots(fts_ax_snapshots, rowid, tree_text)
    VALUES ('delete', old.id, old.tree_text);
  END;

CREATE TRIGGER IF NOT EXISTS fts_network_responses_ai
  AFTER INSERT ON network_responses BEGIN
    INSERT INTO fts_network_responses(rowid, response_body)
    VALUES (new.id, new.response_body);
  END;

CREATE TRIGGER IF NOT EXISTS fts_network_responses_ad
  AFTER DELETE ON network_responses BEGIN
    INSERT INTO fts_network_responses(fts_network_responses, rowid, response_body)
    VALUES ('delete', old.id, old.response_body);
  END;

-- ── Recall cards (agent-facing endpoint cards; knowledge/cards.js) ───────────
-- Derived from raw evidence by RecallService.record; rebuildable. `store` scopes cards: an eval episode reads only
-- its own stores, real use reads 'default'. Latest row per (store, id) wins; lookup order is rowid order.
CREATE TABLE IF NOT EXISTS recall_cards (
  rowid_seq            INTEGER PRIMARY KEY AUTOINCREMENT,
  store                TEXT    NOT NULL,
  id                   TEXT    NOT NULL,
  site                 TEXT    NOT NULL,
  card                 TEXT    NOT NULL,   -- card JSON
  text                 TEXT    NOT NULL,   -- BM25 document (cards.js cardText)
  created              REAL    NOT NULL,
  first_request_id     INTEGER,            -- evidence window in network_requests
  last_request_id      INTEGER,
  UNIQUE(store, id)
);
CREATE INDEX IF NOT EXISTS idx_recall_cards_store_site ON recall_cards(store, site);
