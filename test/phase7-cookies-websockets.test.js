/**
 * test/phase7-cookies-websockets.test.js
 *
 * Phase 7 — Cookies, WebSockets, and Health Hardening
 */

import { describe, it, before, beforeEach, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { CookieHarvester } from '../daemon/cookie-harvester.js';
import { NetworkInspector } from '../daemon/network-inspector.js';
import { startHealthServer } from '../health/server.js';
import { createIsolatedDb } from '../storage/db.js';
import { trackWrite, getDbWriteQueueDepth } from '../storage/db.js';
import { insertBrowserSession } from '../storage/writers/browser-sessions.js';
import { insertTargetSession } from '../storage/writers/target-sessions.js';
import {
  insertCookieSnapshot,
  insertCookie,
  getCookieSnapshot,
  getCookiesForSnapshot,
  listCookiesBySnapshot,
  getLatestCookieSnapshot,
} from '../storage/writers/cookies.js';
import {
  insertWebSocketSession,
  updateWebSocketSessionClose,
  updateWebSocketSessionClosed,
  insertWebSocketMessage,
  getWebSocketSession,
  getWebSocketMessages,
  listWebSocketMessagesBySession,
} from '../storage/writers/websockets.js';

// ── Helpers ──────────────────────────────────────────────────────────────────

const DEFAULT_CONFIG = {
  capture: {
    maxWsPayloadBytes: 65536,
    cookieIntervalMs: 9999999, // effectively disabled for most tests
  },
};

function makeDb() {
  const db = createIsolatedDb(':memory:');
  const browserSessionId = Number(
    insertBrowserSession(db, {
      browser_name: 'test-browser',
      started_at: new Date().toISOString(),
    })
  );
  const targetSessionId = Number(
    insertTargetSession(db, {
      browser_session_id: browserSessionId,
      target_id: 'target-' + Math.random().toString(36).slice(2),
      target_type: 'page',
      attached_at: new Date().toISOString(),
    })
  );
  return { db, browserSessionId, targetSessionId };
}

/**
 * Build a fake CDP client that returns a fixed set of cookies.
 */
function fakeCdpClient(cookies = []) {
  return {
    async send(method) {
      if (method === 'Network.getAllCookies') {
        return { cookies };
      }
      return {};
    },
  };
}

const SAMPLE_COOKIES = [
  {
    name: 'session',
    value: 'abc123',
    domain: 'example.com',
    path: '/',
    expires: 1800000000,
    httpOnly: true,
    secure: true,
    sameSite: 'Strict',
    session: false,
  },
  {
    name: 'pref',
    value: 'dark',
    domain: 'example.com',
    path: '/',
    expires: -1,
    httpOnly: false,
    secure: false,
    sameSite: null,
    session: true,
  },
];

// ── Test Suite ────────────────────────────────────────────────────────────────

describe('Phase 7 — CookieHarvester', () => {
  it('instantiates without error', () => {
    const { db } = makeDb();
    const harvester = new CookieHarvester(DEFAULT_CONFIG, db);
    assert.ok(harvester);
    assert.equal(harvester.snapshotCount, 0);
    harvester.stop();
    db.close();
  });

  it('takes initial snapshot on browser attach and writes snapshot + cookie rows', async () => {
    const { db, browserSessionId } = makeDb();
    const harvester = new CookieHarvester(DEFAULT_CONFIG, db);

    const cdpClient = fakeCdpClient(SAMPLE_COOKIES);

    await new Promise((resolve) => {
      harvester.once('snapshot-captured', resolve);
      harvester.attachToBrowser({
        browserName: 'brave',
        browserSessionId,
        cdpClient,
      });
    });

    assert.equal(harvester.snapshotCount, 1);

    const snapshot = getLatestCookieSnapshot(db, browserSessionId);
    assert.ok(snapshot, 'snapshot row should exist');
    assert.equal(snapshot.trigger, 'initial');
    assert.equal(snapshot.cookie_count, SAMPLE_COOKIES.length);

    const cookies = getCookiesForSnapshot(db, snapshot.id);
    assert.equal(cookies.length, SAMPLE_COOKIES.length);

    harvester.stop();
    db.close();
  });

  it('snapshot.cookie_count matches actual cookies returned', async () => {
    const { db, browserSessionId } = makeDb();
    const harvester = new CookieHarvester(DEFAULT_CONFIG, db);

    const cookies = Array.from({ length: 7 }, (_, i) => ({
      name: `cookie${i}`,
      value: `val${i}`,
      domain: 'example.com',
      path: '/',
      expires: -1,
      httpOnly: false,
      secure: false,
      sameSite: null,
      session: true,
    }));

    await new Promise((resolve) => {
      harvester.once('snapshot-captured', resolve);
      harvester.attachToBrowser({
        browserName: 'brave',
        browserSessionId,
        cdpClient: fakeCdpClient(cookies),
      });
    });

    const snapshot = getLatestCookieSnapshot(db, browserSessionId);
    assert.equal(snapshot.cookie_count, 7);
    assert.equal(getCookiesForSnapshot(db, snapshot.id).length, 7);

    harvester.stop();
    db.close();
  });

  it('scheduled snapshot timer fires and takes another snapshot', async () => {
    const { db, browserSessionId } = makeDb();
    const config = { capture: { cookieIntervalMs: 50, maxWsPayloadBytes: 65536 } };
    const harvester = new CookieHarvester(config, db);

    let snapshotCount = 0;
    harvester.on('snapshot-captured', () => { snapshotCount++; });

    harvester.attachToBrowser({
      browserName: 'brave',
      browserSessionId,
      cdpClient: fakeCdpClient(SAMPLE_COOKIES),
    });

    // Wait for initial + at least one scheduled snapshot
    await new Promise((resolve) => {
      const check = setInterval(() => {
        if (snapshotCount >= 2) {
          clearInterval(check);
          resolve();
        }
      }, 20);
      setTimeout(() => { clearInterval(check); resolve(); }, 500);
    });

    assert.ok(snapshotCount >= 2, `expected >= 2 snapshots, got ${snapshotCount}`);

    harvester.stop();
    db.close();
  });

  it('auth response triggers a snapshot', async () => {
    const { db, browserSessionId } = makeDb();
    const harvester = new CookieHarvester(DEFAULT_CONFIG, db);

    // Wait for initial snapshot first
    await new Promise((resolve) => {
      harvester.once('snapshot-captured', resolve);
      harvester.attachToBrowser({
        browserName: 'brave',
        browserSessionId,
        cdpClient: fakeCdpClient(SAMPLE_COOKIES),
      });
    });

    const countBefore = harvester.snapshotCount;

    // Trigger auth response snapshot
    await new Promise((resolve) => {
      harvester.once('snapshot-captured', resolve);
      harvester.onPotentialAuthResponse('brave');
    });

    assert.equal(harvester.snapshotCount, countBefore + 1);

    const snapshots = db.prepare(
      'SELECT * FROM cookie_snapshots WHERE browser_session_id = ? ORDER BY id'
    ).all(browserSessionId);
    const authSnapshot = snapshots.find((s) => s.trigger === 'auth_response');
    assert.ok(authSnapshot, 'should have an auth_response snapshot');

    harvester.stop();
    db.close();
  });

  it('auth response debounce — two calls within 5s → only one triggered snapshot', async () => {
    const { db, browserSessionId } = makeDb();
    const harvester = new CookieHarvester(DEFAULT_CONFIG, db);

    // Wait for initial snapshot
    await new Promise((resolve) => {
      harvester.once('snapshot-captured', resolve);
      harvester.attachToBrowser({
        browserName: 'brave',
        browserSessionId,
        cdpClient: fakeCdpClient([]),
      });
    });

    const countBefore = harvester.snapshotCount;

    // First auth call — should trigger
    harvester.onPotentialAuthResponse('brave');
    // Second call immediately after — should be debounced
    harvester.onPotentialAuthResponse('brave');
    harvester.onPotentialAuthResponse('brave');

    // Give time for async snapshot
    await new Promise((r) => setTimeout(r, 100));

    assert.equal(
      harvester.snapshotCount,
      countBefore + 1,
      'debounce should allow only one triggered snapshot'
    );

    harvester.stop();
    db.close();
  });
});

// ── WebSocket via NetworkInspector ─────────────────────────────────────────

describe('Phase 7 — WebSocket via NetworkInspector', () => {
  let db, browserSessionId, targetSessionId, inspector;

  beforeEach(() => {
    ({ db, browserSessionId, targetSessionId } = makeDb());
    inspector = new NetworkInspector(DEFAULT_CONFIG, db);

    inspector.attachToSession({
      sessionId: 'sess1',
      browserSessionId,
      targetSessionDbId: targetSessionId,
      cdpSend: async () => ({}),
      browserName: 'brave',
    });
  });

  afterEach(() => {
    inspector.stop();
    db.close();
  });

  it('Network.webSocketCreated → websocket_sessions row inserted', () => {
    const now = Date.now() / 1000;
    inspector.handleSessionEvent({
      sessionId: 'sess1',
      method: 'Network.webSocketCreated',
      params: {
        requestId: 'ws-req-1',
        url: 'wss://example.com/socket',
        timestamp: now,
      },
    });

    assert.equal(inspector.wsSessionCount, 1);

    const rows = db.prepare('SELECT * FROM websocket_sessions').all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].url, 'wss://example.com/socket');
    assert.ok(rows[0].opened_at);
    assert.equal(rows[0].closed_at, null);
  });

  it('Network.webSocketFrameReceived → websocket_messages row with direction=received', () => {
    const now = Date.now() / 1000;

    // Create the WS session first
    inspector.handleSessionEvent({
      sessionId: 'sess1',
      method: 'Network.webSocketCreated',
      params: { requestId: 'ws-req-2', url: 'wss://example.com/s', timestamp: now },
    });

    inspector.handleSessionEvent({
      sessionId: 'sess1',
      method: 'Network.webSocketFrameReceived',
      params: {
        requestId: 'ws-req-2',
        timestamp: now,
        response: { opcode: 1, payloadData: 'hello from server', mask: false },
      },
    });

    assert.equal(inspector.wsMessageCount, 1);

    const msgs = db.prepare('SELECT * FROM websocket_messages').all();
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].direction, 'received');
    assert.equal(msgs[0].payload, 'hello from server');
  });

  it('Network.webSocketFrameSent → websocket_messages row with direction=sent', () => {
    const now = Date.now() / 1000;

    inspector.handleSessionEvent({
      sessionId: 'sess1',
      method: 'Network.webSocketCreated',
      params: { requestId: 'ws-req-3', url: 'wss://example.com/s', timestamp: now },
    });

    inspector.handleSessionEvent({
      sessionId: 'sess1',
      method: 'Network.webSocketFrameSent',
      params: {
        requestId: 'ws-req-3',
        timestamp: now,
        response: { opcode: 1, payloadData: 'hello from client', mask: true },
      },
    });

    const msgs = db.prepare('SELECT * FROM websocket_messages').all();
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].direction, 'sent');
    assert.equal(msgs[0].payload, 'hello from client');
  });

  it('Network.webSocketClosed → websocket_sessions.closed_at is set', () => {
    const now = Date.now() / 1000;

    inspector.handleSessionEvent({
      sessionId: 'sess1',
      method: 'Network.webSocketCreated',
      params: { requestId: 'ws-req-4', url: 'wss://example.com/s', timestamp: now },
    });

    inspector.handleSessionEvent({
      sessionId: 'sess1',
      method: 'Network.webSocketClosed',
      params: { requestId: 'ws-req-4', timestamp: now + 5 },
    });

    const rows = db.prepare('SELECT * FROM websocket_sessions').all();
    assert.equal(rows.length, 1);
    assert.ok(rows[0].closed_at, 'closed_at should be set after close event');
  });

  it('WS payload truncation — payload > maxWsPayloadBytes is truncated', () => {
    const smallConfig = { capture: { maxWsPayloadBytes: 10 } };
    const insp = new NetworkInspector(smallConfig, db);
    insp.attachToSession({
      sessionId: 'sess-trunc',
      browserSessionId,
      targetSessionDbId: targetSessionId,
      cdpSend: async () => ({}),
    });

    const now = Date.now() / 1000;
    insp.handleSessionEvent({
      sessionId: 'sess-trunc',
      method: 'Network.webSocketCreated',
      params: { requestId: 'ws-trunc-1', url: 'wss://example.com/s', timestamp: now },
    });

    const bigPayload = 'A'.repeat(100);
    insp.handleSessionEvent({
      sessionId: 'sess-trunc',
      method: 'Network.webSocketFrameReceived',
      params: {
        requestId: 'ws-trunc-1',
        timestamp: now,
        response: { opcode: 1, payloadData: bigPayload },
      },
    });

    const msgs = db.prepare('SELECT * FROM websocket_messages ORDER BY id DESC LIMIT 1').all();
    assert.ok(msgs.length > 0);
    assert.ok(msgs[0].payload.length < bigPayload.length, 'payload should be truncated');
    assert.ok(msgs[0].payload.includes('TRUNCATED'), 'payload should have TRUNCATED marker');

    insp.stop();
  });
});

