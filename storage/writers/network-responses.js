/**
 * storage/writers/network-responses.js
 * CRUD helpers for the network_responses table.
 */

function prepare(db) {
  return {
    insert: db.prepare(`
      INSERT INTO network_responses
        (network_request_id, status_code, status_text, mime_type, response_headers,
         response_body, response_body_json, response_body_truncated, ttfb_ms,
         duration_ms, body_size_bytes, source, capture_success)
      VALUES
        (@network_request_id, @status_code, @status_text, @mime_type, @response_headers,
         @response_body, @response_body_json, @response_body_truncated, @ttfb_ms,
         @duration_ms, @body_size_bytes, @source, @capture_success)
    `),
    selectById: db.prepare(`SELECT * FROM network_responses WHERE id = ?`),
    selectByRequest: db.prepare(`
      SELECT * FROM network_responses WHERE network_request_id = ?
    `),
  };
}

const _cache = new WeakMap();
function stmts(db) {
  if (!_cache.has(db)) _cache.set(db, prepare(db));
  return _cache.get(db);
}

export function insertNetworkResponse(db, data) {
  const result = stmts(db).insert.run({
    network_request_id: data.network_request_id,
    status_code: data.status_code ?? null,
    status_text: data.status_text ?? null,
    mime_type: data.mime_type ?? null,
    response_headers: data.response_headers ?? null,
    response_body: data.response_body ?? null,
    response_body_json: data.response_body_json ?? null,
    response_body_truncated: data.response_body_truncated ? 1 : 0,
    ttfb_ms: data.ttfb_ms ?? null,
    duration_ms: data.duration_ms ?? null,
    body_size_bytes: data.body_size_bytes ?? null,
    source: data.source ?? null,
    capture_success: data.capture_success === 0 || data.capture_success === false ? 0 : 1,
  });
  return result.lastInsertRowid;
}

export function getNetworkResponse(db, id) {
  return stmts(db).selectById.get(id);
}

export function getNetworkResponseByRequestId(db, networkRequestId) {
  return stmts(db).selectByRequest.get(networkRequestId);
}
