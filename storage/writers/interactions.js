/**
 * storage/writers/interactions.js
 * CRUD helpers for the interactions table.
 */

function prepare(db) {
  return {
    insert: db.prepare(`
      INSERT INTO interactions
        (page_visit_id, target_session_id, frame_id, type, timestamp,
         element_role, element_name, element_text, element_tag, element_path,
         element_href, field_label, field_type, field_value, key, modifiers, x, y)
      VALUES
        (@page_visit_id, @target_session_id, @frame_id, @type, @timestamp,
         @element_role, @element_name, @element_text, @element_tag, @element_path,
         @element_href, @field_label, @field_type, @field_value, @key, @modifiers, @x, @y)
    `),
    selectById: db.prepare(`SELECT * FROM interactions WHERE id = ?`),
    selectByPageVisit: db.prepare(`
      SELECT * FROM interactions WHERE page_visit_id = ? ORDER BY timestamp
    `),
    selectRecentUncorrelated: db.prepare(`
      SELECT i.*
      FROM interactions i
      WHERE i.target_session_id = @target_session_id
        AND i.timestamp >= @since_ts
        AND NOT EXISTS (
          SELECT 1 FROM correlations c WHERE c.interaction_id = i.id
        )
      ORDER BY i.timestamp
    `),
  };
}

const _cache = new WeakMap();
function stmts(db) {
  if (!_cache.has(db)) _cache.set(db, prepare(db));
  return _cache.get(db);
}

export function insertInteraction(db, data) {
  const result = stmts(db).insert.run({
    page_visit_id: data.page_visit_id ?? null,
    target_session_id: data.target_session_id ?? null,
    frame_id: data.frame_id ?? null,
    type: data.type,
    timestamp: data.timestamp,
    element_role: data.element_role ?? null,
    element_name: data.element_name ?? null,
    element_text: data.element_text ?? null,
    element_tag: data.element_tag ?? null,
    element_path: data.element_path ?? null,
    element_href: data.element_href ?? null,
    field_label: data.field_label ?? null,
    field_type: data.field_type ?? null,
    field_value: data.field_value ?? null,
    key: data.key ?? null,
    modifiers: data.modifiers ?? null,
    x: data.x ?? null,
    y: data.y ?? null,
  });
  return result.lastInsertRowid;
}

export function getInteraction(db, id) {
  return stmts(db).selectById.get(id);
}

export function listInteractionsByPageVisit(db, pageVisitId) {
  return stmts(db).selectByPageVisit.all(pageVisitId);
}

/** Alias matching spec naming. */
export const getInteractionsByPageVisit = listInteractionsByPageVisit;

/**
 * Get recent interactions for a target session that have not yet been correlated,
 * going back `sinceMs` milliseconds from now.
 *
 * @param {import('better-sqlite3').Database} db
 * @param {number} targetSessionId
 * @param {number} sinceMs  — look-back window in ms (e.g. 30_000)
 * @returns {object[]}
 */
export function getRecentUncorrelatedInteractions(db, targetSessionId, sinceMs) {
  const sinceTs = new Date(Date.now() - sinceMs).toISOString();
  return stmts(db).selectRecentUncorrelated.all({
    target_session_id: targetSessionId,
    since_ts: sinceTs,
  });
}
