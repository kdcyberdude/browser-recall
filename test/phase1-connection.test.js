/**
 * test/phase1-connection.test.js
 *
 * Phase 1 — Browser Discovery and Connection tests.
 * Run with: node --test test/phase1-connection.test.js
 */

import { describe, it, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir, homedir } from 'node:os';
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { EventEmitter } from 'node:events';
import { WebSocketServer } from 'ws';

import { BrowserWatcher, expandHome } from '../daemon/browser-watcher.js';
import { createIsolatedDb } from '../storage/db.js';
import {
  insertBrowserSession,
  getBrowserSession,
  updateBrowserSessionEnd,
} from '../storage/writers/browser-sessions.js';

// ── helpers ──────────────────────────────────────────────────────────────────

/**
 * Create a temp directory and write a mock DevToolsActivePort file.
 * Returns { dir, portFilePath }.
 */
async function makeMockBrowserDir(port, wsPath) {
  const dir = await mkdtemp(join(tmpdir(), 'recall-test-'));
  const portFilePath = join(dir, 'DevToolsActivePort');
  await writeFile(portFilePath, `${port}\n${wsPath}\n`, 'utf8');
  return { dir, portFilePath };
}

/**
 * Start a ws WebSocketServer on an available OS-assigned port.
 * Also serves GET /json/version so BrowserWatcher's HTTP pre-probe succeeds.
 * Returns { wss, port, close, closeAllClients }.
 */
function startMockWsServer() {
  return new Promise((resolve) => {
    const httpServer = createServer((req, res) => {
      if (req.url === '/json/version') {
        const body = JSON.stringify({ Browser: 'mock/1.0', webSocketDebuggerUrl: `ws://127.0.0.1:0/` });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(body);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const wss = new WebSocketServer({ server: httpServer });
    httpServer.listen(0, '127.0.0.1', () => {
      const { port } = httpServer.address();

      function closeAllClients() {
        for (const client of wss.clients) {
          client.terminate();
        }
      }

      resolve({
        wss,
        port,
        closeAllClients,
        close: () => {
          closeAllClients();
          return new Promise((res, rej) => {
            wss.close(() => httpServer.close((err) => (err ? rej(err) : res())));
          });
        },
      });
    });
  });
}

/** Wait up to `ms` for `predicate()` to return true. */
async function waitFor(predicate, ms = 3000, interval = 50) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, interval));
  }
  throw new Error('waitFor timed out');
}

// ── 1. Path expansion ─────────────────────────────────────────────────────────

describe('expandHome', () => {
  it('leaves absolute paths unchanged', () => {
    assert.equal(expandHome('/tmp/foo'), '/tmp/foo');
  });

  it('expands ~ to home dir', () => {
    const home = process.env.HOME || process.env.USERPROFILE || homedir();
    const result = expandHome('~/Library/Foo');
    assert.ok(result.startsWith(home), `expected result to start with home dir`);
    assert.ok(!result.startsWith('~'));
  });

  it('handles bare ~', () => {
    const home = process.env.HOME || process.env.USERPROFILE || homedir();
    assert.equal(expandHome('~'), homedir());
  });
});

// ── 2. DevToolsActivePort parsing ─────────────────────────────────────────────

describe('DevToolsActivePort parsing', () => {
  let tmpDir;
  let portFilePath;

  before(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'recall-port-'));
    portFilePath = join(tmpDir, 'DevToolsActivePort');
  });

  after(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('reads port and wsPath correctly', async () => {
    await writeFile(portFilePath, '9222\n/devtools/browser/abc-123\n', 'utf8');

    const text = await readFile(portFilePath, 'utf8');
    const lines = text.trim().split('\n');
    assert.equal(parseInt(lines[0].trim(), 10), 9222);
    assert.equal(lines[1].trim(), '/devtools/browser/abc-123');
  });

  it('constructs the correct WS URL from port and path', () => {
    const port = 9222;
    const wsPath = '/devtools/browser/abc-123';
    const wsUrl = `ws://127.0.0.1:${port}${wsPath}`;
    assert.equal(wsUrl, 'ws://127.0.0.1:9222/devtools/browser/abc-123');
  });
});

// ── 3. BrowserWatcher instantiation ──────────────────────────────────────────

describe('BrowserWatcher: instantiation', () => {
  it('instantiates without error with empty config', () => {
    const watcher = new BrowserWatcher({});
    assert.ok(watcher);
    assert.equal(watcher.running, false);
    assert.equal(watcher.connectedCount, 0);
  });

  it('instantiates with a full config object', () => {
    const watcher = new BrowserWatcher({
      browsers: [
        { name: 'brave', userDataDir: '/tmp/brave-data', enabled: true },
        { name: 'chrome', userDataDir: '/tmp/chrome-data', enabled: false },
      ],
    });
    assert.ok(watcher);
  });

  it('is an EventEmitter', () => {
    const watcher = new BrowserWatcher({});
    assert.ok(watcher instanceof EventEmitter);
  });
});

