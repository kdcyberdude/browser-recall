/**
 * storage/writers/target-sessions.js
 * CRUD helpers for the target_sessions table.
 */

function prepare(db) {
  return {
    insert: db.prepare(`
      INSERT INTO target_sessions
        (browser_session_id, target_id, target_type, parent_target_id, attached_at, detached_at, url_at_attach)
      VALUES
        (@browser_session_id, @target_id, @target_type, @parent_target_id, @attached_at, @detached_at, @url_at_attach)
    `),
    updateDetach: db.prepare(`
      UPDATE target_sessions SET detached_at = @detached_at WHERE id = @id
    `),
    selectById: db.prepare(`SELECT * FROM target_sessions WHERE id = ?`),
    selectByBrowserSession: db.prepare(`
      SELECT * FROM target_sessions WHERE browser_session_id = ? ORDER BY attached_at
    `),
    selectActiveByBrowserSession: db.prepare(`
      SELECT * FROM target_sessions
      WHERE browser_session_id = ? AND detached_at IS NULL
      ORDER BY attached_at
    `),
    selectByTargetId: db.prepare(`
      SELECT * FROM target_sessions WHERE target_id = ? ORDER BY attached_at DESC LIMIT 1
    `),
  };
}

const _cache = new WeakMap();
function stmts(db) {
  if (!_cache.has(db)) _cache.set(db, prepare(db));
  return _cache.get(db);
}

/**
 * @param {import('better-sqlite3').Database} db
 * @param {{ browser_session_id: number, target_id: string, target_type: string, parent_target_id?: string, attached_at: string, detached_at?: string, url_at_attach?: string }} data
 * @returns {number}
 */
export function insertTargetSession(db, data) {
  const result = stmts(db).insert.run({
    browser_session_id: data.browser_session_id,
    target_id: data.target_id,
    target_type: data.target_type,
    parent_target_id: data.parent_target_id ?? null,
    attached_at: data.attached_at,
    detached_at: data.detached_at ?? null,
    url_at_attach: data.url_at_attach ?? null,
  });
  return result.lastInsertRowid;
}

/**
 * @param {import('better-sqlite3').Database} db
 * @param {number} id
 * @param {string} detachedAt
 */
export function updateTargetSessionDetach(db, id, detachedAt) {
  stmts(db).updateDetach.run({ id, detached_at: detachedAt });
}

/** @returns {object|undefined} */
export function getTargetSession(db, id) {
  return stmts(db).selectById.get(id);
}

/** @returns {object[]} */
export function listTargetSessionsByBrowser(db, browserSessionId) {
  return stmts(db).selectByBrowserSession.all(browserSessionId);
}

/** @returns {object|undefined} */
export function getTargetSessionByTargetId(db, targetId) {
  return stmts(db).selectByTargetId.get(targetId);
}

/**
 * Return all target_sessions with no detached_at for a browser session.
 * @param {import('better-sqlite3').Database} db
 * @param {number} browserSessionId
 * @returns {object[]}
 */
export function getActiveTargetSessions(db, browserSessionId) {
  return stmts(db).selectActiveByBrowserSession.all(browserSessionId);
}

/**
 * Alias kept for backwards-compatibility with the spec naming.
 * @param {import('better-sqlite3').Database} db
 * @param {number} id
 * @param {string} detachedAt
 */
export function updateTargetSessionEnd(db, id, detachedAt) {
  updateTargetSessionDetach(db, id, detachedAt);
}
