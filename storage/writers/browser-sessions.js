/**
 * storage/writers/browser-sessions.js
 * CRUD helpers for the browser_sessions table.
 */

/** @param {import('better-sqlite3').Database} db */
function prepare(db) {
  return {
    insert: db.prepare(`
      INSERT INTO browser_sessions
        (browser_name, user_data_dir, started_at, ended_at, browser_version, protocol_version, websocket_url_hash)
      VALUES
        (@browser_name, @user_data_dir, @started_at, @ended_at, @browser_version, @protocol_version, @websocket_url_hash)
    `),
    updateEnd: db.prepare(`
      UPDATE browser_sessions SET ended_at = @ended_at WHERE id = @id
    `),
    selectById: db.prepare(`SELECT * FROM browser_sessions WHERE id = ?`),
    selectAll: db.prepare(`SELECT * FROM browser_sessions ORDER BY started_at DESC`),
  };
}

const _cache = new WeakMap();
function stmts(db) {
  if (!_cache.has(db)) _cache.set(db, prepare(db));
  return _cache.get(db);
}

/**
 * Insert a new browser session row.
 * @param {import('better-sqlite3').Database} db
 * @param {{ browser_name: string, user_data_dir?: string, started_at: string, ended_at?: string, browser_version?: string, protocol_version?: string, websocket_url_hash?: string }} data
 * @returns {number} inserted row id
 */
export function insertBrowserSession(db, data) {
  const result = stmts(db).insert.run({
    browser_name: data.browser_name,
    user_data_dir: data.user_data_dir ?? null,
    started_at: data.started_at,
    ended_at: data.ended_at ?? null,
    browser_version: data.browser_version ?? null,
    protocol_version: data.protocol_version ?? null,
    websocket_url_hash: data.websocket_url_hash ?? null,
  });
  return result.lastInsertRowid;
}

/**
 * Update the ended_at timestamp for an existing session.
 * @param {import('better-sqlite3').Database} db
 * @param {number} id
 * @param {string} endedAt  ISO string
 */
export function updateBrowserSessionEnd(db, id, endedAt) {
  stmts(db).updateEnd.run({ id, ended_at: endedAt });
}

/**
 * Fetch a single browser session by id.
 * @param {import('better-sqlite3').Database} db
 * @param {number} id
 * @returns {object|undefined}
 */
export function getBrowserSession(db, id) {
  return stmts(db).selectById.get(id);
}

/**
 * Fetch all browser sessions, most-recent first.
 * @param {import('better-sqlite3').Database} db
 * @returns {object[]}
 */
export function listBrowserSessions(db) {
  return stmts(db).selectAll.all();
}
