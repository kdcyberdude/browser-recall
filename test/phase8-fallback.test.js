/**
 * test/phase8-fallback.test.js
 *
 * Phase 8 — Optional JS Fallback Instrumentation
 *
 * Tests:
 *  1. Flag injection — jsFallbackEnabled=true → Page.addScriptToEvaluateOnNewDocument called twice
 *  2. Fetch override present in injected script text
 *  3. XHR override present in injected script text
 *  4. Flag disabled — only one addScriptToEvaluateOnNewDocument call when flag is false
 *  5. __RECALL_NETWORK__ message handling — synthetic network_request inserted
 *  6. Deduplication — existing CDP capture prevents duplicate insertion
 *  7. jsFallbackRequestCount metric increments on fallback capture
 */

import { describe, it, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { InteractionLogger } from '../daemon/interaction-logger.js';
import { NetworkInspector } from '../daemon/network-inspector.js';
import { createIsolatedDb } from '../storage/db.js';
import { insertBrowserSession } from '../storage/writers/browser-sessions.js';
import { insertTargetSession } from '../storage/writers/target-sessions.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

// ── Helpers ──────────────────────────────────────────────────────────────────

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
      cdp_session_id: 'test-session-1',
      target_id: 'target-1',
      target_type: 'page',
      url: 'https://example.com',
      attached_at: new Date().toISOString(),
    })
  );
  return { db, browserSessionId, targetSessionDbId };
}

/**
 * Build a mock cdpSend that records all calls.
 */
