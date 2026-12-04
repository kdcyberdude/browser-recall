/**
 * test/phase2-targets.test.js
 *
 * Phase 2 — Target Discovery and Session Model tests.
 * Run with: node --test test/phase2-targets.test.js
 */

import { describe, it, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';

import { TargetSessionManager } from '../daemon/target-session-manager.js';
import { createIsolatedDb } from '../storage/db.js';
import {
  insertBrowserSession,
  getBrowserSession,
} from '../storage/writers/browser-sessions.js';
import {
  insertTargetSession as insertTargetSessionDirect,
  updateTargetSessionDetach as updateTargetSessionDetachDirect,
  getTargetSession,
  getActiveTargetSessions,
  listTargetSessionsByBrowser,
} from '../storage/writers/target-sessions.js';

// ── MockCdpServer ─────────────────────────────────────────────────────────────

/**
 * A mock CDP WebSocket server that:
 *  - Queues expected request/response pairs
 *  - Sends CDP events on demand
 *  - Can be told to simulate disconnect
 */
class MockCdpServer {
  /** Sentinel: return from a handler to suppress any reply. */
  static NO_REPLY = Symbol('NO_REPLY');
  constructor() {
    this._httpServer = null;
    this._wss = null;
    this._port = null;
    /** @type {WebSocket|null} the single connected client */
    this._client = null;
    /**
     * Auto-responders: method → handler(params) => result|Error
     * @type {Map<string, Function>}
     */
    this._handlers = new Map();
    /** CDP events to send after connect */
    this._pendingEvents = [];
  }

  /**
   * Start the server.
   * @returns {Promise<{ port: number }>}
   */
  start() {
    return new Promise((resolve, reject) => {
      this._httpServer = createServer();
      this._wss = new WebSocketServer({ server: this._httpServer });

      this._wss.on('connection', (ws) => {
        this._client = ws;
        ws.on('message', (raw) => this._handleMessage(ws, raw));
        ws.on('close', () => { if (this._client === ws) this._client = null; });
        // Flush any events that were queued before a client connected
        for (const evt of this._pendingEvents) {
          this._sendEvent(evt);
        }
        this._pendingEvents = [];
      });

      this._httpServer.listen(0, '127.0.0.1', () => {
        this._port = this._httpServer.address().port;
        resolve({ port: this._port });
      });
      this._httpServer.once('error', reject);
    });
  }

  get port() { return this._port; }

  /**
   * Register an auto-responder for a CDP method.
   * @param {string} method
   * @param {(params: object) => object | Error} handler
   */
  on(method, handler) {
    this._handlers.set(method, handler);
    return this;
  }

  /**
   * Send a CDP event to the connected client.
   * @param {{ method: string, params?: object, sessionId?: string }} event
   */
  sendEvent(event) {
    if (this._client) {
      this._sendEvent(event);
    } else {
      this._pendingEvents.push(event);
    }
  }

  _sendEvent(event) {
    if (!this._client) return;
    try {
      this._client.send(JSON.stringify(event));
    } catch {}
  }

  /** Forcibly close the client connection. */
  disconnectClient() {
    if (this._client) {
      this._client.terminate();
      this._client = null;
    }
  }

  /** Close the server entirely. */
  close() {
    this.disconnectClient();
    return new Promise((resolve) => {
      if (!this._wss) { resolve(); return; }
      this._wss.close(() => {
        this._httpServer.close(() => resolve());
      });
    });
  }

  _handleMessage(ws, raw) {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }

    const { id, method, params } = msg;
    const handler = this._handlers.get(method);
    if (handler) {
      try {
        const result = handler(params ?? {});
        if (result instanceof Error) {
          ws.send(JSON.stringify({ id, error: { code: -32000, message: result.message } }));
        } else {
          ws.send(JSON.stringify({ id, result: result ?? {} }));
        }
      } catch (err) {
        ws.send(JSON.stringify({ id, error: { code: -32000, message: err.message } }));
      }
    } else {
      // Default: return empty result
      ws.send(JSON.stringify({ id, result: {} }));
    }
  }
}

