/**
 * Integration test for the Recall daemon against a real headless browser.
 *
 * REQUIRES: A Chromium/Brave browser with CDP enabled on port 9223 (default).
 * The test auto-discovers the browser via:
 *   1. RECALL_INTEGRATION_WS_URL env var (exact wsUrl)
 *   2. RECALL_INTEGRATION_CDP_PORT env var (port, fetches wsUrl via /json/version)
 *   3. Default port 9223
 *
 * If no browser is reachable, ALL tests in this file are SKIPPED.
 *
 * Run with:
 *   npm run test:integration
 *
 * Or manually:
 *   RECALL_INTEGRATION_WS_URL="ws://..." node --test test/integration.test.js
 *
 * Do NOT include in `npm test` — needs a real browser.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';

const __dirname = dirname(fileURLToPath(import.meta.url));

// ── Configuration ─────────────────────────────────────────────────────────────

const CDP_PORT = parseInt(process.env.RECALL_INTEGRATION_CDP_PORT ?? '9223', 10);
const STATIC_WS_URL = process.env.RECALL_INTEGRATION_WS_URL ?? null;

// ── Helpers ───────────────────────────────────────────────────────────────────

/** Try to fetch the browser wsUrl from the /json/version endpoint. */
async function discoverWsUrl(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, {
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return null;
    const data = await res.json();
    return data?.webSocketDebuggerUrl ?? null;
  } catch {
    return null;
  }
}

/** Simple CDP client over WebSocket. */
async function connectCdp(wsUrl) {
  const { default: WebSocket } = await import('ws');
  const ws = new WebSocket(wsUrl, { handshakeTimeout: 5000 });
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });

  let _nextId = 1;
  const _pending = new Map();

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (typeof msg.id === 'number') {
      const p = _pending.get(msg.id);
      if (p) {
        _pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.reject(new Error(msg.error.message ?? 'CDP error'));
        else p.resolve(msg.result ?? {});
      }
    }
  });

  function send(method, params = {}, sessionId = null, timeoutMs = 10_000) {
    return new Promise((resolve, reject) => {
      const id = _nextId++;
      const msgObj = { id, method, params };
      if (sessionId) msgObj.sessionId = sessionId;
      const timer = setTimeout(() => {
        _pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, timeoutMs);
      _pending.set(id, { resolve, reject, timer });
      ws.send(JSON.stringify(msgObj));
    });
  }

  return { send, close: () => ws.terminate() };
}

/** Navigate headless browser to a URL using CDP. */
async function navigateTo(cdp, url) {
  const { targetInfos } = await cdp.send('Target.getTargets', {});
  const page = targetInfos.find((t) => t.type === 'page');
  if (!page) throw new Error('No page target found');
  const { sessionId } = await cdp.send('Target.attachToTarget', {
    targetId: page.targetId,
    flatten: true,
  });
  await cdp.send('Page.enable', {}, sessionId);
  return cdp.send('Page.navigate', { url }, sessionId);
}

