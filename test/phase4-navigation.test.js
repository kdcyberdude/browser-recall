/**
 * test/phase4-navigation.test.js
 *
 * Phase 4 — Navigation Model and Identity tests.
 * Run with: node --test test/phase4-navigation.test.js
 */

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { NavigationTracker } from '../daemon/navigation-tracker.js';
import { NetworkInspector } from '../daemon/network-inspector.js';
import { createIsolatedDb } from '../storage/db.js';
import { insertBrowserSession } from '../storage/writers/browser-sessions.js';
import { insertTargetSession } from '../storage/writers/target-sessions.js';
import {
  insertPageVisit,
  updatePageVisitEnd,
  getPageVisit,
  getActivePageVisits,
} from '../storage/writers/page-visits.js';

// ── Helpers ───────────────────────────────────────────────────────────────────

const DEFAULT_CONFIG = {
  capture: { maxBodySizeBytes: 512 * 1024 },
};

/** Create an isolated DB with browser_session + target_session rows. */
function makeDb() {
  const db = createIsolatedDb(':memory:');
  const browserSessionId = Number(
    insertBrowserSession(db, {
      browser_name: 'test-browser',
      started_at: new Date().toISOString(),
    })
  );
  const targetSessionDbId = Number(
    insertTargetSession(db, {
      browser_session_id: browserSessionId,
      target_id: 'test-target',
      target_type: 'page',
      attached_at: new Date().toISOString(),
    })
  );
  return { db, browserSessionId, targetSessionDbId };
}

/**
 * Build a NavigationTracker attached to a fresh session.
 * Returns tracker, session helpers, and db references.
 */
function makeTracker(config = DEFAULT_CONFIG) {
  const { db, browserSessionId, targetSessionDbId } = makeDb();
  const tracker = new NavigationTracker(config, db);

  const cdpCalls = [];
  const cdpSend = async (method, params) => {
    cdpCalls.push({ method, params });
    if (method === 'Runtime.evaluate') {
      return { result: { value: 'Test Page Title' } };
    }
    return {};
  };

  const sessionId = 'session-1';
  tracker.attachToSession({
    sessionId,
    browserSessionId,
    targetSessionDbId,
    cdpSend,
  });

  return { tracker, db, browserSessionId, targetSessionDbId, sessionId, cdpCalls, cdpSend };
}

/** Fire a CDP event directly through the tracker. */
function fireEvent(tracker, sessionId, method, params) {
  tracker.handleSessionEvent(sessionId, method, params);
}

/** Minimal Page.frameNavigated params for main frame navigation. */
function makeFrameNavigated(overrides = {}) {
  return {
    frame: {
      id: 'frame-1',
      url: 'https://example.com/page',
      loaderId: 'loader-1',
      ...overrides.frame,
    },
    type: overrides.type ?? 'Navigation',
    ...overrides,
  };
}

/** Wait for a predicate to become true (polling). */
async function waitFor(predicate, ms = 2000, interval = 20) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, interval));
  }
  throw new Error('waitFor timed out');
}

// ── Tests ─────────────────────────────────────────────────────────────────────

// 1. NavigationTracker instantiation
describe('NavigationTracker: instantiation', () => {
  it('creates without error', () => {
    const { db } = makeDb();
    const tracker = new NavigationTracker(DEFAULT_CONFIG, db);
    assert.ok(tracker, 'tracker should be created');
    assert.equal(tracker.pageVisitCount, 0);
    db.close();
  });
});