// ── helpers ───────────────────────────────────────────────────────────────────

/** Wait up to `ms` for `predicate()` to return true. */
async function waitFor(predicate, ms = 3000, interval = 30) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, interval));
  }
  throw new Error(`waitFor timed out after ${ms}ms`);
}

/** Create a db + browser_session record, return { db, browserSessionId }. */
function makeDb() {
  const db = createIsolatedDb(':memory:');
  const browserSessionId = insertBrowserSession(db, {
    browser_name: 'test-browser',
    started_at: new Date().toISOString(),
  });
  return { db, browserSessionId: Number(browserSessionId) };
}

/**
 * Build a TargetSessionManager wired to a MockCdpServer.
 * Returns { tsm, server, ws, db, browserSessionId, close }
 * @param {((s: MockCdpServer) => void) | undefined} serverCustomizer
 * @param {object} [tsmConfig]  optional config passed to TargetSessionManager (e.g. capture flags)
 */
async function setup(serverCustomizer, tsmConfig = {}) {
  const server = new MockCdpServer();
  // Default handlers
  server
    .on('Target.setAutoAttach', () => ({}))
    .on('Target.setDiscoverTargets', () => ({}))
    .on('Target.getTargets', () => ({ targetInfos: [] }));

  if (serverCustomizer) serverCustomizer(server);

  await server.start();

  const { db, browserSessionId } = makeDb();
  const tsm = new TargetSessionManager(tsmConfig, db);

  // Connect a WebSocket client to our mock server
  const { default: WebSocket } = await import('ws');
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}`);
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });

  const close = async () => {
    tsm.stop();
    try { ws.terminate(); } catch {}
    await server.close();
    db.close();
  };

  return { tsm, server, ws, db, browserSessionId, close };
}

// ── Tests ─────────────────────────────────────────────────────────────────────

// 1. CDP send/receive
describe('CdpClient: send/receive', () => {
  let srv, close;

  beforeEach(async () => {
    const { tsm, server, ws, db, browserSessionId, close: c } = await setup((s) => {
      s.on('Browser.getVersion', () => ({
        protocolVersion: '1.3',
        product: 'Chrome/120',
        revision: '',
        userAgent: 'MockChrome',
        jsVersion: '12.0',
      }));
    });
    srv = { tsm, server, ws, db, browserSessionId };
    close = c;
  });

  afterEach(() => close());

  it('sends a CDP command and receives the correct response', async () => {
    await srv.tsm.attachToBrowser({
      browserName: 'test',
      ws: srv.ws,
      browserSessionId: srv.browserSessionId,
    });

    // Access the internal CdpClient through the browser state
    const state = srv.tsm._browsers.get('test');
    assert.ok(state, 'browser state should exist');

    const result = await state.cdp.send('Browser.getVersion');
    assert.equal(result.product, 'Chrome/120');
  });
});

// 2. Auto-attach setup
describe('TargetSessionManager: auto-attach setup', () => {
  let received, close, tsm, ws, browserSessionId;

  beforeEach(async () => {
    received = [];
    const ctx = await setup((s) => {
      s.on('Target.setAutoAttach', (params) => { received.push({ method: 'Target.setAutoAttach', params }); return {}; });
      s.on('Target.setDiscoverTargets', (params) => { received.push({ method: 'Target.setDiscoverTargets', params }); return {}; });
    });
    tsm = ctx.tsm;
    ws = ctx.ws;
    browserSessionId = ctx.browserSessionId;
    close = ctx.close;
  });

  afterEach(() => close());

  it('sends Target.setAutoAttach with autoAttach=true, flatten=true on browser connect', { skip: 'stale: since 28ea404 full capture attaches event-driven (setDiscoverTargets + attachToTarget); setAutoAttach is only sent in bisect modes' }, async () => {
    await tsm.attachToBrowser({ browserName: 'test', ws, browserSessionId });
    await waitFor(() => received.some((r) => r.method === 'Target.setAutoAttach'));
    const cmd = received.find((r) => r.method === 'Target.setAutoAttach');
    assert.ok(cmd, 'Target.setAutoAttach should have been sent');
    assert.equal(cmd.params.autoAttach, true);
    assert.equal(cmd.params.flatten, true);
    assert.equal(cmd.params.waitForDebuggerOnStart, false);
  });

  it('sends Target.setDiscoverTargets with discover=true on browser connect', async () => {
    await tsm.attachToBrowser({ browserName: 'test', ws, browserSessionId });
    await waitFor(() => received.some((r) => r.method === 'Target.setDiscoverTargets'));
    const cmd = received.find((r) => r.method === 'Target.setDiscoverTargets');
    assert.ok(cmd, 'Target.setDiscoverTargets should have been sent');
    assert.equal(cmd.params.discover, true);
  });
});

// 3. Target.attachedToTarget event → target-attached
describe('TargetSessionManager: target-attached event', () => {
  let ctx;

  beforeEach(async () => {
    ctx = await setup();
  });

  afterEach(() => ctx.close());

  it('emits target-attached when server sends Target.attachedToTarget', async () => {
    let attachedEvt = null;
    ctx.tsm.on('target-attached', (evt) => { attachedEvt = evt; });

    await ctx.tsm.attachToBrowser({
      browserName: 'test',
      ws: ctx.ws,
      browserSessionId: ctx.browserSessionId,
    });

    ctx.server.sendEvent({
      method: 'Target.attachedToTarget',
      params: {
        sessionId: 'session-abc',
        targetInfo: {
          targetId: 'target-1',
          type: 'page',
          title: 'Test Page',
          url: 'https://example.com',
          attached: true,
          openerId: null,
        },
        waitingForDebugger: false,
      },
    });

    await waitFor(() => attachedEvt !== null);

    assert.equal(attachedEvt.browserName, 'test');
    assert.equal(attachedEvt.browserSessionId, ctx.browserSessionId);
    assert.equal(attachedEvt.sessionId, 'session-abc');
    assert.equal(attachedEvt.targetId, 'target-1');
    assert.equal(attachedEvt.targetType, 'page');
    assert.equal(attachedEvt.url, 'https://example.com');
    assert.ok(typeof attachedEvt.dbRowId === 'number' || typeof attachedEvt.dbRowId === 'bigint',
      'dbRowId should be a number');
  });
});

// 3a. Debugger.setSkipAllPauses — skip breakpoints / debugger; in attached pages
describe('TargetSessionManager: skipAllDebuggerPauses', () => {
  afterEach(() => {
    delete process.env.RECALL_SKIP_ALL_PAUSES;
  });

  it('sends Debugger.enable then setSkipAllPauses({ skip: true }) after Page/Network/Runtime', { skip: 'stale: 28ea404 removed Debugger.setSkipAllPauses from the attach path' }, async () => {
    const cmds = [];
    const ctx = await setup((s) => {
      for (const m of [
        'Page.enable',
        'Network.enable',
        'Runtime.enable',
        'Debugger.enable',
        'Debugger.setSkipAllPauses',
      ]) {
        s.on(m, (params) => {
          cmds.push({ m, params });
          return {};
        });
      }
    });

    await ctx.tsm.attachToBrowser({
      browserName: 'test',
      ws: ctx.ws,
      browserSessionId: ctx.browserSessionId,
    });

    ctx.server.sendEvent({
      method: 'Target.attachedToTarget',
      params: {
        sessionId: 'session-dbg',
        targetInfo: {
          targetId: 'target-dbg',
          type: 'page',
          url: 'https://example.com/',
        },
        waitingForDebugger: false,
      },
    });

    await waitFor(() => cmds.some((c) => c.m === 'Debugger.setSkipAllPauses'));
    const idxPage = cmds.findIndex((c) => c.m === 'Page.enable');
    const idxSkip = cmds.findIndex((c) => c.m === 'Debugger.setSkipAllPauses');
    assert.ok(idxPage >= 0 && idxSkip > idxPage);
    const skip = cmds.find((c) => c.m === 'Debugger.setSkipAllPauses');
    assert.equal(skip.params.skip, true);
    await ctx.close();
  });

  it('does not send Debugger.* when RECALL_SKIP_ALL_PAUSES=0', async () => {
    process.env.RECALL_SKIP_ALL_PAUSES = '0';
    const cmds = [];
    const ctx = await setup((s) => {
      s.on('Debugger.enable', () => {
        cmds.push('Debugger.enable');
        return {};
      });
      s.on('Debugger.setSkipAllPauses', () => {
        cmds.push('skip');
        return {};
      });
    });

    await ctx.tsm.attachToBrowser({
      browserName: 'test',
      ws: ctx.ws,
      browserSessionId: ctx.browserSessionId,
    });

    ctx.server.sendEvent({
      method: 'Target.attachedToTarget',
      params: {
        sessionId: 'session-no-skip',
        targetInfo: {
          targetId: 'target-no-skip',
          type: 'page',
          url: 'https://example.com/',
        },
      },
    });

    await new Promise((r) => setTimeout(r, 120));
    assert.equal(cmds.length, 0);
    await ctx.close();
  });

  it('does not send Debugger.* when capture.skipAllDebuggerPauses is false', async () => {
    const cmds = [];
    const ctx = await setup(
      (s) => {
        s.on('Debugger.enable', () => {
          cmds.push('e');
          return {};
        });
      },
      { capture: { skipAllDebuggerPauses: false } }
    );

    await ctx.tsm.attachToBrowser({
      browserName: 'test',
      ws: ctx.ws,
      browserSessionId: ctx.browserSessionId,
    });

    ctx.server.sendEvent({
      method: 'Target.attachedToTarget',
      params: {
        sessionId: 'session-cfg-off',
        targetInfo: {
          targetId: 'target-cfg-off',
          type: 'page',
          url: 'https://example.com/',
        },
      },
    });

    await new Promise((r) => setTimeout(r, 120));
    assert.equal(cmds.length, 0);
    await ctx.close();
  });
});

// 3b. Target.attachedToTarget with waitingForDebugger=true → auto-resume
describe('TargetSessionManager: waitingForDebugger auto-resume', () => {
  let ctx;
  let resumeCalls;

  beforeEach(async () => {
    resumeCalls = [];
    ctx = await setup((s) => {
      s.on('Runtime.enable', () => {
        resumeCalls.push('Runtime.enable');
        return {};
      });
      s.on('Runtime.runIfWaitingForDebugger', () => {
        resumeCalls.push('Runtime.runIfWaitingForDebugger');
        return {};
      });
    });
  });

  afterEach(() => {
    delete process.env.RECALL_RESUME_PAUSED_TARGETS;
    return ctx.close();
  });

  it('auto-calls Runtime.enable then Runtime.runIfWaitingForDebugger when waitingForDebugger=true', { skip: 'stale: 28ea404 removed Runtime.runIfWaitingForDebugger (no setAutoAttach in full mode, so targets never wait for the debugger)' }, async () => {
    await ctx.tsm.attachToBrowser({
      browserName: 'test',
      ws: ctx.ws,
      browserSessionId: ctx.browserSessionId,
    });

    ctx.server.sendEvent({
      method: 'Target.attachedToTarget',
      params: {
        sessionId: 'session-paused',
        targetInfo: {
          targetId: 'target-paused',
          type: 'page',
          url: 'about:blank',
          openerId: 'target-opener',
        },
        waitingForDebugger: true,
      },
    });

    await waitFor(() => resumeCalls.length >= 2);
    assert.equal(resumeCalls[0], 'Runtime.enable');
    assert.equal(resumeCalls[1], 'Runtime.runIfWaitingForDebugger');
  });

  it('does NOT call Runtime.runIfWaitingForDebugger when RECALL_RESUME_PAUSED_TARGETS=0', async () => {
    process.env.RECALL_RESUME_PAUSED_TARGETS = '0';

    await ctx.tsm.attachToBrowser({
      browserName: 'test',
      ws: ctx.ws,
      browserSessionId: ctx.browserSessionId,
    });

    // service_worker: no Page/Network/Runtime.enable from TSM, so any
    // Runtime.* here is purely from the paused-target resume path.
    ctx.server.sendEvent({
      method: 'Target.attachedToTarget',
      params: {
        sessionId: 'session-paused-2',
        targetInfo: {
          targetId: 'target-paused-2',
          type: 'service_worker',
          url: 'about:blank',
        },
        waitingForDebugger: true,
      },
    });

    await new Promise((r) => setTimeout(r, 150));
    assert.equal(resumeCalls.length, 0);
  });

  it('does NOT call resume CDP when waitingForDebugger is absent / false', async () => {
    await ctx.tsm.attachToBrowser({
      browserName: 'test',
      ws: ctx.ws,
      browserSessionId: ctx.browserSessionId,
    });

    ctx.server.sendEvent({
      method: 'Target.attachedToTarget',
      params: {
        sessionId: 'session-running',
        targetInfo: {
          targetId: 'target-running',
          type: 'service_worker',
          url: 'https://example.com/sw.js',
        },
        waitingForDebugger: false,
      },
    });

    await new Promise((r) => setTimeout(r, 100));
    assert.equal(resumeCalls.length, 0);
  });
});

// 4. Target.detachedFromTarget event → target-detached
describe('TargetSessionManager: target-detached event', () => {
  let ctx;

  beforeEach(async () => {
    ctx = await setup();
  });

  afterEach(() => ctx.close());

  it('emits target-detached when server sends Target.detachedFromTarget', async () => {
    let detachedEvt = null;
    ctx.tsm.on('target-detached', (evt) => { detachedEvt = evt; });

    await ctx.tsm.attachToBrowser({
      browserName: 'test',
      ws: ctx.ws,
      browserSessionId: ctx.browserSessionId,
    });

    // First attach a target
    ctx.server.sendEvent({
      method: 'Target.attachedToTarget',
      params: {
        sessionId: 'session-xyz',
        targetInfo: {
          targetId: 'target-2',
          type: 'page',
          url: 'https://test.com',
        },
      },
    });

    await waitFor(() => ctx.tsm._browsers.get('test')?.sessions.has('session-xyz'));

    // Now detach it
    ctx.server.sendEvent({
      method: 'Target.detachedFromTarget',
      params: {
        sessionId: 'session-xyz',
        targetId: 'target-2',
      },
    });

    await waitFor(() => detachedEvt !== null);

    assert.equal(detachedEvt.browserName, 'test');
    assert.equal(detachedEvt.sessionId, 'session-xyz');
    assert.equal(detachedEvt.targetId, 'target-2');
  });
});

// 5. Existing targets enumeration
describe('TargetSessionManager: existing targets enumeration', () => {
  let ctx, attachedTargets;

  beforeEach(async () => {
    attachedTargets = [];
    ctx = await setup((s) => {
      s.on('Target.getTargets', () => ({
        targetInfos: [
          { targetId: 'page-target-1', type: 'page', url: 'https://a.com', title: 'A' },
          { targetId: 'page-target-2', type: 'page', url: 'https://b.com', title: 'B' },
          { targetId: 'worker-1', type: 'service_worker', url: 'https://sw.com' },
        ],
      }));
      s.on('Target.attachToTarget', (params) => {
        attachedTargets.push(params.targetId);
        return { sessionId: `session-for-${params.targetId}` };
      });
    });
  });

  afterEach(() => ctx.close());

  it('calls Target.attachToTarget for page targets (not service_worker)', async () => {
    await ctx.tsm.attachToBrowser({
      browserName: 'test',
      ws: ctx.ws,
      browserSessionId: ctx.browserSessionId,
    });

    await waitFor(() => attachedTargets.length >= 2, 2000);

    assert.ok(attachedTargets.includes('page-target-1'), 'should attach to page-target-1');
    assert.ok(attachedTargets.includes('page-target-2'), 'should attach to page-target-2');
    assert.ok(!attachedTargets.includes('worker-1'), 'should NOT attach to service_worker');
  });
});

// 5b. Non-default browser context (incognito) — skip unless captureIncognito
describe('TargetSessionManager: non-default browser context (incognito)', () => {
  it('does not call attachToTarget when browserContextId is set and captureIncognito is false', async () => {
    const attachedTargets = [];
    const ctx = await setup((s) => {
      s.on('Target.getTargets', () => ({
        targetInfos: [
          { targetId: 'normal-page', type: 'page', url: 'https://a.com' },
          {
            targetId: 'incog-page',
            type: 'page',
            url: 'https://b.com',
            browserContextId: 'incognito-ctx-1',
          },
        ],
      }));
      s.on('Target.attachToTarget', (params) => {
        attachedTargets.push(params.targetId);
        return { sessionId: `session-for-${params.targetId}` };
      });
    });

    try {
      await ctx.tsm.attachToBrowser({
        browserName: 'test',
        ws: ctx.ws,
        browserSessionId: ctx.browserSessionId,
      });
      await waitFor(() => attachedTargets.length >= 1, 2000);
      assert.ok(attachedTargets.includes('normal-page'));
      assert.ok(!attachedTargets.includes('incog-page'));
    } finally {
      await ctx.close();
    }
  });

  it('calls attachToTarget for incognito when capture.captureIncognito is true', async () => {
    const attachedTargets = [];
    const ctx = await setup(
      (s) => {
        s.on('Target.getTargets', () => ({
          targetInfos: [
            {
              targetId: 'incog-page',
              type: 'page',
              url: 'https://b.com',
              browserContextId: 'incognito-ctx-1',
            },
          ],
        }));
        s.on('Target.attachToTarget', (params) => {
          attachedTargets.push(params.targetId);
          return { sessionId: `session-for-${params.targetId}` };
        });
      },
      { capture: { captureIncognito: true } }
    );

    try {
      await ctx.tsm.attachToBrowser({
        browserName: 'test',
        ws: ctx.ws,
        browserSessionId: ctx.browserSessionId,
      });
      await waitFor(() => attachedTargets.includes('incog-page'), 2000);
    } finally {
      await ctx.close();
    }
  });

  it('detaches immediately on attachedToTarget when browserContextId set and captureIncognito is false', async () => {
    const detachCalls = [];
    const attachedEvts = [];
    const ctx = await setup(
      (s) => {
        s.on('Target.detachFromTarget', (params) => {
          detachCalls.push(params);
          return {};
        });
      },
      { capture: { bisectCapture: 'connect-only' } }
    );
    ctx.tsm.on('target-attached', (evt) => attachedEvts.push(evt));

    try {
      await ctx.tsm.attachToBrowser({
        browserName: 'test',
        ws: ctx.ws,
        browserSessionId: ctx.browserSessionId,
      });

      ctx.server.sendEvent({
        method: 'Target.attachedToTarget',
        params: {
          sessionId: 'incog-session',
          targetInfo: {
            targetId: 'incog-t1',
            type: 'page',
            url: 'https://private.example/',
            browserContextId: 'incognito-ctx-2',
          },
        },
      });

      await waitFor(() => detachCalls.length >= 1, 2000);
      assert.equal(detachCalls[0].sessionId, 'incog-session');
      assert.equal(attachedEvts.length, 0, 'target-attached should not fire for skipped context');
    } finally {
      await ctx.close();
    }
  });
});

// 6. DB: target_session inserted on attach
describe('DB: target_session inserted on attach', () => {
  let ctx;

  beforeEach(async () => {
    ctx = await setup();
  });

  afterEach(() => ctx.close());

  it('inserts a target_session row when target-attached fires', async () => {
    let dbRowId = null;
    ctx.tsm.on('target-attached', (evt) => { dbRowId = evt.dbRowId; });

    await ctx.tsm.attachToBrowser({
      browserName: 'test',
      ws: ctx.ws,
      browserSessionId: ctx.browserSessionId,
    });

    ctx.server.sendEvent({
      method: 'Target.attachedToTarget',
      params: {
        sessionId: 'session-db-test',
        targetInfo: {
          targetId: 'db-target-1',
          type: 'page',
          url: 'https://db-test.com',
        },
      },
    });

    await waitFor(() => dbRowId !== null);

    const row = getTargetSession(ctx.db, dbRowId);
    assert.ok(row, 'target_session row should exist in DB');
    assert.equal(row.target_id, 'db-target-1');
    assert.equal(row.target_type, 'page');
    assert.equal(row.url_at_attach, 'https://db-test.com');
    assert.equal(row.browser_session_id, ctx.browserSessionId);
    assert.equal(row.detached_at, null, 'detached_at should be null');
  });
});

// 7. DB: target_session ended on detach
describe('DB: target_session updated on detach', () => {
  let ctx;

  beforeEach(async () => {
    ctx = await setup();
  });

  afterEach(() => ctx.close());

  it('sets detached_at when target-detached fires', async () => {
    let dbRowId = null;
    ctx.tsm.on('target-attached', (evt) => { dbRowId = evt.dbRowId; });

    await ctx.tsm.attachToBrowser({
      browserName: 'test',
      ws: ctx.ws,
      browserSessionId: ctx.browserSessionId,
    });

    ctx.server.sendEvent({
      method: 'Target.attachedToTarget',
      params: {
        sessionId: 'session-end-test',
        targetInfo: {
          targetId: 'end-target-1',
          type: 'page',
          url: 'https://end-test.com',
        },
      },
    });

    await waitFor(() => dbRowId !== null);

    // Verify no detached_at yet
    const before = getTargetSession(ctx.db, dbRowId);
    assert.equal(before.detached_at, null);

    ctx.server.sendEvent({
      method: 'Target.detachedFromTarget',
      params: {
        sessionId: 'session-end-test',
        targetId: 'end-target-1',
      },
    });

    await waitFor(() => {
      const row = getTargetSession(ctx.db, dbRowId);
      return row?.detached_at != null;
    });

    const after = getTargetSession(ctx.db, dbRowId);
    assert.ok(after.detached_at, 'detached_at should be set after detach');
  });
});

// 8. Attach failure handling
describe('TargetSessionManager: attach failure handling', () => {
  let ctx;

  beforeEach(async () => {
    ctx = await setup((s) => {
      s.on('Target.getTargets', () => ({
        targetInfos: [
          { targetId: 'fail-target', type: 'page', url: 'https://fail.com' },
        ],
      }));
      s.on('Target.attachToTarget', () => {
        throw new Error('Target not found');
      });
    });
  });

  afterEach(() => ctx.close());

  it('increments attachFailureCount and does not crash when attach fails', async () => {
    assert.equal(ctx.tsm.attachFailureCount, 0);

    await ctx.tsm.attachToBrowser({
      browserName: 'test',
      ws: ctx.ws,
      browserSessionId: ctx.browserSessionId,
    });

    await waitFor(() => ctx.tsm.attachFailureCount > 0, 2000);

    assert.ok(ctx.tsm.attachFailureCount >= 1, 'failure count should be incremented');
    assert.equal(ctx.tsm.attachedTargetCount, 0, 'no targets should be attached');
  });
});

// 9. Browser disconnect cleanup
describe('TargetSessionManager: browser disconnect cleanup', () => {
  let ctx;

  beforeEach(async () => {
    ctx = await setup();
  });

  afterEach(() => ctx.close());

  it('marks all sessions detached in DB when browser disconnects', async () => {
    const attachedDbIds = [];
    ctx.tsm.on('target-attached', (evt) => { attachedDbIds.push(evt.dbRowId); });

    await ctx.tsm.attachToBrowser({
      browserName: 'test',
      ws: ctx.ws,
      browserSessionId: ctx.browserSessionId,
    });

    // Attach two targets
    for (const i of [1, 2]) {
      ctx.server.sendEvent({
        method: 'Target.attachedToTarget',
        params: {
          sessionId: `cleanup-session-${i}`,
          targetInfo: {
            targetId: `cleanup-target-${i}`,
            type: 'page',
            url: `https://cleanup-${i}.com`,
          },
        },
      });
    }

    await waitFor(() => attachedDbIds.length === 2);
    assert.equal(ctx.tsm.attachedTargetCount, 2);

    // Verify both active
    const activeBefore = getActiveTargetSessions(ctx.db, ctx.browserSessionId);
    assert.equal(activeBefore.length, 2, 'both sessions should be active before disconnect');

    // Disconnect the WS (simulates browser closing)
    ctx.server.disconnectClient();

    // Wait for cleanup
    await waitFor(() => ctx.tsm.attachedTargetCount === 0, 2000);

    // Verify both detached in DB
    const activeAfter = getActiveTargetSessions(ctx.db, ctx.browserSessionId);
    assert.equal(activeAfter.length, 0, 'no sessions should be active after disconnect');

    for (const dbId of attachedDbIds) {
      const row = getTargetSession(ctx.db, dbId);
      assert.ok(row.detached_at, `row ${dbId} should have detached_at set`);
    }
  });
});