// ── 4. No enabled browsers — start/stop without error ────────────────────────

describe('BrowserWatcher: no enabled browsers', () => {
  it('start and stop with no enabled browsers', async () => {
    const watcher = new BrowserWatcher({
      browsers: [{ name: 'chrome', userDataDir: '/tmp/fake', enabled: false }],
    });
    await watcher.start();
    assert.equal(watcher.running, true);
    assert.equal(watcher.connectedCount, 0);
    await watcher.stop();
    assert.equal(watcher.running, false);
  });

  it('start and stop with undefined browsers', async () => {
    const watcher = new BrowserWatcher({});
    await watcher.start();
    await watcher.stop();
    assert.equal(watcher.running, false);
  });
});

// ── 5. browser-connected event ────────────────────────────────────────────────

describe('BrowserWatcher: browser-connected event', () => {
  let tmpDir;
  let mockWs;

  beforeEach(async () => {
    mockWs = await startMockWsServer();
    tmpDir = await mkdtemp(join(tmpdir(), 'recall-conn-'));
  });

  afterEach(async () => {
    await mockWs.close().catch(() => {});
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('emits browser-connected with correct fields', async () => {
    const portFilePath = join(tmpDir, 'DevToolsActivePort');
    await writeFile(portFilePath, `${mockWs.port}\n/devtools/browser/test-id\n`, 'utf8');

    const watcher = new BrowserWatcher({
      browsers: [{ name: 'test-browser', userDataDir: tmpDir, enabled: true }],
    });

    let connectedEvent = null;
    watcher.on('browser-connected', (evt) => { connectedEvent = evt; });

    await watcher.start();

    await waitFor(() => connectedEvent !== null, 5000);

    assert.ok(connectedEvent, 'browser-connected should have fired');
    assert.equal(connectedEvent.browserName, 'test-browser');
    assert.ok(connectedEvent.wsUrl.includes(`${mockWs.port}`));
    assert.ok(connectedEvent.wsUrl.startsWith('ws://127.0.0.1:'));
    assert.equal(connectedEvent.wsPath, '/devtools/browser/test-id');
    assert.equal(connectedEvent.port, mockWs.port);
    assert.equal(connectedEvent.userDataDir, tmpDir);
    assert.ok(connectedEvent.ws, 'ws instance should be present');

    await watcher.stop();
  });

  it('connectedCount is 1 after connection', async () => {
    const portFilePath = join(tmpDir, 'DevToolsActivePort');
    await writeFile(portFilePath, `${mockWs.port}\n/devtools/browser/cnt-id\n`, 'utf8');

    const watcher = new BrowserWatcher({
      browsers: [{ name: 'cnt-browser', userDataDir: tmpDir, enabled: true }],
    });

    await watcher.start();
    await waitFor(() => watcher.connectedCount === 1, 5000);
    assert.equal(watcher.connectedCount, 1);
    await watcher.stop();
  });
});

// ── 6. browser-disconnected event ────────────────────────────────────────────

describe('BrowserWatcher: browser-disconnected event', () => {
  let tmpDir;
  let mockWs;

  beforeEach(async () => {
    mockWs = await startMockWsServer();
    tmpDir = await mkdtemp(join(tmpdir(), 'recall-disc-'));
  });

  afterEach(async () => {
    await mockWs.close().catch(() => {});
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('emits browser-disconnected when server closes', async () => {
    const portFilePath = join(tmpDir, 'DevToolsActivePort');
    await writeFile(portFilePath, `${mockWs.port}\n/devtools/browser/disc-id\n`, 'utf8');

    const watcher = new BrowserWatcher({
      browsers: [{ name: 'disc-browser', userDataDir: tmpDir, enabled: true }],
    });

    let connectedFired = false;
    let disconnectedEvent = null;

    watcher.on('browser-connected', () => { connectedFired = true; });
    watcher.on('browser-disconnected', (evt) => { disconnectedEvent = evt; });

    await watcher.start();

    // Wait for connection
    await waitFor(() => connectedFired, 5000);

    // Close the WebSocket server to trigger a disconnect
    await mockWs.close();

    // Wait for disconnect event
    await waitFor(() => disconnectedEvent !== null, 5000);

    assert.ok(disconnectedEvent, 'browser-disconnected should have fired');
    assert.equal(disconnectedEvent.browserName, 'disc-browser');
    assert.equal(disconnectedEvent.userDataDir, tmpDir);
    assert.ok(typeof disconnectedEvent.reason === 'string');

    await watcher.stop();
  });
});

// ── 7. Reconnect logic ────────────────────────────────────────────────────────

describe('BrowserWatcher: reconnect logic', () => {
  let tmpDir;
  let mockWs;

  beforeEach(async () => {
    mockWs = await startMockWsServer();
    tmpDir = await mkdtemp(join(tmpdir(), 'recall-retry-'));
  });

  afterEach(async () => {
    await mockWs.close().catch(() => {});
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('attempts reconnect after server disconnects and comes back', async () => {
    const portFilePath = join(tmpDir, 'DevToolsActivePort');
    await writeFile(portFilePath, `${mockWs.port}\n/devtools/browser/retry-id\n`, 'utf8');

    const watcher = new BrowserWatcher({
      browsers: [{ name: 'retry-browser', userDataDir: tmpDir, enabled: true }],
    });

    let connectCount = 0;
    watcher.on('browser-connected', () => { connectCount++; });

    await watcher.start();

    // Wait for initial connection
    await waitFor(() => connectCount >= 1, 5000);

    // Terminate all current connections server-side (not the server itself)
    for (const client of mockWs.wss.clients) {
      client.terminate();
    }

    // Reconnect attempt should happen — wait for second connection event
    await waitFor(() => connectCount >= 2, 6000);

    assert.ok(connectCount >= 2, `expected at least 2 connect events, got ${connectCount}`);
    await watcher.stop();
  });
});

// ── 8. DB integration ────────────────────────────────────────────────────────

describe('DB integration: browser_session lifecycle', () => {
  let tmpDir;
  let mockWs;
  let db;

  before(async () => {
    db = createIsolatedDb(':memory:');
  });

  after(() => {
    if (db) db.close();
  });

  beforeEach(async () => {
    mockWs = await startMockWsServer();
    tmpDir = await mkdtemp(join(tmpdir(), 'recall-db-'));
  });

  afterEach(async () => {
    await mockWs.close().catch(() => {});
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('inserts browser_session on connect, updates ended_at on disconnect', async () => {
    const portFilePath = join(tmpDir, 'DevToolsActivePort');
    await writeFile(portFilePath, `${mockWs.port}\n/devtools/browser/db-id\n`, 'utf8');

    const watcher = new BrowserWatcher({
      browsers: [{ name: 'db-browser', userDataDir: tmpDir, enabled: true }],
    });

    let sessionId = null;

    watcher.on('browser-connected', ({ browserName, wsUrl, userDataDir }) => {
      sessionId = insertBrowserSession(db, {
        browser_name: browserName,
        user_data_dir: userDataDir,
        started_at: new Date().toISOString(),
        websocket_url_hash: wsUrl,
      });
    });

    watcher.on('browser-disconnected', ({ browserName }) => {
      if (sessionId != null) {
        updateBrowserSessionEnd(db, sessionId, new Date().toISOString());
      }
    });

    await watcher.start();

    // Wait for connection and DB insert
    await waitFor(() => sessionId !== null, 5000);

    const row = getBrowserSession(db, sessionId);
    assert.ok(row, 'browser_session row should exist');
    assert.equal(row.browser_name, 'db-browser');
    assert.equal(row.user_data_dir, tmpDir);
    assert.ok(row.started_at);
    assert.equal(row.ended_at, null, 'ended_at should be null while connected');

    // Close the WS server to trigger disconnect
    await mockWs.close();

    await waitFor(() => {
      const r = getBrowserSession(db, sessionId);
      return r?.ended_at != null;
    }, 5000);

    const updated = getBrowserSession(db, sessionId);
    assert.ok(updated.ended_at, 'ended_at should be set after disconnect');

    await watcher.stop();
  });
});

// ── 9. Writer unit tests ──────────────────────────────────────────────────────

describe('browser-sessions writer', () => {
  let db;

  before(() => {
    db = createIsolatedDb(':memory:');
  });

  after(() => {
    if (db) db.close();
  });

  it('insertBrowserSession returns a numeric id', () => {
    const id = insertBrowserSession(db, {
      browser_name: 'test',
      started_at: new Date().toISOString(),
    });
    assert.ok(typeof id === 'number' || typeof id === 'bigint');
    assert.ok(Number(id) > 0);
  });

  it('getBrowserSession retrieves the inserted row', () => {
    const id = insertBrowserSession(db, {
      browser_name: 'brave',
      user_data_dir: '/tmp/brave',
      started_at: '2024-01-01T00:00:00.000Z',
    });
    const row = getBrowserSession(db, id);
    assert.equal(row.browser_name, 'brave');
    assert.equal(row.user_data_dir, '/tmp/brave');
    assert.equal(row.ended_at, null);
  });

  it('updateBrowserSessionEnd sets ended_at', () => {
    const id = insertBrowserSession(db, {
      browser_name: 'chrome',
      started_at: new Date().toISOString(),
    });
    const end = new Date().toISOString();
    updateBrowserSessionEnd(db, id, end);
    const row = getBrowserSession(db, id);
    assert.equal(row.ended_at, end);
  });
});
