/**
 * storage/writers/cookies.js
 * CRUD helpers for cookie_snapshots and cookies tables.
 */

function prepare(db) {
  return {
    insertSnapshot: db.prepare(`
      INSERT INTO cookie_snapshots (browser_session_id, captured_at, trigger, cookie_count)
      VALUES (@browser_session_id, @captured_at, @trigger, @cookie_count)
    `),
    insertCookie: db.prepare(`
      INSERT INTO cookies
        (snapshot_id, name, value, domain, path, expires, http_only, secure, same_site, session)
      VALUES
        (@snapshot_id, @name, @value, @domain, @path, @expires, @http_only, @secure, @same_site, @session)
    `),
    updateSnapshotCount: db.prepare(`
      UPDATE cookie_snapshots SET cookie_count = @cookie_count WHERE id = @id
    `),
    selectSnapshotById: db.prepare(`SELECT * FROM cookie_snapshots WHERE id = ?`),
    selectCookiesBySnapshot: db.prepare(`SELECT * FROM cookies WHERE snapshot_id = ?`),
    selectLatestSnapshot: db.prepare(`
      SELECT * FROM cookie_snapshots WHERE browser_session_id = ? ORDER BY captured_at DESC LIMIT 1
    `),
  };
}

const _cache = new WeakMap();
function stmts(db) {
  if (!_cache.has(db)) _cache.set(db, prepare(db));
  return _cache.get(db);
}

export function insertCookieSnapshot(db, data) {
  const result = stmts(db).insertSnapshot.run({
    browser_session_id: data.browser_session_id,
    captured_at: data.captured_at,
    trigger: data.trigger ?? null,
    cookie_count: data.cookie_count ?? 0,
  });
  return result.lastInsertRowid;
}

export function insertCookie(db, data) {
  const result = stmts(db).insertCookie.run({
    snapshot_id: data.snapshot_id,
    name: data.name ?? null,
    value: data.value ?? null,
    domain: data.domain ?? null,
    path: data.path ?? null,
    expires: data.expires ?? null,
    http_only: data.http_only ? 1 : 0,
    secure: data.secure ? 1 : 0,
    same_site: data.same_site ?? null,
    session: data.session ? 1 : 0,
  });
  return result.lastInsertRowid;
}

export function updateCookieSnapshotCount(db, id, cookieCount) {
  stmts(db).updateSnapshotCount.run({ id, cookie_count: cookieCount });
}

export function getCookieSnapshot(db, id) {
  return stmts(db).selectSnapshotById.get(id);
}

export function listCookiesBySnapshot(db, snapshotId) {
  return stmts(db).selectCookiesBySnapshot.all(snapshotId);
}

export function getLatestCookieSnapshot(db, browserSessionId) {
  return stmts(db).selectLatestSnapshot.get(browserSessionId);
}

/** Alias used by tests */
export const getCookiesForSnapshot = listCookiesBySnapshot;