// 10. CDP timeout
describe('CdpClient: CDP timeout', () => {
  let ctx;

  beforeEach(async () => {
    // Use a server that never responds to a specific method
    ctx = await setup();
    // Override handler to silently drop — never send a response
    ctx.server._handlers.set('Browser.getVersion', (_params, _ws, _id) => {
      // Return a special sentinel to suppress the default reply
      return MockCdpServer.NO_REPLY;
    });
    // Patch _handleMessage to honour NO_REPLY
    const origHandle = ctx.server._handleMessage.bind(ctx.server);
    ctx.server._handleMessage = (ws, raw) => {
      let msg;
      try { msg = JSON.parse(raw); } catch { return; }
      const handler = ctx.server._handlers.get(msg.method);
      if (handler) {
        const result = handler(msg.params ?? {}, ws, msg.id);
        if (result === MockCdpServer.NO_REPLY) return; // drop — no response
        if (result instanceof Error) {
          ws.send(JSON.stringify({ id: msg.id, error: { code: -32000, message: result.message } }));
        } else {
          ws.send(JSON.stringify({ id: msg.id, result: result ?? {} }));
        }
        return;
      }
      ws.send(JSON.stringify({ id: msg.id, result: {} }));
    };
  });

  afterEach(() => ctx.close());

  it('rejects with a timeout error when server never responds', async () => {
    await ctx.tsm.attachToBrowser({
      browserName: 'test',
      ws: ctx.ws,
      browserSessionId: ctx.browserSessionId,
    });

    const state = ctx.tsm._browsers.get('test');
    assert.ok(state, 'browser state should exist');

    await assert.rejects(
      () => state.cdp.send('Browser.getVersion', {}, null, 200), // 200ms timeout
      (err) => {
        assert.ok(err.message.toLowerCase().includes('timeout') || err.message.includes('CDP'),
          `Expected timeout error, got: ${err.message}`);
        return true;
      }
    );
  });
});

// 11. getActiveTargetSessions writer
describe('getActiveTargetSessions writer', () => {
  let db, browserSessionId;

  before(() => {
    db = createIsolatedDb(':memory:');
    browserSessionId = Number(insertBrowserSession(db, {
      browser_name: 'writer-test',
      started_at: new Date().toISOString(),
    }));
  });

  after(() => db.close());

  it('returns only sessions with no detached_at', () => {
    const id1 = Number(insertTargetSessionDirect(db, {
      browser_session_id: browserSessionId,
      target_id: 'active-1',
      target_type: 'page',
      attached_at: new Date().toISOString(),
    }));

    const id2 = Number(insertTargetSessionDirect(db, {
      browser_session_id: browserSessionId,
      target_id: 'ended-1',
      target_type: 'page',
      attached_at: new Date().toISOString(),
    }));

    // End session 2
    updateTargetSessionDetachDirect(db, id2, new Date().toISOString());

    const active = getActiveTargetSessions(db, browserSessionId);
    const ids = active.map((r) => r.id);
    assert.ok(ids.includes(id1), 'active session should be returned');
    assert.ok(!ids.includes(id2), 'ended session should NOT be returned');
    assert.equal(active.length, 1);
  });
});