// 2. Full page navigation — Page.frameNavigated inserts page_visit row
describe('NavigationTracker: full page navigation', () => {
  let tracker, db, targetSessionDbId, sessionId;

  beforeEach(() => {
    ({ tracker, db, targetSessionDbId, sessionId } = makeTracker());
  });

  afterEach(() => { db.close(); });

  it('inserts a page_visit row on Page.frameNavigated for main frame', () => {
    assert.equal(tracker.pageVisitCount, 0);

    fireEvent(tracker, sessionId, 'Page.frameNavigated', makeFrameNavigated());

    assert.equal(tracker.pageVisitCount, 1);
    const row = db.prepare('SELECT * FROM page_visits ORDER BY id DESC LIMIT 1').get();
    assert.ok(row, 'page_visit row should exist');
    assert.equal(row.url, 'https://example.com/page');
    assert.equal(row.domain, 'example.com');
    assert.equal(row.navigation_type, 'full');
    assert.ok(row.started_at, 'started_at should be set');
    assert.equal(row.ended_at, null, 'ended_at should be null for active visit');
    assert.equal(row.target_session_id, targetSessionDbId);
  });

  it('domain is correctly extracted from URL', () => {
    fireEvent(tracker, sessionId, 'Page.frameNavigated', makeFrameNavigated({
      frame: { id: 'frame-1', url: 'https://www.github.com/user/repo', loaderId: 'loader-1' },
    }));

    const row = db.prepare('SELECT * FROM page_visits ORDER BY id DESC LIMIT 1').get();
    assert.equal(row.domain, 'www.github.com');
  });
});

// 3. SPA navigation — Page.navigatedWithinDocument
describe('NavigationTracker: SPA navigation', () => {
  let tracker, db, sessionId;

  beforeEach(() => {
    ({ tracker, db, sessionId } = makeTracker());
  });

  afterEach(() => { db.close(); });

  it('ends previous visit and creates new one with navigation_type=spa', () => {
    // Start with a full navigation
    fireEvent(tracker, sessionId, 'Page.frameNavigated', makeFrameNavigated({
      frame: { id: 'frame-1', url: 'https://spa.example.com/', loaderId: 'loader-1' },
    }));

    const firstVisit = db.prepare('SELECT * FROM page_visits ORDER BY id ASC LIMIT 1').get();
    assert.ok(firstVisit, 'first page visit should exist');
    assert.equal(firstVisit.ended_at, null, 'first visit should still be active before SPA nav');

    // SPA navigation
    fireEvent(tracker, sessionId, 'Page.navigatedWithinDocument', {
      frameId: 'frame-1',
      url: 'https://spa.example.com/about',
    });

    assert.equal(tracker.pageVisitCount, 2);

    const allVisits = db.prepare('SELECT * FROM page_visits ORDER BY id ASC').all();
    assert.equal(allVisits.length, 2);

    // First visit should now have ended_at set
    const updatedFirst = db.prepare('SELECT * FROM page_visits WHERE id = ?').get(firstVisit.id);
    assert.ok(updatedFirst.ended_at, 'first visit should have ended_at after SPA nav');

    // Second visit should have navigation_type=spa
    const secondVisit = allVisits[1];
    assert.equal(secondVisit.navigation_type, 'spa');
    assert.equal(secondVisit.url, 'https://spa.example.com/about');
    assert.equal(secondVisit.ended_at, null, 'new SPA visit should be active');
  });
});

// 4. Multiple navigations — each visit gets ended_at set correctly
describe('NavigationTracker: multiple navigations', () => {
  let tracker, db, sessionId;

  beforeEach(() => {
    ({ tracker, db, sessionId } = makeTracker());
  });

  afterEach(() => { db.close(); });

  it('each navigation ends the previous visit', () => {
    // First navigation
    fireEvent(tracker, sessionId, 'Page.frameNavigated', makeFrameNavigated({
      frame: { id: 'frame-1', url: 'https://example.com/page1', loaderId: 'loader-1' },
    }));

    // Second navigation
    fireEvent(tracker, sessionId, 'Page.frameNavigated', makeFrameNavigated({
      frame: { id: 'frame-1', url: 'https://example.com/page2', loaderId: 'loader-2' },
    }));

    // Third navigation
    fireEvent(tracker, sessionId, 'Page.frameNavigated', makeFrameNavigated({
      frame: { id: 'frame-1', url: 'https://example.com/page3', loaderId: 'loader-3' },
    }));

    assert.equal(tracker.pageVisitCount, 3);

    const visits = db.prepare('SELECT * FROM page_visits ORDER BY id ASC').all();
    assert.equal(visits.length, 3);

    // First two visits should have ended_at
    assert.ok(visits[0].ended_at, 'first visit should have ended_at');
    assert.ok(visits[1].ended_at, 'second visit should have ended_at');
    // Third (current) visit should still be active
    assert.equal(visits[2].ended_at, null, 'third (current) visit should be active');
  });
});

