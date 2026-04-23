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
  capture_success           INTEGER DEFAULT 1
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
