/**
 * storage/writers/websockets.js
 * CRUD helpers for websocket_sessions and websocket_messages tables.
 */

function prepare(db) {
  return {
    insertSession: db.prepare(`
      INSERT INTO websocket_sessions
        (browser_session_id, target_session_id, page_visit_id, url, opened_at, closed_at)
      VALUES
        (@browser_session_id, @target_session_id, @page_visit_id, @url, @opened_at, @closed_at)
    `),
    updateSessionClose: db.prepare(`
      UPDATE websocket_sessions SET closed_at = @closed_at WHERE id = @id
    `),
    insertMessage: db.prepare(`
      INSERT INTO websocket_messages
        (ws_session_id, direction, payload, payload_size, is_binary, captured_at)
      VALUES
        (@ws_session_id, @direction, @payload, @payload_size, @is_binary, @captured_at)
    `),
    selectSessionById: db.prepare(`SELECT * FROM websocket_sessions WHERE id = ?`),
    selectMessagesBySession: db.prepare(`
      SELECT * FROM websocket_messages WHERE ws_session_id = ? ORDER BY captured_at
    `),
  };
}

const _cache = new WeakMap();
function stmts(db) {
  if (!_cache.has(db)) _cache.set(db, prepare(db));
  return _cache.get(db);
}

export function insertWebSocketSession(db, data) {
  const result = stmts(db).insertSession.run({
    browser_session_id: data.browser_session_id,
    target_session_id: data.target_session_id ?? null,
    page_visit_id: data.page_visit_id ?? null,
    url: data.url,
    opened_at: data.opened_at,
    closed_at: data.closed_at ?? null,
  });
  return result.lastInsertRowid;
}

export function updateWebSocketSessionClose(db, id, closedAt) {
  stmts(db).updateSessionClose.run({ id, closed_at: closedAt });
}

/** Alias */
export const updateWebSocketSessionClosed = updateWebSocketSessionClose;

export function insertWebSocketMessage(db, data) {
  const result = stmts(db).insertMessage.run({
    ws_session_id: data.ws_session_id,
    direction: data.direction,
    payload: data.payload ?? null,
    payload_size: data.payload_size ?? null,
    is_binary: data.is_binary ? 1 : 0,
    captured_at: data.captured_at,
  });
  return result.lastInsertRowid;
}

export function getWebSocketSession(db, id) {
  return stmts(db).selectSessionById.get(id);
}

export function listWebSocketMessagesBySession(db, wsSessionId) {
  return stmts(db).selectMessagesBySession.all(wsSessionId);
}

/** Alias used by tests */
export const getWebSocketMessages = listWebSocketMessagesBySession;