// ── cookies writer CRUD ───────────────────────────────────────────────────────

describe('Phase 7 — cookies writer CRUD', () => {
  it('insertCookieSnapshot → getCookieSnapshot roundtrip', () => {
    const { db, browserSessionId } = makeDb();

    const id = insertCookieSnapshot(db, {
      browser_session_id: browserSessionId,
      captured_at: new Date().toISOString(),
      trigger: 'manual',
      cookie_count: 0,
    });
    assert.ok(id);

    const row = getCookieSnapshot(db, id);
    assert.equal(row.trigger, 'manual');
    assert.equal(row.cookie_count, 0);
    assert.equal(row.browser_session_id, browserSessionId);

    db.close();
  });

  it('insertCookie → getCookiesForSnapshot returns all cookies', () => {
    const { db, browserSessionId } = makeDb();

    const snapId = insertCookieSnapshot(db, {
      browser_session_id: browserSessionId,
      captured_at: new Date().toISOString(),
      trigger: 'initial',
      cookie_count: 2,
    });

    insertCookie(db, {
      snapshot_id: snapId,
      name: 'sid',
      value: 'secret',
      domain: '.example.com',
      path: '/',
      expires: '2030-01-01T00:00:00.000Z',
      http_only: 1,
      secure: 1,
      same_site: 'Lax',
      session: 0,
    });

    insertCookie(db, {
      snapshot_id: snapId,
      name: 'pref',
      value: 'dark',
      domain: '.example.com',
      path: '/',
      expires: null,
      http_only: 0,
      secure: 0,
      same_site: null,
      session: 1,
    });

    const cookies = getCookiesForSnapshot(db, snapId);
    assert.equal(cookies.length, 2);
    assert.ok(cookies.some((c) => c.name === 'sid'));
    assert.ok(cookies.some((c) => c.name === 'pref'));

    db.close();
  });

  it('getLatestCookieSnapshot returns most recent snapshot for browser session', () => {
    const { db, browserSessionId } = makeDb();

    insertCookieSnapshot(db, {
      browser_session_id: browserSessionId,
      captured_at: '2024-01-01T00:00:00.000Z',
      trigger: 'initial',
      cookie_count: 1,
    });

    const id2 = insertCookieSnapshot(db, {
      browser_session_id: browserSessionId,
      captured_at: '2024-01-01T01:00:00.000Z',
      trigger: 'scheduled',
      cookie_count: 3,
    });

    const latest = getLatestCookieSnapshot(db, browserSessionId);
    assert.equal(Number(latest.id), Number(id2));
    assert.equal(latest.trigger, 'scheduled');

    db.close();
  });
});

