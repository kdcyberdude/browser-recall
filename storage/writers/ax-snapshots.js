/**
 * storage/writers/ax-snapshots.js
 * CRUD helpers for the ax_snapshots table.
 */

function prepare(db) {
  return {
    insert: db.prepare(`
      INSERT INTO ax_snapshots
        (page_visit_id, target_session_id, frame_id, captured_at, trigger, tree_text, node_count, snapshot_hash)
      VALUES
        (@page_visit_id, @target_session_id, @frame_id, @captured_at, @trigger, @tree_text, @node_count, @snapshot_hash)
    `),
    selectById: db.prepare(`SELECT * FROM ax_snapshots WHERE id = ?`),
    selectByPageVisit: db.prepare(`
      SELECT * FROM ax_snapshots WHERE page_visit_id = ? ORDER BY captured_at
    `),
    selectLatestByTarget: db.prepare(`
      SELECT * FROM ax_snapshots WHERE target_session_id = ? ORDER BY captured_at DESC LIMIT 1
    `),
    selectAfterTimestamp: db.prepare(`
      SELECT * FROM ax_snapshots
      WHERE target_session_id = @target_session_id
        AND captured_at > @after_ts
      ORDER BY captured_at
      LIMIT @limit_n
    `),
    selectBeforeTimestamp: db.prepare(`
      SELECT * FROM ax_snapshots
      WHERE target_session_id = @target_session_id
        AND captured_at <= @before_ts
      ORDER BY captured_at DESC
      LIMIT 1
    `),
  };
}

const _cache = new WeakMap();
function stmts(db) {
  if (!_cache.has(db)) _cache.set(db, prepare(db));
  return _cache.get(db);
}

export function insertAxSnapshot(db, data) {
  const result = stmts(db).insert.run({
    page_visit_id: data.page_visit_id ?? null,
    target_session_id: data.target_session_id,
    frame_id: data.frame_id ?? null,
    captured_at: data.captured_at,
    trigger: data.trigger ?? null,
    tree_text: data.tree_text ?? null,
    node_count: data.node_count ?? null,
    snapshot_hash: data.snapshot_hash ?? null,
  });
  return result.lastInsertRowid;
}

export function getAxSnapshot(db, id) {
  return stmts(db).selectById.get(id);
}

export function listAxSnapshotsByPageVisit(db, pageVisitId) {
  return stmts(db).selectByPageVisit.all(pageVisitId);
}

export function getLatestAxSnapshotForTarget(db, targetSessionId) {
  return stmts(db).selectLatestByTarget.get(targetSessionId);
}

/** Alias used by Phase 5 spec / tests. */
export const getLatestAxSnapshot = getLatestAxSnapshotForTarget;

/** Alias matching spec naming. */
export const getAxSnapshotsByPageVisit = listAxSnapshotsByPageVisit;

/**
 * Get AX snapshots for a target session captured after a given timestamp.
 *
 * @param {import('better-sqlite3').Database} db
 * @param {number} targetSessionId
 * @param {string} afterTimestamp  — ISO 8601 string
 * @param {number} [limit=50]
 * @returns {object[]}
 */
export function getSnapshotsAfter(db, targetSessionId, afterTimestamp, limit = 50) {
  return stmts(db).selectAfterTimestamp.all({
    target_session_id: targetSessionId,
    after_ts: afterTimestamp,
    limit_n: limit,
  });
}

/**
 * Get the most recent AX snapshot before or at a given timestamp.
 *
 * @param {import('better-sqlite3').Database} db
 * @param {number} targetSessionId
 * @param {string} beforeTimestamp  — ISO 8601 string
 * @returns {object|undefined}
 */
export function getSnapshotBefore(db, targetSessionId, beforeTimestamp) {
  return stmts(db).selectBeforeTimestamp.get({
    target_session_id: targetSessionId,
    before_ts: beforeTimestamp,
  });
}
