/**
 * storage/writers/correlations.js
 * CRUD helpers for the correlations table.
 */

function prepare(db) {
  return {
    insert: db.prepare(`
      INSERT INTO correlations
        (interaction_id, network_request_id, resulting_ax_snapshot_id,
         correlation_type, confidence_score, inferred_by, created_at)
      VALUES
        (@interaction_id, @network_request_id, @resulting_ax_snapshot_id,
         @correlation_type, @confidence_score, @inferred_by, @created_at)
    `),
    selectById: db.prepare(`SELECT * FROM correlations WHERE id = ?`),
    selectByInteraction: db.prepare(`
      SELECT * FROM correlations WHERE interaction_id = ? ORDER BY created_at
    `),
    selectByNetworkRequest: db.prepare(`
      SELECT * FROM correlations WHERE network_request_id = ? ORDER BY created_at
    `),
    existsByInteractionAndRequest: db.prepare(`
      SELECT 1 FROM correlations
      WHERE interaction_id = ? AND network_request_id = ?
      LIMIT 1
    `),
    statsBySession: db.prepare(`
      SELECT
        COUNT(*) AS total,
        correlation_type,
        COUNT(*) AS type_count
      FROM correlations c
      LEFT JOIN interactions i ON c.interaction_id = i.id
      LEFT JOIN network_requests nr ON c.network_request_id = nr.id
      LEFT JOIN ax_snapshots ax ON c.resulting_ax_snapshot_id = ax.id
      WHERE
        (i.target_session_id = ? OR nr.target_session_id = ? OR ax.target_session_id = ?)
      GROUP BY correlation_type
    `),
    totalBySession: db.prepare(`
      SELECT COUNT(*) AS total
      FROM correlations c
      LEFT JOIN interactions i ON c.interaction_id = i.id
      LEFT JOIN network_requests nr ON c.network_request_id = nr.id
      LEFT JOIN ax_snapshots ax ON c.resulting_ax_snapshot_id = ax.id
      WHERE
        (i.target_session_id = ? OR nr.target_session_id = ? OR ax.target_session_id = ?)
    `),
  };
}

const _cache = new WeakMap();
function stmts(db) {
  if (!_cache.has(db)) _cache.set(db, prepare(db));
  return _cache.get(db);
}

/**
 * Insert a correlation row and return its id.
 * @param {import('better-sqlite3').Database} db
 * @param {object} data
 * @returns {number}
 */
export function insertCorrelation(db, data) {
  const result = stmts(db).insert.run({
    interaction_id: data.interaction_id ?? null,
    network_request_id: data.network_request_id ?? null,
    resulting_ax_snapshot_id: data.resulting_ax_snapshot_id ?? null,
    correlation_type: data.correlation_type ?? null,
    confidence_score: data.confidence_score ?? null,
    inferred_by: data.inferred_by ?? null,
    created_at: data.created_at ?? new Date().toISOString(),
  });
  return Number(result.lastInsertRowid);
}

/**
 * @param {import('better-sqlite3').Database} db
 * @param {number} id
 */
export function getCorrelation(db, id) {
  return stmts(db).selectById.get(id);
}

/**
 * @param {import('better-sqlite3').Database} db
 * @param {number} interactionId
 */
export function getCorrelationsByInteraction(db, interactionId) {
  return stmts(db).selectByInteraction.all(interactionId);
}

/**
 * @param {import('better-sqlite3').Database} db
 * @param {number} networkRequestId
 */
export function getCorrelationsByRequest(db, networkRequestId) {
  return stmts(db).selectByNetworkRequest.all(networkRequestId);
}

/**
 * Check whether a correlation between the given interaction and network request already exists.
 * @param {import('better-sqlite3').Database} db
 * @param {number|null} interactionId
 * @param {number|null} networkRequestId
 * @returns {boolean}
 */
export function correlationExists(db, interactionId, networkRequestId) {
  if (interactionId == null || networkRequestId == null) return false;
  const row = stmts(db).existsByInteractionAndRequest.get(interactionId, networkRequestId);
  return row != null;
}

/**
 * Return aggregate stats for all correlations associated with a target session.
 * @param {import('better-sqlite3').Database} db
 * @param {number} targetSessionId
 * @returns {{ total: number, byType: Record<string, number> }}
 */
export function getCorrelationStats(db, targetSessionId) {
  const totalRow = stmts(db).totalBySession.get(targetSessionId, targetSessionId, targetSessionId);
  const total = totalRow?.total ?? 0;

  const rows = stmts(db).statsBySession.all(targetSessionId, targetSessionId, targetSessionId);
  const byType = {};
  for (const row of rows) {
    byType[row.correlation_type] = (byType[row.correlation_type] ?? 0) + row.type_count;
  }

  return { total, byType };
}

// ── Legacy aliases (kept for backwards compat) ──────────────────────────────

/** @deprecated Use getCorrelationsByInteraction */
export const listCorrelationsByInteraction = getCorrelationsByInteraction;

/** @deprecated Use getCorrelationsByRequest */
export const listCorrelationsByNetworkRequest = getCorrelationsByRequest;