// 5. Title capture — Page.loadEventFired triggers Runtime.evaluate
describe('NavigationTracker: title capture on load event', () => {
  let tracker, db, sessionId, cdpCalls;

  beforeEach(() => {
    ({ tracker, db, sessionId, cdpCalls } = makeTracker());
  });

  afterEach(() => { db.close(); });

  it('calls Runtime.evaluate to get document.title after loadEventFired', async () => {
    fireEvent(tracker, sessionId, 'Page.frameNavigated', makeFrameNavigated());

    const visit = db.prepare('SELECT * FROM page_visits ORDER BY id DESC LIMIT 1').get();
    assert.ok(visit, 'page_visit should exist');
    assert.equal(visit.title, null, 'title should be null before load event');

    fireEvent(tracker, sessionId, 'Page.loadEventFired', { timestamp: Date.now() / 1000 });

    // Wait for the async cdpSend + DB update to complete
    await waitFor(() => {
      const updated = db.prepare('SELECT * FROM page_visits WHERE id = ?').get(visit.id);
      return updated.title === 'Test Page Title';
    });

    const updated = db.prepare('SELECT * FROM page_visits WHERE id = ?').get(visit.id);
    assert.equal(updated.title, 'Test Page Title');

    // Verify Runtime.evaluate was called
    const evalCall = cdpCalls.find((c) => c.method === 'Runtime.evaluate');
    assert.ok(evalCall, 'Runtime.evaluate should have been called');
    assert.equal(evalCall.params.expression, 'document.title');
  });
});

// 6. Detach session — active page visits get ended_at
describe('NavigationTracker: detachFromSession ends active visit', () => {
  let tracker, db, sessionId;

  beforeEach(() => {
    ({ tracker, db, sessionId } = makeTracker());
  });

  afterEach(() => { db.close(); });

  it('sets ended_at on current page visit when session is detached', () => {
    fireEvent(tracker, sessionId, 'Page.frameNavigated', makeFrameNavigated());

    const visitBefore = db.prepare('SELECT * FROM page_visits ORDER BY id DESC LIMIT 1').get();
    assert.equal(visitBefore.ended_at, null, 'visit should be active before detach');

    tracker.detachFromSession(sessionId);

    const visitAfter = db.prepare('SELECT * FROM page_visits WHERE id = ?').get(visitBefore.id);
    assert.ok(visitAfter.ended_at, 'visit should have ended_at after detach');
  });

  it('does not crash when detaching a session with no active visit', () => {
    // Detach without any navigation — should not throw
    assert.doesNotThrow(() => {
      tracker.detachFromSession(sessionId);
    });
  });
});

// 7. getActivePageVisitId — returns correct page_visit_id for current session/frame
describe('NavigationTracker: getActivePageVisitId', () => {
  let tracker, db, sessionId;

  beforeEach(() => {
    ({ tracker, db, sessionId } = makeTracker());
  });

  afterEach(() => { db.close(); });

  it('returns current page_visit_id after navigation', () => {
    assert.equal(tracker.getActivePageVisitId(sessionId, 'frame-1', 'loader-1'), null);

    fireEvent(tracker, sessionId, 'Page.frameNavigated', makeFrameNavigated());

    const visitId = tracker.getActivePageVisitId(sessionId, 'frame-1', 'loader-1');
    assert.ok(visitId != null, 'should return a page_visit_id');
    assert.equal(typeof visitId, 'number');

    // Verify it matches the DB row
    const row = db.prepare('SELECT * FROM page_visits WHERE id = ?').get(visitId);
    assert.ok(row, 'row should exist for returned visitId');
    assert.equal(row.url, 'https://example.com/page');
  });
});