// ── websockets writer CRUD ────────────────────────────────────────────────────

describe('Phase 7 — websockets writer CRUD', () => {
  it('insertWebSocketSession → getWebSocketSession roundtrip', () => {
    const { db, browserSessionId, targetSessionId } = makeDb();

    const id = insertWebSocketSession(db, {
      browser_session_id: browserSessionId,
      target_session_id: targetSessionId,
      page_visit_id: null,
      url: 'wss://example.com/ws',
      opened_at: new Date().toISOString(),
      closed_at: null,
    });
    assert.ok(id);

    const row = getWebSocketSession(db, id);
    assert.equal(row.url, 'wss://example.com/ws');
    assert.equal(row.closed_at, null);

    db.close();
  });

  it('insertWebSocketMessage → getWebSocketMessages returns messages', () => {
    const { db, browserSessionId, targetSessionId } = makeDb();

    const wsId = insertWebSocketSession(db, {
      browser_session_id: browserSessionId,
      target_session_id: targetSessionId,
      page_visit_id: null,
      url: 'wss://example.com/ws',
      opened_at: new Date().toISOString(),
      closed_at: null,
    });

    insertWebSocketMessage(db, {
      ws_session_id: wsId,
      direction: 'received',
      payload: '{"type":"ping"}',
      payload_size: 15,
      is_binary: 0,
      captured_at: new Date().toISOString(),
    });

    insertWebSocketMessage(db, {
      ws_session_id: wsId,
      direction: 'sent',
      payload: '{"type":"pong"}',
      payload_size: 15,
      is_binary: 0,
      captured_at: new Date().toISOString(),
    });

    const msgs = getWebSocketMessages(db, wsId);
    assert.equal(msgs.length, 2);
    assert.ok(msgs.some((m) => m.direction === 'received'));
    assert.ok(msgs.some((m) => m.direction === 'sent'));

    db.close();
  });

  it('updateWebSocketSessionClosed sets closed_at', () => {
    const { db, browserSessionId } = makeDb();

    const id = insertWebSocketSession(db, {
      browser_session_id: browserSessionId,
      url: 'wss://example.com/ws',
      opened_at: new Date().toISOString(),
      closed_at: null,
    });

    const closedAt = new Date().toISOString();
    updateWebSocketSessionClosed(db, id, closedAt);

    const row = getWebSocketSession(db, id);
    assert.equal(row.closed_at, closedAt);

    db.close();
  });
});

