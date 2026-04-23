/**
 * storage/writers/network-requests.js
 * CRUD helpers for the network_requests table.
 */

function prepare(db) {
  return {
    insert: db.prepare(`
      INSERT INTO network_requests
        (browser_session_id, target_session_id, frame_id, page_visit_id, cdp_request_id,
         loader_id, url, method, resource_type, initiator_type, request_headers,
         request_body, request_body_json, started_at, completed_at, status, error_text)
      VALUES
        (@browser_session_id, @target_session_id, @frame_id, @page_visit_id, @cdp_request_id,
         @loader_id, @url, @method, @resource_type, @initiator_type, @request_headers,
         @request_body, @request_body_json, @started_at, @completed_at, @status, @error_text)
    `),
    updateComplete: db.prepare(`
      UPDATE network_requests
      SET completed_at = @completed_at, status = @status, error_text = @error_text
      WHERE id = @id
    `),
    selectById: db.prepare(`SELECT * FROM network_requests WHERE id = ?`),
    selectByCdpId: db.prepare(`
      SELECT * FROM network_requests WHERE cdp_request_id = ? ORDER BY started_at DESC LIMIT 1
    `),
    selectByPageVisit: db.prepare(`
      SELECT * FROM network_requests WHERE page_visit_id = ? ORDER BY started_at
    `),
    selectRecentBySession: db.prepare(`
      SELECT * FROM network_requests
      WHERE target_session_id = @target_session_id
        AND started_at >= @after_ts
      ORDER BY started_at
    `),
  };
}

const _cache = new WeakMap();
function stmts(db) {
  if (!_cache.has(db)) _cache.set(db, prepare(db));
  return _cache.get(db);
}

export function insertNetworkRequest(db, data) {
  const result = stmts(db).insert.run({
    browser_session_id: data.browser_session_id,
    target_session_id: data.target_session_id ?? null,
    frame_id: data.frame_id ?? null,
    page_visit_id: data.page_visit_id ?? null,
    cdp_request_id: data.cdp_request_id ?? null,
    loader_id: data.loader_id ?? null,
    url: data.url,
    method: data.method ?? null,
    resource_type: data.resource_type ?? null,
    initiator_type: data.initiator_type ?? null,
    request_headers: data.request_headers ?? null,
    request_body: data.request_body ?? null,
    request_body_json: data.request_body_json ?? null,
    started_at: data.started_at,
    completed_at: data.completed_at ?? null,
    status: data.status ?? null,
    error_text: data.error_text ?? null,
  });
  return result.lastInsertRowid;
}

export function updateNetworkRequestComplete(db, id, { completedAt, status, errorText }) {
  stmts(db).updateComplete.run({
    id,
    completed_at: completedAt ?? null,
    status: status ?? null,
    error_text: errorText ?? null,
  });
}

export function getNetworkRequest(db, id) {
  return stmts(db).selectById.get(id);
}

export function getNetworkRequestByCdpId(db, cdpRequestId) {
  return stmts(db).selectByCdpId.get(cdpRequestId);
}

export function listNetworkRequestsByPageVisit(db, pageVisitId) {
  return stmts(db).selectByPageVisit.all(pageVisitId);
}

/**
 * Get network requests for a target session that started after a given timestamp.
 *
 * @param {import('better-sqlite3').Database} db
 * @param {number} targetSessionId
 * @param {string} afterTimestamp  — ISO 8601 string
 * @returns {object[]}
 */
export function getRecentRequestsBySession(db, targetSessionId, afterTimestamp) {
  return stmts(db).selectRecentBySession.all({
    target_session_id: targetSessionId,
    after_ts: afterTimestamp,
  });
}