// 8. getActivePageVisitId — unknown session returns null safely
describe('NavigationTracker: getActivePageVisitId for unknown session', () => {
  it('returns null for unknown sessionId without throwing', () => {
    const { db } = makeDb();
    const tracker = new NavigationTracker(DEFAULT_CONFIG, db);

    const result = tracker.getActivePageVisitId('unknown-session', 'frame-1', 'loader-1');
    assert.equal(result, null);
    db.close();
  });
});

// 9. Network request page_visit_id linking
describe('NavigationTracker + NetworkInspector: page_visit_id linked to network requests', () => {
  let tracker, inspector, db, browserSessionId, targetSessionDbId, sessionId;

  beforeEach(() => {
    ({ db, browserSessionId, targetSessionDbId } = makeDb());

    tracker = new NavigationTracker(DEFAULT_CONFIG, db);
    inspector = new NetworkInspector(DEFAULT_CONFIG, db);
    inspector.setNavigationTracker(tracker);

    sessionId = 'session-1';

    const cdpSend = async (method) => {
      if (method === 'Network.getResponseBody') {
        return { body: '{"ok":true}', base64Encoded: false };
      }
      if (method === 'Runtime.evaluate') {
        return { result: { value: 'Linked Page' } };
      }
      return {};
    };

    tracker.attachToSession({
      sessionId,
      browserSessionId,
      targetSessionDbId,
      cdpSend,
    });

    inspector.attachToSession({
      sessionId,
      browserSessionId,
      targetSessionDbId,
      cdpSend,
    });
  });

  afterEach(() => { db.close(); });

  it('network request row has page_visit_id set after navigation', async () => {
    // First navigate to a page
    tracker.handleSessionEvent(sessionId, 'Page.frameNavigated', {
      frame: {
        id: 'frame-1',
        url: 'https://example.com/app',
        loaderId: 'loader-1',
      },
      type: 'Navigation',
    });

    const visitId = tracker.getActivePageVisitId(sessionId, 'frame-1', 'loader-1');
    assert.ok(visitId != null, 'page visit should be active');

    // Now fire a network request
    inspector.handleSessionEvent({
      sessionId,
      method: 'Network.requestWillBeSent',
      params: {
        requestId: 'req-1',
        request: {
          url: 'https://api.example.com/data',
          method: 'GET',
          headers: {},
        },
        type: 'Fetch',
        initiator: { type: 'script' },
        timestamp: Date.now() / 1000,
        frameId: 'frame-1',
        loaderId: 'loader-1',
        documentURL: 'https://example.com/app',
      },
    });

    inspector.handleSessionEvent({
      sessionId,
      method: 'Network.responseReceived',
      params: {
        requestId: 'req-1',
        response: {
          url: 'https://api.example.com/data',
          status: 200,
          statusText: 'OK',
          headers: { 'content-type': 'application/json' },
          mimeType: 'application/json',
          timing: null,
        },
      },
    });

    inspector.handleSessionEvent({
      sessionId,
      method: 'Network.loadingFinished',
      params: {
        requestId: 'req-1',
        timestamp: Date.now() / 1000,
        encodedDataLength: 11,
      },
    });

    await waitFor(() => inspector.responseCount === 1);

    const reqRow = db.prepare('SELECT * FROM network_requests WHERE cdp_request_id = ?').get('req-1');
    assert.ok(reqRow, 'network_request row should exist');
    assert.equal(reqRow.page_visit_id, visitId, 'page_visit_id should match active visit');
  });
});

