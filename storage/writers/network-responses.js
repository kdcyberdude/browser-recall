/**
 * storage/writers/network-responses.js
 * CRUD helpers for the network_responses table.
 *
 * Content-hash deduplication:
 *   On every insert, a SHA-256 prefix (first 32 hex chars) of the raw response
 *   body is computed and stored in content_hash. If a response with the same
 *   hash already exists in the DB (cross-session), the new row stores a
 *   dedupe_of_response_id pointer and omits the body text, keeping relational
 *   integrity intact while storing body text only once.
 */

import { createHash } from 'node:crypto';

/** @param {string|null|undefined} body */
function computeContentHash(body) {
  if (!body) return null;
  return createHash('sha256').update(body).digest('hex').slice(0, 32);
}

function prepare(db) {
  return {
    insert: db.prepare(`
      INSERT INTO network_responses
        (network_request_id, status_code, status_text, mime_type, response_headers,
         response_body, response_body_json, response_body_truncated, ttfb_ms,
         duration_ms, body_size_bytes, source, capture_success,
         content_hash, dedupe_of_response_id)
      VALUES
        (@network_request_id, @status_code, @status_text, @mime_type, @response_headers,
         @response_body, @response_body_json, @response_body_truncated, @ttfb_ms,
         @duration_ms, @body_size_bytes, @source, @capture_success,
         @content_hash, @dedupe_of_response_id)
    `),
    findByHash: db.prepare(`
      SELECT id FROM network_responses
      WHERE content_hash = @hash AND dedupe_of_response_id IS NULL
      ORDER BY id DESC
      LIMIT 1
    `),
    selectById: db.prepare(`SELECT * FROM network_responses WHERE id = ?`),
    selectByRequest: db.prepare(`
      SELECT * FROM network_responses WHERE network_request_id = ?
    `),
    // Follow a dedupe pointer to the row that holds the actual body
    resolveBody: db.prepare(`
      SELECT r2.response_body, r2.response_body_json
      FROM   network_responses r1
      JOIN   network_responses r2 ON r2.id = r1.dedupe_of_response_id
      WHERE  r1.id = ?
    `),
  };
}

const _cache = new WeakMap();
function stmts(db) {
  if (!_cache.has(db)) _cache.set(db, prepare(db));
  return _cache.get(db);
}

export function insertNetworkResponse(db, data) {
  const hash = computeContentHash(data.response_body);

  let dedupeOfId = null;
  let storedBody = data.response_body ?? null;
  let storedBodyJson = data.response_body_json ?? null;

  // If we already have a row with this hash, create a pointer row (omit body)
  if (hash && data.response_body) {
    const existing = stmts(db).findByHash.get({ hash });
    if (existing) {
      dedupeOfId = existing.id;
      storedBody = null;
      storedBodyJson = null;
    }
  }

  const result = stmts(db).insert.run({
    network_request_id:      data.network_request_id,
    status_code:             data.status_code ?? null,
    status_text:             data.status_text ?? null,
    mime_type:               data.mime_type ?? null,
    response_headers:        data.response_headers ?? null,
    response_body:           storedBody,
    response_body_json:      storedBodyJson,
    response_body_truncated: data.response_body_truncated ? 1 : 0,
    ttfb_ms:                 data.ttfb_ms ?? null,
    duration_ms:             data.duration_ms ?? null,
    body_size_bytes:         data.body_size_bytes ?? null,
    source:                  data.source ?? null,
    capture_success:         data.capture_success === 0 || data.capture_success === false ? 0 : 1,
    content_hash:            hash,
    dedupe_of_response_id:   dedupeOfId,
  });
  return result.lastInsertRowid;
}

export function getNetworkResponse(db, id) {
  return stmts(db).selectById.get(id);
}

export function getNetworkResponseByRequestId(db, networkRequestId) {
  return stmts(db).selectByRequest.get(networkRequestId);
}

/**
 * Resolve the body text for a response, following the dedupe pointer if needed.
 * Returns { response_body, response_body_json } or null.
 *
 * @param {import('better-sqlite3').Database} db
 * @param {number} responseId
 * @returns {{ response_body: string|null, response_body_json: string|null }|null}
 */
export function resolveResponseBody(db, responseId) {
  const row = stmts(db).selectById.get(responseId);
  if (!row) return null;
  if (row.dedupe_of_response_id) {
    const resolved = stmts(db).resolveBody.get(responseId);
    return resolved ?? { response_body: null, response_body_json: null };
  }
  return { response_body: row.response_body, response_body_json: row.response_body_json };
}