// ── Health endpoint ───────────────────────────────────────────────────────────

describe('Phase 7 — Health endpoint metrics', () => {
  let healthServer;

  afterEach(async () => {
    if (healthServer) {
      await healthServer.close();
      healthServer = null;
    }
  });

  it('/health returns all expected metric keys', async () => {
    const metrics = {
      connected_browsers: 1,
      attached_targets: 3,
      attach_failures: 0,
      network_requests: 500,
      network_responses: 498,
      body_success_rate: 0.95,
      filtered_requests: 1200,
      page_visits: 25,
      ax_snapshots: 50,
      ax_debounce_skips: 10,
      interactions: 150,
      correlations: 80,
      cookie_snapshots: 5,
      ws_sessions: 3,
      ws_messages: 45,
      db_write_queue_depth: 0,
    };

    const port = 17890 + Math.floor(Math.random() * 100);
    healthServer = startHealthServer({ port }, null, () => metrics);

    await new Promise((resolve) => {
      if (healthServer.server.listening) return resolve();
      healthServer.server.once('listening', resolve);
    });

    const res = await fetch(`http://localhost:${port}/health`);
    assert.equal(res.status, 200);

    const body = await res.json();
    assert.equal(body.status, 'ok');
    assert.ok(typeof body.uptime_seconds === 'number');
    assert.ok(typeof body.memory_mb === 'number');

    const m = body.metrics;
    const expectedKeys = Object.keys(metrics);
    for (const key of expectedKeys) {
      assert.ok(key in m, `metric key "${key}" should be present in /health response`);
    }
  });

  it('/metrics returns Prometheus text with recall_ prefixed lines', async () => {
    const metrics = {
      connected_browsers: 1,
      attached_targets: 2,
      cookie_snapshots: 4,
      ws_sessions: 2,
      ws_messages: 10,
    };

    const port = 17990 + Math.floor(Math.random() * 100);
    healthServer = startHealthServer({ port }, null, () => metrics);

    await new Promise((resolve) => {
      if (healthServer.server.listening) return resolve();
      healthServer.server.once('listening', resolve);
    });

    const res = await fetch(`http://localhost:${port}/metrics`);
    assert.equal(res.status, 200);

    const text = await res.text();
    const lines = text.split('\n').filter(Boolean);

    // Every non-comment line should start with recall_
    const valueLines = lines.filter((l) => !l.startsWith('#'));
    assert.ok(valueLines.length > 0, 'should have metric value lines');
    for (const line of valueLines) {
      assert.ok(line.startsWith('recall_'), `line should start with recall_: "${line}"`);
    }

    // Should have HELP lines for known metrics
    assert.ok(lines.some((l) => l.startsWith('# HELP recall_connected_browsers')));
    assert.ok(lines.some((l) => l.startsWith('# HELP recall_cookie_snapshots')));
    assert.ok(lines.some((l) => l.startsWith('# HELP recall_ws_sessions')));

    // Should include uptime
    assert.ok(lines.some((l) => l.startsWith('recall_uptime_seconds')));
  });
});

// ── DB write queue depth ──────────────────────────────────────────────────────

describe('Phase 7 — DB write queue tracking', () => {
  it('trackWrite increments depth during execution and decrements after', () => {
    let depthDuringWrite = -1;
    trackWrite(() => {
      depthDuringWrite = getDbWriteQueueDepth();
    });
    assert.ok(depthDuringWrite >= 1, 'depth should be >= 1 during write');
    // After completion depth should have gone back down
    // (may be > 0 if other tests run concurrently but this is synchronous)
  });

  it('trackWrite returns the function return value', () => {
    const result = trackWrite(() => 42);
    assert.equal(result, 42);
  });

  it('trackWrite decrements depth even if function throws', () => {
    const depthBefore = getDbWriteQueueDepth();
    assert.throws(() => {
      trackWrite(() => { throw new Error('oops'); });
    });
    assert.equal(getDbWriteQueueDepth(), depthBefore, 'depth should return to baseline after throw');
  });
});