// 10. Subframe navigation — should NOT create a new main page visit
describe('NavigationTracker: subframe navigation does not create main page visit', () => {
  let tracker, db, sessionId;

  beforeEach(() => {
    ({ tracker, db, sessionId } = makeTracker());
  });

  afterEach(() => { db.close(); });

  it('subframe Page.frameNavigated (with parentId) does not create a page_visit row', () => {
    // First, a main frame navigation
    fireEvent(tracker, sessionId, 'Page.frameNavigated', makeFrameNavigated({
      frame: { id: 'frame-main', url: 'https://example.com/', loaderId: 'loader-main' },
    }));

    assert.equal(tracker.pageVisitCount, 1);
    const mainVisitId = tracker.getActivePageVisitId(sessionId, 'frame-main', 'loader-main');

    // Now a subframe navigation (has parentId)
    fireEvent(tracker, sessionId, 'Page.frameNavigated', {
      frame: {
        id: 'frame-child',
        parentId: 'frame-main', // this marks it as a subframe
        url: 'https://iframe.example.com/widget',
        loaderId: 'loader-child',
      },
      type: 'Navigation',
    });

    // Page visit count should NOT have increased
    assert.equal(tracker.pageVisitCount, 1, 'subframe should not create a new page visit');

    // The current active page visit should still be the main frame visit
    const currentVisitId = tracker.getActivePageVisitId(sessionId, 'frame-main', 'loader-main');
    assert.equal(currentVisitId, mainVisitId, 'active page visit should remain unchanged');

    // Only one row in DB
    const rows = db.prepare('SELECT * FROM page_visits').all();
    assert.equal(rows.length, 1, 'only one page_visit row should exist');
  });
});

// 11. Referrer URL capture via Network.requestWillBeSent Document type
describe('NavigationTracker: referrer URL captured from Document request', () => {
  let tracker, db, sessionId;

  beforeEach(() => {
    ({ tracker, db, sessionId } = makeTracker());
  });

  afterEach(() => { db.close(); });

  it('referrer_url is populated from Referer header on Document request', () => {
    // Fire a Document-type network request with a Referer header BEFORE the frameNavigated
    // (Captures the referrer for the upcoming navigation)
    fireEvent(tracker, sessionId, 'Network.requestWillBeSent', {
      type: 'Document',
      loaderId: 'loader-next',
      request: {
        url: 'https://example.com/new-page',
        headers: {
          Referer: 'https://example.com/previous-page',
        },
      },
    });

    // Now navigate to the page — this should pick up the referrer
    fireEvent(tracker, sessionId, 'Page.frameNavigated', {
      frame: {
        id: 'frame-1',
        url: 'https://example.com/new-page',
        loaderId: 'loader-next',
      },
      type: 'Navigation',
    });

    const row = db.prepare('SELECT * FROM page_visits ORDER BY id DESC LIMIT 1').get();
    assert.ok(row, 'page_visit row should exist');
    assert.equal(row.referrer_url, 'https://example.com/previous-page');
  });
});

// 12. Domain extraction — hostname correctly extracted
describe('NavigationTracker: domain extraction from various URLs', () => {
  let tracker, db, sessionId;

  beforeEach(() => {
    ({ tracker, db, sessionId } = makeTracker());
  });

  afterEach(() => { db.close(); });

  it('extracts correct domain for standard HTTPS URLs', () => {
    fireEvent(tracker, sessionId, 'Page.frameNavigated', makeFrameNavigated({
      frame: { id: 'frame-1', url: 'https://api.github.com/users', loaderId: 'l1' },
    }));
    const row = db.prepare('SELECT * FROM page_visits ORDER BY id DESC LIMIT 1').get();
    assert.equal(row.domain, 'api.github.com');
  });

  it('domain is null for unparseable URLs like chrome://', () => {
    // chrome:// URLs are skipped entirely — no page_visit row created
    const countBefore = db.prepare('SELECT COUNT(*) as c FROM page_visits').get().c;
    fireEvent(tracker, sessionId, 'Page.frameNavigated', {
      frame: { id: 'frame-1', url: 'chrome://newtab/', loaderId: 'l1' },
      type: 'Navigation',
    });
    const countAfter = db.prepare('SELECT COUNT(*) as c FROM page_visits').get().c;
    assert.equal(countAfter, countBefore, 'chrome:// URLs should not create page_visit rows');
  });

  it('about:blank does not create a page_visit row', () => {
    const countBefore = db.prepare('SELECT COUNT(*) as c FROM page_visits').get().c;
    fireEvent(tracker, sessionId, 'Page.frameNavigated', {
      frame: { id: 'frame-1', url: 'about:blank', loaderId: 'l1' },
      type: 'Navigation',
    });
    const countAfter = db.prepare('SELECT COUNT(*) as c FROM page_visits').get().c;
    assert.equal(countAfter, countBefore, 'about:blank should not create page_visit rows');
  });
});