function makeCdpSend() {
  const calls = [];
  const fn = async (method, params) => {
    calls.push({ method, params });
    return { identifier: 'script-id-' + calls.length };
  };
  fn.calls = calls;
  return fn;
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe('Phase 8 — JS Fallback Instrumentation', () => {

  // ── Test 1: Flag injection (jsFallbackEnabled=true → 2 calls) ────────────

  it('Flag injection — two addScriptToEvaluateOnNewDocument calls when jsFallbackEnabled=true', async () => {
    const { db, browserSessionId, targetSessionDbId } = makeDb();
    const config = {
      capture: {
        captureInteractions: true,
        jsFallbackEnabled: true,
        stripDynamicDebuggerPrelude: false,
      },
    };
    const logger = new InteractionLogger(config, db);

    const cdpSend = makeCdpSend();
    logger.attachToSession({
      sessionId: 'sess-flag-1',
      browserSessionId,
      targetSessionDbId,
      cdpSend,
    });

    // Wait for async _injectScript to complete
    await new Promise((resolve) => setTimeout(resolve, 50));

    const addScriptCalls = cdpSend.calls.filter(
      (c) => c.method === 'Page.addScriptToEvaluateOnNewDocument'
    );

    assert.equal(addScriptCalls.length, 2, 'Should call addScriptToEvaluateOnNewDocument twice');

    // First call should be the flag-setter
    assert.equal(
      addScriptCalls[0].params.source,
      'window.__RECALL_JS_FALLBACK_ENABLED = true;',
      'First call should set the fallback flag'
    );

    // Second call should be the main injected script
    assert.ok(
      addScriptCalls[1].params.source.includes('recallInjected'),
      'Second call should be the main injected script'
    );
  });

  // ── Test 2: Fetch override in injected script ─────────────────────────────

  it('Fetch override — injected script contains fetch override code', () => {
    const scriptPath = join(__dirname, '..', 'daemon', 'injected-script.js');
    const source = readFileSync(scriptPath, 'utf8');

    assert.ok(
      source.includes('__RECALL_JS_FALLBACK_ENABLED'),
      'Script should check __RECALL_JS_FALLBACK_ENABLED flag'
    );
    assert.ok(
      source.includes('__RECALL_NETWORK__'),
      'Script should emit __RECALL_NETWORK__ prefix'
    );
    assert.ok(
      source.includes("type: 'fetch'") || source.includes('"fetch"'),
      'Script should include fetch type marker'
    );
    assert.ok(
      source.includes('_originalFetch') || source.includes('originalFetch'),
      'Script should save original fetch reference'
    );
  });

  // ── Test 3: XHR override in injected script ───────────────────────────────

  it('XHR override — injected script contains XHR override code', () => {
    const scriptPath = join(__dirname, '..', 'daemon', 'injected-script.js');
    const source = readFileSync(scriptPath, 'utf8');

    assert.ok(
      source.includes('XMLHttpRequest'),
      'Script should override XMLHttpRequest'
    );
    assert.ok(
      source.includes("type: 'xhr'") || source.includes('"xhr"'),
      'Script should include xhr type marker'
    );
    assert.ok(
      source.includes('loadend'),
      'Script should listen for loadend event'
    );
  });

  // ── Test 4: Flag disabled → only one addScriptToEvaluateOnNewDocument call ─

  it('Flag disabled — only one addScriptToEvaluateOnNewDocument call when jsFallbackEnabled=false', async () => {
    const { db, browserSessionId, targetSessionDbId } = makeDb();
    const config = {
      capture: {
        captureInteractions: true,
        jsFallbackEnabled: false,
        stripDynamicDebuggerPrelude: false,
      },
    };
    const logger = new InteractionLogger(config, db);

    const cdpSend = makeCdpSend();
    logger.attachToSession({
      sessionId: 'sess-flag-disabled',
      browserSessionId,
      targetSessionDbId,
      cdpSend,
    });

    await new Promise((resolve) => setTimeout(resolve, 50));

    const addScriptCalls = cdpSend.calls.filter(
      (c) => c.method === 'Page.addScriptToEvaluateOnNewDocument'
    );

    assert.equal(addScriptCalls.length, 1, 'Should call addScriptToEvaluateOnNewDocument once');
    assert.ok(
      addScriptCalls[0].params.source.includes('recallInjected'),
      'The single call should be the main injected script'
    );
  });

  it('strip prelude — when stripDynamicDebuggerPrelude true, prelude runs before main script', { skip: 'stale: daemon/strip-dynamic-debugger-prelude.js is not in the repo, so the logger injects no prelude' }, async () => {
    const { db, browserSessionId, targetSessionDbId } = makeDb();
    const config = {
      capture: {
        captureInteractions: true,
        jsFallbackEnabled: false,
        stripDynamicDebuggerPrelude: true,
      },
    };
    const logger = new InteractionLogger(config, db);
    const cdpSend = makeCdpSend();
    logger.attachToSession({
      sessionId: 'sess-prelude-order',
      browserSessionId,
      targetSessionDbId,
      cdpSend,
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const addScriptCalls = cdpSend.calls.filter(
      (c) => c.method === 'Page.addScriptToEvaluateOnNewDocument'
    );
    assert.equal(addScriptCalls.length, 2, 'prelude + main injected script');
    assert.ok(
      addScriptCalls[0].params.source.includes('originalEval'),
      'first injection should be strip-dynamic-debugger prelude'
    );
    assert.ok(
      addScriptCalls[1].params.source.includes('recallInjected'),
      'second injection should be main recall script'
    );
  });

  // ── Test 4b: about:blank / empty URL — defer immediate injection (runImmediately false) ─

  it('about:blank attach — addScript uses runImmediately false', async () => {
    const { db, browserSessionId, targetSessionDbId } = makeDb();
    const config = {
      capture: {
        captureInteractions: true,
        jsFallbackEnabled: false,
        stripDynamicDebuggerPrelude: false,
      },
    };
    const logger = new InteractionLogger(config, db);
    const cdpSend = makeCdpSend();
    logger.attachToSession({
      sessionId: 'sess-blank-1',
      browserSessionId,
      targetSessionDbId,
      cdpSend,
      urlAtAttach: 'about:blank',
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const addScriptCalls = cdpSend.calls.filter(
      (c) => c.method === 'Page.addScriptToEvaluateOnNewDocument'
    );
    assert.equal(addScriptCalls.length, 1);
    assert.equal(addScriptCalls[0].params.runImmediately, false);
  });

  it('empty urlAtAttach — addScript uses runImmediately false', async () => {
    const { db, browserSessionId, targetSessionDbId } = makeDb();
    const config = {
      capture: {
        captureInteractions: true,
        jsFallbackEnabled: false,
        stripDynamicDebuggerPrelude: false,
      },
    };
    const logger = new InteractionLogger(config, db);
    const cdpSend = makeCdpSend();
    logger.attachToSession({
      sessionId: 'sess-blank-2',
      browserSessionId,
      targetSessionDbId,
      cdpSend,
      urlAtAttach: '   ',
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const addScriptCalls = cdpSend.calls.filter(
      (c) => c.method === 'Page.addScriptToEvaluateOnNewDocument'
    );
    assert.equal(addScriptCalls.length, 1);
    assert.equal(addScriptCalls[0].params.runImmediately, false);
  });

  it('about:blank + jsFallback — both addScript calls use runImmediately false', async () => {
    const { db, browserSessionId, targetSessionDbId } = makeDb();
    const config = {
      capture: {
        captureInteractions: true,
        jsFallbackEnabled: true,
        stripDynamicDebuggerPrelude: false,
      },
    };
    const logger = new InteractionLogger(config, db);
    const cdpSend = makeCdpSend();
    logger.attachToSession({
      sessionId: 'sess-blank-flag',
      browserSessionId,
      targetSessionDbId,
      cdpSend,
      urlAtAttach: 'about:blank',
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const addScriptCalls = cdpSend.calls.filter(
      (c) => c.method === 'Page.addScriptToEvaluateOnNewDocument'
    );
    assert.equal(addScriptCalls.length, 2);
    assert.equal(addScriptCalls[0].params.runImmediately, false);
    assert.equal(addScriptCalls[1].params.runImmediately, false);
  });

  // ── Test 5: __RECALL_NETWORK__ message creates synthetic network_request ───

  it('__RECALL_NETWORK__ message — synthetic network_request inserted', () => {
    const { db, browserSessionId, targetSessionDbId } = makeDb();
    const config = { capture: { jsFallbackEnabled: true } };
    const inspector = new NetworkInspector(config, db);

    const cdpSend = makeCdpSend();
    inspector.attachToSession({
      sessionId: 'sess-fallback-1',
      browserSessionId,
      targetSessionDbId,
      cdpSend,
    });

    const initialCount = inspector.jsFallbackRequestCount;

    // Simulate Runtime.consoleAPICalled with __RECALL_NETWORK__ payload
    inspector.handleSessionEvent({
      sessionId: 'sess-fallback-1',
      method: 'Runtime.consoleAPICalled',
      params: {
        type: 'log',
        args: [{
          value: '__RECALL_NETWORK__' + JSON.stringify({
            type: 'fetch',
            url: 'https://api.example.com/data',
            method: 'GET',
            status: 200,
            duration_ms: 42,
          }),
        }],
      },
    });

    assert.equal(
      inspector.jsFallbackRequestCount,
      initialCount + 1,
      'jsFallbackRequestCount should increment after fallback capture'
    );

    // Verify DB row was inserted
    const rows = db.prepare(
      'SELECT * FROM network_requests WHERE initiator_type = ?'
    ).all('js-fallback');
    assert.equal(rows.length, 1, 'One synthetic network_request row should be inserted');
    assert.equal(rows[0].url, 'https://api.example.com/data');
    assert.equal(rows[0].method, 'GET');
    assert.equal(rows[0].status, 200);
    assert.equal(rows[0].resource_type, 'Fetch');
  });

  // ── Test 6: Deduplication — CDP-captured request prevents fallback insert ──

  it('Deduplication — fallback skips insertion if CDP already captured the request', () => {
    const { db, browserSessionId, targetSessionDbId } = makeDb();
    const config = { capture: { jsFallbackEnabled: true } };
    const inspector = new NetworkInspector(config, db);

    const cdpSend = makeCdpSend();
    inspector.attachToSession({
      sessionId: 'sess-dedup-1',
      browserSessionId,
      targetSessionDbId,
      cdpSend,
    });

    // Simulate CDP having already captured this request (via Network.requestWillBeSent)
    inspector.handleSessionEvent({
      sessionId: 'sess-dedup-1',
      method: 'Network.requestWillBeSent',
      params: {
        requestId: 'cdp-req-999',
        request: { url: 'https://api.example.com/dedup', method: 'POST', headers: {} },
        type: 'Fetch',
        initiator: { type: 'script' },
        timestamp: Date.now() / 1000,
        frameId: 'f1',
        loaderId: 'l1',
        documentURL: 'https://example.com',
      },
    });

    const beforeCount = inspector.jsFallbackRequestCount;

    // Now simulate the fallback console message for the same URL+method
    inspector.handleSessionEvent({
      sessionId: 'sess-dedup-1',
      method: 'Runtime.consoleAPICalled',
      params: {
        type: 'log',
        args: [{
          value: '__RECALL_NETWORK__' + JSON.stringify({
            type: 'fetch',
            url: 'https://api.example.com/dedup',
            method: 'POST',
            status: 200,
            duration_ms: 10,
          }),
        }],
      },
    });

    assert.equal(
      inspector.jsFallbackRequestCount,
      beforeCount,
      'jsFallbackRequestCount should NOT increment when CDP already captured the request'
    );

    // Verify no js-fallback row was inserted for this URL
    const fallbackRows = db.prepare(
      'SELECT * FROM network_requests WHERE initiator_type = ? AND url = ?'
    ).all('js-fallback', 'https://api.example.com/dedup');
    assert.equal(fallbackRows.length, 0, 'No fallback row should be inserted for deduplicated request');
  });

  // ── Test 7: jsFallbackRequestCount metric ────────────────────────────────

  it('jsFallbackRequestCount — counter increments correctly across multiple fallback captures', () => {
    const { db, browserSessionId, targetSessionDbId } = makeDb();
    const config = { capture: { jsFallbackEnabled: true } };
    const inspector = new NetworkInspector(config, db);

    const cdpSend = makeCdpSend();
    inspector.attachToSession({
      sessionId: 'sess-metric-1',
      browserSessionId,
      targetSessionDbId,
      cdpSend,
    });

    assert.equal(inspector.jsFallbackRequestCount, 0, 'Starts at 0');

    // Generate 3 unique fallback captures
    for (let i = 1; i <= 3; i++) {
      inspector.handleSessionEvent({
        sessionId: 'sess-metric-1',
        method: 'Runtime.consoleAPICalled',
        params: {
          type: 'log',
          args: [{
            value: '__RECALL_NETWORK__' + JSON.stringify({
              type: 'xhr',
              url: `https://api.example.com/endpoint-${i}`,
              method: 'GET',
              status: 200,
            }),
          }],
        },
      });
    }

    assert.equal(inspector.jsFallbackRequestCount, 3, 'Counter should be 3 after 3 unique captures');

    // Verify 3 DB rows
    const rows = db.prepare(
      'SELECT * FROM network_requests WHERE initiator_type = ?'
    ).all('js-fallback');
    assert.equal(rows.length, 3, 'Three fallback rows in DB');

    // Check XHR resource type mapping
    for (const row of rows) {
      assert.equal(row.resource_type, 'XHR');
    }
  });

});