/** Wait until the health endpoint becomes reachable. */
async function waitForHealthy(port, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`, {
        signal: AbortSignal.timeout(1000),
      });
      if (res.ok) return await res.json();
    } catch {
      // not ready yet
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`Health server on port ${port} did not become ready within ${timeoutMs}ms`);
}

/** Start the daemon as a child process with a given config. */
function startDaemon(cfgPath) {
  const daemonPath = join(__dirname, '..', 'daemon', 'index.js');
  const proc = spawn(process.execPath, [daemonPath], {
    env: { ...process.env, RECALL_CONFIG_PATH: cfgPath },
    cwd: join(__dirname, '..'),
  });
  const debug = !!process.env.DEBUG_INTEGRATION;
  proc.stdout.on('data', (d) => { if (debug) process.stdout.write(d); });
  proc.stderr.on('data', (d) => { if (debug) process.stderr.write(d); });
  return proc;
}

/** Kill a daemon process and wait for it to exit. */
async function stopDaemon(proc) {
  proc.kill('SIGTERM');
  await new Promise((r) => proc.once('exit', r));
}

/** Build a daemon config object. */
function buildConfig({ wsUrl, port, healthPort, dbPath, extra = {} }) {
  return {
    browsers: [{ name: 'brave-headless', wsUrl, enabled: true, ...extra }],
    storage: { dbPath },
    capture: {
      maxBodySizeBytes: 524288,
      maxWsPayloadBytes: 65536,
      axSnapshotDebounceMs: 200,
      captureInteractions: true,
      captureAx: true,
      captureNetwork: true,
      captureCookies: true,
      captureWebSockets: true,
      jsFallbackEnabled: false,
      excludeDomains: [],
      excludeUrlPatterns: [],
    },
    health: { port: healthPort, logLevel: 'info' },
  };
}

// ── Globals shared across tests ───────────────────────────────────────────────

let browserWsUrl = null;
let tmpDir = null;

// ── Discovery ─────────────────────────────────────────────────────────────────

before(async () => {
  browserWsUrl = STATIC_WS_URL ?? await discoverWsUrl(CDP_PORT);

  if (!browserWsUrl) {
    console.log(
      `[integration] No browser found on port ${CDP_PORT}. Skipping all integration tests.\n` +
      `  Launch with: /Applications/Brave\\ Browser.app/Contents/MacOS/Brave\\ Browser ` +
      `--remote-debugging-port=${CDP_PORT} --user-data-dir=/tmp/recall-brave-test ` +
      `--no-first-run --headless=new about:blank &`
    );
  } else {
    console.log(`[integration] Found browser: ${browserWsUrl}`);
    tmpDir = mkdtempSync(join(tmpdir(), 'recall-integration-'));
  }
});

after(() => {
  if (tmpDir) {
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

// ── Test suite ────────────────────────────────────────────────────────────────

/**
 * Uses a single shared daemon + one navigation to minimise test runtime.
 * Tests that need dedicated daemons (shutdown, port-mode) spin their own.
 */
describe('Recall daemon integration', async () => {
  const HEALTH_PORT = 17420;
  let proc = null;
  let cdp = null;
  let sharedDbPath = null;

  before(async (t) => {
    if (!browserWsUrl) return; // individual tests will skip

    sharedDbPath = join(tmpDir, 'shared.db');
    const cfgPath = join(tmpDir, 'shared-config.json');
    writeFileSync(cfgPath, JSON.stringify(
      buildConfig({ wsUrl: browserWsUrl, healthPort: HEALTH_PORT, dbPath: sharedDbPath }),
      null, 2
    ));

    proc = startDaemon(cfgPath);
    await waitForHealthy(HEALTH_PORT, 12_000);

    // Navigate once so recording tests have data
    cdp = await connectCdp(browserWsUrl);
    await navigateTo(cdp, 'https://example.com');
    // Give daemon time to process CDP events
    await new Promise((r) => setTimeout(r, 3000));
  });

  after(async () => {
    if (cdp) { cdp.close(); cdp = null; }
    if (proc) { await stopDaemon(proc); proc = null; }
  });

  // ── Basic connectivity ────────────────────────────────────────────────────

  it('health endpoint returns ok', async (t) => {
    if (!browserWsUrl) { t.skip('No browser available'); return; }

    const res = await fetch(`http://127.0.0.1:${HEALTH_PORT}/health`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.status, 'ok', 'status should be ok');
    assert.ok(typeof body.uptime_seconds === 'number', 'uptime_seconds should be a number');
    assert.ok(body.metrics, 'metrics object should be present');
  });

  it('browser connects and is reflected in metrics', async (t) => {
    if (!browserWsUrl) { t.skip('No browser available'); return; }

    const res = await fetch(`http://127.0.0.1:${HEALTH_PORT}/health`);
    const body = await res.json();
    assert.equal(body.metrics.connected_browsers, 1, 'should have 1 connected browser');
    assert.ok(body.metrics.attached_targets >= 1, 'should have at least 1 attached target');
  });

  // ── Recording correctness ─────────────────────────────────────────────────

  it('records at least one page visit', async (t) => {
    if (!browserWsUrl) { t.skip('No browser available'); return; }

    const db = new Database(sharedDbPath, { readonly: true });
    const { n } = db.prepare('SELECT count(*) as n FROM page_visits').get();
    db.close();

    assert.ok(n >= 1, `Expected at least 1 page_visit, got ${n}`);
  });

  it('records at least one network request', async (t) => {
    if (!browserWsUrl) { t.skip('No browser available'); return; }

    const db = new Database(sharedDbPath, { readonly: true });
    const { n } = db.prepare('SELECT count(*) as n FROM network_requests').get();
    db.close();

    assert.ok(n >= 1, `Expected at least 1 network_request, got ${n}`);
  });

  it('records correct URL in page_visits', async (t) => {
    if (!browserWsUrl) { t.skip('No browser available'); return; }

    const db = new Database(sharedDbPath, { readonly: true });
    const visits = db.prepare('SELECT url FROM page_visits WHERE url LIKE ?').all('%example.com%');
    db.close();

    assert.ok(
      visits.length >= 1,
      `Expected at least 1 visit to example.com, got ${visits.length}`
    );
  });

  it('health metrics match DB counts', async (t) => {
    if (!browserWsUrl) { t.skip('No browser available'); return; }

    const res = await fetch(`http://127.0.0.1:${HEALTH_PORT}/health`);
    const { metrics } = await res.json();

    const db = new Database(sharedDbPath, { readonly: true });
    const pvDb = db.prepare('SELECT count(*) as n FROM page_visits').get().n;
    const nrDb = db.prepare('SELECT count(*) as n FROM network_requests').get().n;
    db.close();

    assert.equal(metrics.page_visits, pvDb, 'health page_visits should match DB');
    assert.equal(metrics.network_requests, nrDb, 'health network_requests should match DB');
  });

  // ── Shutdown ─────────────────────────────────────────────────────────────

  it('graceful shutdown closes health server', async (t) => {
    if (!browserWsUrl) { t.skip('No browser available'); return; }

    const port = 17430;
    const db = join(tmpDir, 'shutdown.db');
    const cfg = join(tmpDir, 'shutdown-config.json');
    writeFileSync(cfg, JSON.stringify(buildConfig({ wsUrl: browserWsUrl, healthPort: port, dbPath: db }), null, 2));

    const shutdownProc = startDaemon(cfg);
    await waitForHealthy(port);

    const r1 = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(r1.status, 200, 'should be healthy before shutdown');

    await stopDaemon(shutdownProc);
    await new Promise((r) => setTimeout(r, 300));

    let errorCaught = false;
    try {
      await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1000) });
    } catch {
      errorCaught = true;
    }
    assert.ok(errorCaught, 'health server should be unreachable after shutdown');
  });

  // ── Port-based discovery ──────────────────────────────────────────────────

  it('port-based browser discovery connects successfully', async (t) => {
    if (!browserWsUrl) { t.skip('No browser available'); return; }

    const port = 17440;
    const db = join(tmpDir, 'portmode.db');
    const cfg = join(tmpDir, 'portmode-config.json');

    writeFileSync(cfg, JSON.stringify({
      browsers: [{ name: 'brave-port', port: CDP_PORT, enabled: true }],
      storage: { dbPath: db },
      capture: {
        maxBodySizeBytes: 524288, maxWsPayloadBytes: 65536, axSnapshotDebounceMs: 200,
        captureInteractions: false, captureAx: false, captureNetwork: true,
        captureCookies: false, captureWebSockets: false, jsFallbackEnabled: false,
        excludeDomains: [], excludeUrlPatterns: [],
      },
      health: { port, logLevel: 'info' },
    }, null, 2));

    const portProc = startDaemon(cfg);
    try {
      const health = await waitForHealthy(port, 10_000);
      assert.equal(health.status, 'ok');
      assert.equal(health.metrics.connected_browsers, 1, 'port-mode should find and connect to browser');
    } finally {
      await stopDaemon(portProc);
    }
  });
});
