/**
 * storage/writers/page-visits.js
 * CRUD helpers for the page_visits table.
 */

function prepare(db) {
  return {
    insert: db.prepare(`
      INSERT INTO page_visits
        (browser_session_id, target_session_id, tab_target_id, frame_id, loader_id,
         url, domain, title, navigation_type, referrer_url, started_at, ended_at)
      VALUES
        (@browser_session_id, @target_session_id, @tab_target_id, @frame_id, @loader_id,
         @url, @domain, @title, @navigation_type, @referrer_url, @started_at, @ended_at)
    `),
    updateEnd: db.prepare(`
      UPDATE page_visits SET ended_at = @ended_at WHERE id = @id
    `),
    updateTitle: db.prepare(`
      UPDATE page_visits SET title = @title WHERE id = @id
    `),
    selectById: db.prepare(`SELECT * FROM page_visits WHERE id = ?`),
    selectByTargetSession: db.prepare(`
      SELECT * FROM page_visits WHERE target_session_id = ? ORDER BY started_at DESC
    `),
    selectLatestByTargetSession: db.prepare(`
      SELECT * FROM page_visits WHERE target_session_id = ? ORDER BY started_at DESC LIMIT 1
    `),
    selectActiveByTargetSession: db.prepare(`
      SELECT * FROM page_visits WHERE target_session_id = ? AND ended_at IS NULL ORDER BY started_at DESC
    `),
  };
}

const _cache = new WeakMap();
function stmts(db) {
  if (!_cache.has(db)) _cache.set(db, prepare(db));
  return _cache.get(db);
}

export function insertPageVisit(db, data) {
  const result = stmts(db).insert.run({
    browser_session_id: data.browser_session_id,
    target_session_id: data.target_session_id,
    tab_target_id: data.tab_target_id ?? null,
    frame_id: data.frame_id ?? null,
    loader_id: data.loader_id ?? null,
    url: data.url,
    domain: data.domain ?? null,
    title: data.title ?? null,
    navigation_type: data.navigation_type ?? null,
    referrer_url: data.referrer_url ?? null,
    started_at: data.started_at,
    ended_at: data.ended_at ?? null,
  });
  return result.lastInsertRowid;
}

export function updatePageVisitEnd(db, id, endedAt) {
  stmts(db).updateEnd.run({ id, ended_at: endedAt });
}

export function updatePageVisitTitle(db, id, title) {
  stmts(db).updateTitle.run({ id, title });
}

export function getPageVisit(db, id) {
  return stmts(db).selectById.get(id);
}

export function listPageVisitsByTargetSession(db, targetSessionId) {
  return stmts(db).selectByTargetSession.all(targetSessionId);
}

export function getLatestPageVisitForTarget(db, targetSessionId) {
  return stmts(db).selectLatestByTargetSession.get(targetSessionId);
}

export function getActivePageVisits(db, targetSessionId) {
  return stmts(db).selectActiveByTargetSession.all(targetSessionId);
}