// 13. page-visits writer — unit tests for CRUD functions
describe('page-visits writer: insertPageVisit, updatePageVisitEnd, getActivePageVisits', () => {
  let db, browserSessionId, targetSessionDbId;

  beforeEach(() => {
    ({ db, browserSessionId, targetSessionDbId } = makeDb());
  });

  afterEach(() => { db.close(); });

  it('insertPageVisit returns a valid row id', () => {
    const id = insertPageVisit(db, {
      browser_session_id: browserSessionId,
      target_session_id: targetSessionDbId,
      url: 'https://example.com/',
      domain: 'example.com',
      navigation_type: 'full',
      started_at: new Date().toISOString(),
    });
    assert.ok(id, 'should return a row id');
    assert.equal(typeof Number(id), 'number');
  });

  it('getPageVisit retrieves the inserted row', () => {
    const id = insertPageVisit(db, {
      browser_session_id: browserSessionId,
      target_session_id: targetSessionDbId,
      url: 'https://test.com/path',
      domain: 'test.com',
      navigation_type: 'full',
      started_at: new Date().toISOString(),
    });

    const row = getPageVisit(db, Number(id));
    assert.ok(row, 'row should be retrievable');
    assert.equal(row.url, 'https://test.com/path');
    assert.equal(row.domain, 'test.com');
    assert.equal(row.ended_at, null);
  });

  it('updatePageVisitEnd sets ended_at', () => {
    const id = Number(insertPageVisit(db, {
      browser_session_id: browserSessionId,
      target_session_id: targetSessionDbId,
      url: 'https://example.com/',
      domain: 'example.com',
      navigation_type: 'full',
      started_at: new Date().toISOString(),
    }));

    const endedAt = new Date().toISOString();
    updatePageVisitEnd(db, id, endedAt);

    const row = getPageVisit(db, id);
    assert.equal(row.ended_at, endedAt, 'ended_at should be updated');
  });

  it('getActivePageVisits returns only visits with no ended_at', () => {
    const now = new Date().toISOString();

    // Insert two visits: one active, one ended
    const activeId = Number(insertPageVisit(db, {
      browser_session_id: browserSessionId,
      target_session_id: targetSessionDbId,
      url: 'https://example.com/active',
      domain: 'example.com',
      navigation_type: 'full',
      started_at: now,
    }));

    const endedId = Number(insertPageVisit(db, {
      browser_session_id: browserSessionId,
      target_session_id: targetSessionDbId,
      url: 'https://example.com/ended',
      domain: 'example.com',
      navigation_type: 'full',
      started_at: now,
      ended_at: now,
    }));

    const active = getActivePageVisits(db, targetSessionDbId);
    assert.equal(active.length, 1, 'only one active visit should be returned');
    assert.equal(active[0].id, activeId, 'active visit id should match');
    assert.ok(!active.find((v) => v.id === endedId), 'ended visit should not be in active list');
  });

  it('insertPageVisit stores optional fields correctly', () => {
    const id = Number(insertPageVisit(db, {
      browser_session_id: browserSessionId,
      target_session_id: targetSessionDbId,
      url: 'https://shop.example.com/product',
      domain: 'shop.example.com',
      title: 'Product Page',
      navigation_type: 'spa',
      referrer_url: 'https://shop.example.com/category',
      frame_id: 'frame-abc',
      loader_id: 'loader-xyz',
      started_at: new Date().toISOString(),
    }));

    const row = getPageVisit(db, id);
    assert.equal(row.title, 'Product Page');
    assert.equal(row.navigation_type, 'spa');
    assert.equal(row.referrer_url, 'https://shop.example.com/category');
    assert.equal(row.frame_id, 'frame-abc');
    assert.equal(row.loader_id, 'loader-xyz');
  });
});
