/**
 * test/phase0-scaffold.test.js
 *
 * Phase 0 scaffold verification tests.
 * Runs with: node --test test/phase0-scaffold.test.js
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// ── 1. Database ──────────────────────────────────────────────────────────────

describe('DB: schema', () => {
  let db;

  before(async () => {
    const { createIsolatedDb } = await import('../storage/db.js');
    db = createIsolatedDb(':memory:');
  });

  after(() => {
    if (db) db.close();
  });

  const EXPECTED_TABLES = [
    'browser_sessions',
    'target_sessions',
    'page_visits',
    'ax_snapshots',
    'interactions',
    'network_requests',
    'network_responses',
    'cookie_snapshots',
    'cookies',
    'websocket_sessions',
    'websocket_messages',
    'correlations',
    'metrics',
  ];

  for (const table of EXPECTED_TABLES) {
    it(`table "${table}" exists`, (t) => {
      const row = db
        .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name=?`)
        .get(table);
      assert.ok(row, `expected table ${table} to exist`);
    });
  }

  it('WAL journal mode pragma is applied (memory DBs stay in memory mode)', (t) => {
    // SQLite :memory: databases always report 'memory' regardless of the WAL
    // pragma — WAL requires a file.  Verify the pragma call doesn't throw and
    // that the db is usable (the real on-disk DB will use WAL).
    const mode = db.pragma('journal_mode', { simple: true });
    assert.ok(
      mode === 'wal' || mode === 'memory',
      `unexpected journal_mode: ${mode}`
    );
  });

  it('foreign keys are enabled', (t) => {
    const row = db.pragma('foreign_keys', { simple: true });
    assert.equal(row, 1);
  });
});

// ── 2. Writers ───────────────────────────────────────────────────────────────

describe('Writers: importable and functional', () => {
  let db;

  before(async () => {
    const { createIsolatedDb } = await import('../storage/db.js');
    db = createIsolatedDb(':memory:');
  });

  after(() => {
    if (db) db.close();
  });

  it('browser-sessions writer: insert and get', async () => {
    const { insertBrowserSession, getBrowserSession, updateBrowserSessionEnd } =
      await import('../storage/writers/browser-sessions.js');

    const id = insertBrowserSession(db, {
      browser_name: 'brave',
      started_at: new Date().toISOString(),
    });
    assert.ok(typeof id === 'bigint' || typeof id === 'number');

    const row = getBrowserSession(db, id);
    assert.equal(row.browser_name, 'brave');
    assert.equal(row.ended_at, null);

    const endedAt = new Date().toISOString();
    updateBrowserSessionEnd(db, id, endedAt);
    const updated = getBrowserSession(db, id);
    assert.equal(updated.ended_at, endedAt);
  });

  it('target-sessions writer: insert and get', async () => {
    const { insertBrowserSession } = await import('../storage/writers/browser-sessions.js');
    const { insertTargetSession, getTargetSession } = await import(
      '../storage/writers/target-sessions.js'
    );

    const bsId = insertBrowserSession(db, {
      browser_name: 'brave',
      started_at: new Date().toISOString(),
    });

    const tsId = insertTargetSession(db, {
      browser_session_id: Number(bsId),
      target_id: 'target-abc',
      target_type: 'page',
      attached_at: new Date().toISOString(),
    });
    const row = getTargetSession(db, tsId);
    assert.equal(row.target_id, 'target-abc');
  });

  it('page-visits writer: insert and get', async () => {
    const { insertBrowserSession } = await import('../storage/writers/browser-sessions.js');
    const { insertTargetSession } = await import('../storage/writers/target-sessions.js');
    const { insertPageVisit, getPageVisit } = await import('../storage/writers/page-visits.js');

    const bsId = Number(
      insertBrowserSession(db, { browser_name: 'brave', started_at: new Date().toISOString() })
    );
    const tsId = Number(
      insertTargetSession(db, {
        browser_session_id: bsId,
        target_id: 'target-xyz',
        target_type: 'page',
        attached_at: new Date().toISOString(),
      })
    );

    const pvId = insertPageVisit(db, {
      browser_session_id: bsId,
      target_session_id: tsId,
      url: 'https://example.com',
      started_at: new Date().toISOString(),
    });
    const row = getPageVisit(db, pvId);
    assert.equal(row.url, 'https://example.com');
  });

  it('ax-snapshots writer: insert and get', async () => {
    const { insertBrowserSession } = await import('../storage/writers/browser-sessions.js');
    const { insertTargetSession } = await import('../storage/writers/target-sessions.js');
    const { insertAxSnapshot, getAxSnapshot } = await import('../storage/writers/ax-snapshots.js');

    const bsId = Number(
      insertBrowserSession(db, { browser_name: 'brave', started_at: new Date().toISOString() })
    );
    const tsId = Number(
      insertTargetSession(db, {
        browser_session_id: bsId,
        target_id: 'target-ax',
        target_type: 'page',
        attached_at: new Date().toISOString(),
      })
    );

    const axId = insertAxSnapshot(db, {
      target_session_id: tsId,
      captured_at: new Date().toISOString(),
      tree_text: '<root/>',
      node_count: 1,
    });
    const row = getAxSnapshot(db, axId);
    assert.equal(row.tree_text, '<root/>');
  });

  it('interactions writer: insert and get', async () => {
    const { insertInteraction, getInteraction } = await import(
      '../storage/writers/interactions.js'
    );

    const iId = insertInteraction(db, {
      type: 'click',
      timestamp: new Date().toISOString(),
    });
    const row = getInteraction(db, iId);
    assert.equal(row.type, 'click');
  });

  it('network-requests writer: insert and get', async () => {
    const { insertBrowserSession } = await import('../storage/writers/browser-sessions.js');
    const { insertNetworkRequest, getNetworkRequest } = await import(
      '../storage/writers/network-requests.js'
    );

    const bsId = Number(
      insertBrowserSession(db, { browser_name: 'brave', started_at: new Date().toISOString() })
    );
    const nrId = insertNetworkRequest(db, {
      browser_session_id: bsId,
      url: 'https://api.example.com/data',
      started_at: new Date().toISOString(),
    });
    const row = getNetworkRequest(db, nrId);
    assert.equal(row.url, 'https://api.example.com/data');
  });

  it('network-responses writer: insert and get', async () => {
    const { insertBrowserSession } = await import('../storage/writers/browser-sessions.js');
    const { insertNetworkRequest } = await import('../storage/writers/network-requests.js');
    const { insertNetworkResponse, getNetworkResponseByRequestId } = await import(
      '../storage/writers/network-responses.js'
    );

    const bsId = Number(
      insertBrowserSession(db, { browser_name: 'brave', started_at: new Date().toISOString() })
    );
    const nrId = Number(
      insertNetworkRequest(db, {
        browser_session_id: bsId,
        url: 'https://api.example.com/response',
        started_at: new Date().toISOString(),
      })
    );
    insertNetworkResponse(db, {
      network_request_id: nrId,
      status_code: 200,
      mime_type: 'application/json',
    });
    const row = getNetworkResponseByRequestId(db, nrId);
    assert.equal(row.status_code, 200);
  });

  it('cookies writer: insert snapshot and cookies', async () => {
    const { insertBrowserSession } = await import('../storage/writers/browser-sessions.js');
    const { insertCookieSnapshot, insertCookie, listCookiesBySnapshot } = await import(
      '../storage/writers/cookies.js'
    );

    const bsId = Number(
      insertBrowserSession(db, { browser_name: 'brave', started_at: new Date().toISOString() })
    );
    const snapId = Number(
      insertCookieSnapshot(db, {
        browser_session_id: bsId,
        captured_at: new Date().toISOString(),
      })
    );
    insertCookie(db, { snapshot_id: snapId, name: 'session_id', value: 'abc123', domain: 'example.com' });
    const cookies = listCookiesBySnapshot(db, snapId);
    assert.equal(cookies.length, 1);
    assert.equal(cookies[0].name, 'session_id');
  });

  it('websockets writer: insert session and message', async () => {
    const { insertBrowserSession } = await import('../storage/writers/browser-sessions.js');
    const { insertWebSocketSession, insertWebSocketMessage, listWebSocketMessagesBySession } =
      await import('../storage/writers/websockets.js');

    const bsId = Number(
      insertBrowserSession(db, { browser_name: 'brave', started_at: new Date().toISOString() })
    );
    const wsId = Number(
      insertWebSocketSession(db, {
        browser_session_id: bsId,
        url: 'wss://echo.example.com',
        opened_at: new Date().toISOString(),
      })
    );
    insertWebSocketMessage(db, {
      ws_session_id: wsId,
      direction: 'sent',
      payload: '{"ping":1}',
      payload_size: 10,
      captured_at: new Date().toISOString(),
    });
    const msgs = listWebSocketMessagesBySession(db, wsId);
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].direction, 'sent');
  });

  it('correlations writer: insert and get', async () => {
    const { insertCorrelation, getCorrelation } = await import(
      '../storage/writers/correlations.js'
    );

    const cId = insertCorrelation(db, {
      correlation_type: 'click-to-request',
      confidence_score: 0.95,
      inferred_by: 'temporal',
      created_at: new Date().toISOString(),
    });
    const row = getCorrelation(db, cId);
    assert.equal(row.correlation_type, 'click-to-request');
    assert.ok(row.confidence_score > 0.9);
  });
});

// ── 3. Health Server ─────────────────────────────────────────────────────────

describe('Health server', () => {
  let healthHandle;
  let port;

  before(async () => {
    const { startHealthServer } = await import('../health/server.js');
    // Use a random high port to avoid conflicts
    port = 17331 + Math.floor(Math.random() * 1000);
    healthHandle = startHealthServer({ port });
    // Wait for server to be ready
    await new Promise((resolve) => {
      healthHandle.server.once('listening', resolve);
    });
  });

  after(async () => {
    if (healthHandle) await healthHandle.close();
  });

  it('GET /health returns 200 with correct shape', async () => {
    const res = await fetch(`http://localhost:${port}/health`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.status, 'ok');
    assert.ok(typeof body.uptime_seconds === 'number');
    assert.ok(typeof body.memory_mb === 'number');
    assert.ok(typeof body.timestamp === 'string');
    assert.ok(typeof body.metrics === 'object');
  });

  it('GET /metrics returns 200 with prometheus text', async () => {
    const res = await fetch(`http://localhost:${port}/metrics`);
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.ok(body.includes('recall_uptime_seconds'));
  });

  it('unknown route returns 404', async () => {
    const res = await fetch(`http://localhost:${port}/unknown`);
    assert.equal(res.status, 404);
  });
});

// ── 4. Daemon stubs importable ───────────────────────────────────────────────

describe('Daemon stubs: importable without errors', () => {
  const stubs = [
    '../daemon/browser-watcher.js',
    '../daemon/target-session-manager.js',
    '../daemon/tab-recorder.js',
    '../daemon/ax-snapshotter.js',
    '../daemon/network-inspector.js',
    '../daemon/interaction-logger.js',
    '../daemon/cookie-harvester.js',
    '../daemon/correlation-engine.js',
  ];

  for (const stub of stubs) {
    it(`imports ${stub}`, async () => {
      const mod = await import(stub);
      assert.ok(mod, `expected module to be importable: ${stub}`);
    });
  }

  it('BrowserWatcher instantiates without throwing', async () => {
    const { BrowserWatcher } = await import('../daemon/browser-watcher.js');
    const watcher = new BrowserWatcher({});
    assert.ok(watcher);
    assert.equal(watcher.running, false);
  });
});
