/**
 * test/phase3-network.test.js
 *
 * Phase 3 — Network Requests and Responses (CDP-only capture) tests.
 * Run with: node --test test/phase3-network.test.js
 */

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { NetworkInspector, shouldCapture } from '../daemon/network-inspector.js';
import { createIsolatedDb } from '../storage/db.js';
import { insertBrowserSession } from '../storage/writers/browser-sessions.js';
import { insertTargetSession } from '../storage/writers/target-sessions.js';
import { getNetworkRequest, getNetworkRequestByCdpId } from '../storage/writers/network-requests.js';
import { getNetworkResponseByRequestId } from '../storage/writers/network-responses.js';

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

/** Build a NetworkInspector with a wired session, returns helper functions. */
function makeInspector(config = DEFAULT_CONFIG) {
  const { db, browserSessionId, targetSessionDbId } = makeDb();
  const inspector = new NetworkInspector(config, db);
  return { db, browserSessionId, targetSessionDbId, inspector };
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

/**
 * A mock CDP send function that resolves with preset responses per method.
 *
 * @param {object} responses  method → result or Error
 * @returns {Function} cdpSend
 */
function makeCdpSend(responses = {}) {
  return async (method, params) => {
    if (method in responses) {
      const val = responses[method];
      if (val instanceof Error) throw val;
      return val;
    }
    return {};
  };
}

/** Convenience: fire a CDP event directly through the inspector's handler. */
function fireEvent(inspector, sessionId, method, params) {
  inspector.handleSessionEvent({ sessionId, method, params });
}

/** Minimal Network.requestWillBeSent params for a passing request. */
function makeRequest(overrides = {}) {
  return {
    requestId: 'req-1',
    request: {
      url: 'https://api.example.com/data',
      method: 'GET',
      headers: { 'Accept': 'application/json' },
    },
    type: 'Fetch',
    initiator: { type: 'script' },
    timestamp: Date.now() / 1000,
    frameId: 'frame-1',
    loaderId: 'loader-1',
    documentURL: 'https://example.com',
    ...overrides,
  };
}

/** Minimal Network.responseReceived params. */
function makeResponse(requestId = 'req-1', overrides = {}) {
  return {
    requestId,
    response: {
      url: 'https://api.example.com/data',
      status: 200,
      statusText: 'OK',
      headers: { 'content-type': 'application/json' },
      mimeType: 'application/json',
      timing: { requestTime: Date.now() / 1000, receiveHeadersEnd: 45 },
    },
    ...overrides,
  };
}

// ── Tests ─────────────────────────────────────────────────────────────────────

// 1. Filtering — included resource types
describe('shouldCapture: included resource types pass the filter', () => {
  it('XHR passes', () => {
    assert.equal(shouldCapture('XHR', 'https://api.example.com/users'), true);
  });

  it('Fetch passes', () => {
    assert.equal(shouldCapture('Fetch', 'https://api.example.com/items'), true);
  });

  it('Document passes', () => {
    assert.equal(shouldCapture('Document', 'https://example.com/'), true);
  });

  it('WebSocket passes', () => {
    assert.equal(shouldCapture('WebSocket', 'wss://ws.example.com/'), true);
  });

  it('EventSource passes', () => {
    assert.equal(shouldCapture('EventSource', 'https://example.com/events'), true);
  });
});

// 2. Filtering — excluded resource types
describe('shouldCapture: excluded resource types are filtered', () => {
  it('Script is filtered', () => {
    assert.equal(shouldCapture('Script', 'https://cdn.example.com/app.js'), false);
  });

  it('Image is filtered', () => {
    assert.equal(shouldCapture('Image', 'https://example.com/photo.png'), false);
  });

  it('Font is filtered', () => {
    assert.equal(shouldCapture('Font', 'https://fonts.example.com/roboto.woff2'), false);
  });

  it('Stylesheet is filtered', () => {
    assert.equal(shouldCapture('Stylesheet', 'https://example.com/style.css'), false);
  });

  it('Media is filtered', () => {
    assert.equal(shouldCapture('Media', 'https://example.com/video.mp4'), false);
  });
});

// 3. Filtering — URL patterns
describe('shouldCapture: URL patterns are filtered', () => {
  it('data: URL is filtered', () => {
    assert.equal(shouldCapture('Fetch', 'data:text/plain;base64,SGVsbG8='), false);
  });

  it('.js file extension is filtered (even for Fetch type)', () => {
    assert.equal(shouldCapture('Fetch', 'https://example.com/bundle.js'), false);
  });

  it('.css file extension is filtered', () => {
    assert.equal(shouldCapture('XHR', 'https://example.com/style.css'), false);
  });

  it('.png file extension is filtered', () => {
    assert.equal(shouldCapture('XHR', 'https://example.com/img.png'), false);
  });

  it('chrome:// URL is filtered', () => {
    assert.equal(shouldCapture('Document', 'chrome://newtab/'), false);
  });

  it('chrome-extension:// URL is filtered', () => {
    assert.equal(shouldCapture('Fetch', 'chrome-extension://abc123/bg.js'), false);
  });

  it('/_next/static/ path prefix is filtered', () => {
    assert.equal(shouldCapture('Fetch', 'https://example.com/_next/static/chunks/main.js'), false);
  });

  it('/static/ path prefix is filtered', () => {
    assert.equal(shouldCapture('XHR', 'https://example.com/static/assets/logo.png'), false);
  });
});

// 4. Request capture — requestWillBeSent stores pending request
describe('NetworkInspector: requestWillBeSent stores pending request', () => {
  let inspector, db, browserSessionId, targetSessionDbId;

  beforeEach(() => {
    ({ inspector, db, browserSessionId, targetSessionDbId } = makeInspector());
    const cdpSend = makeCdpSend({});
    inspector.attachToSession({ sessionId: 's1', browserSessionId, targetSessionDbId, cdpSend });
  });

  afterEach(() => { db.close(); });

  it('increments requestCount and stores pending state (not yet in DB)', () => {
    assert.equal(inspector.requestCount, 0);

    fireEvent(inspector, 's1', 'Network.requestWillBeSent', makeRequest());

    assert.equal(inspector.requestCount, 1);
    // Request not yet in DB — only in memory
    const row = db.prepare('SELECT * FROM network_requests').get();
    assert.equal(row, undefined, 'should not be in DB yet');
    // Pending map should have an entry
    assert.equal(inspector._pending.size, 1);
  });

  it('does not count filtered requests in requestCount', () => {
    fireEvent(inspector, 's1', 'Network.requestWillBeSent', makeRequest({
      type: 'Script', // filtered
      request: { url: 'https://cdn.example.com/app.js', method: 'GET', headers: {} },
    }));

    assert.equal(inspector.requestCount, 0);
    assert.equal(inspector.filteredCount, 1);
  });
});

// 5. Response capture — responseReceived updates pending request
describe('NetworkInspector: responseReceived updates pending state', () => {
  let inspector, db, browserSessionId, targetSessionDbId;

  beforeEach(() => {
    ({ inspector, db, browserSessionId, targetSessionDbId } = makeInspector());
    const cdpSend = makeCdpSend({});
    inspector.attachToSession({ sessionId: 's1', browserSessionId, targetSessionDbId, cdpSend });
  });

  afterEach(() => { db.close(); });

  it('updates status and mimeType on pending request', () => {
    fireEvent(inspector, 's1', 'Network.requestWillBeSent', makeRequest());
    fireEvent(inspector, 's1', 'Network.responseReceived', makeResponse());

    const pending = inspector._pending.get('s1:req-1');
    assert.ok(pending, 'pending entry should still exist');
    assert.equal(pending.status, 200);
    assert.equal(pending.mimeType, 'application/json');
  });
});

// 6. Body retrieval success — loadingFinished triggers getResponseBody, persists to DB
describe('NetworkInspector: loadingFinished persists request + response to DB', () => {
  let inspector, db, browserSessionId, targetSessionDbId, cdpSend;

  beforeEach(() => {
    ({ inspector, db, browserSessionId, targetSessionDbId } = makeInspector());
    cdpSend = makeCdpSend({
      'Network.getResponseBody': { body: '{"hello":"world"}', base64Encoded: false },
    });
    inspector.attachToSession({ sessionId: 's1', browserSessionId, targetSessionDbId, cdpSend });
  });

  afterEach(() => { db.close(); });

  it('persists network_request and network_response rows after loadingFinished', async () => {
    fireEvent(inspector, 's1', 'Network.requestWillBeSent', makeRequest());
    fireEvent(inspector, 's1', 'Network.responseReceived', makeResponse());
    fireEvent(inspector, 's1', 'Network.loadingFinished', {
      requestId: 'req-1',
      timestamp: Date.now() / 1000,
      encodedDataLength: 17,
    });

    await waitFor(() => inspector.responseCount === 1);

    const reqRow = db.prepare('SELECT * FROM network_requests WHERE cdp_request_id = ?').get('req-1');
    assert.ok(reqRow, 'network_request row should exist');
    assert.equal(reqRow.url, 'https://api.example.com/data');
    assert.equal(reqRow.method, 'GET');
    assert.equal(reqRow.resource_type, 'Fetch');
    assert.equal(reqRow.browser_session_id, browserSessionId);
    assert.equal(reqRow.target_session_id, targetSessionDbId);

    const respRow = getNetworkResponseByRequestId(db, reqRow.id);
    assert.ok(respRow, 'network_response row should exist');
    assert.equal(respRow.status_code, 200);
    assert.equal(respRow.mime_type, 'application/json');
    assert.equal(respRow.response_body, '{"hello":"world"}');
    assert.equal(respRow.capture_success, 1);
    assert.equal(respRow.source, 'CDP');
  });
});

// 6b. Identical request+response deduplication (within capture.dedupeIdenticalNetworkMs)
describe('NetworkInspector: identical network deduplication', () => {
  const dedupeConfig = {
    capture: {
      maxBodySizeBytes: 512 * 1024,
      dedupeIdenticalNetworkMs: 60_000,
    },
  };

  it('persists a single row when two completed loads are byte-identical', async () => {
    const { inspector, db, browserSessionId, targetSessionDbId } = makeInspector(dedupeConfig);
    const cdpSend = makeCdpSend({
      'Network.getResponseBody': { body: '{"hello":"world"}', base64Encoded: false },
    });
    inspector.attachToSession({ sessionId: 's1', browserSessionId, targetSessionDbId, cdpSend });

    fireEvent(inspector, 's1', 'Network.requestWillBeSent', makeRequest({ requestId: 'req-a' }));
    fireEvent(inspector, 's1', 'Network.responseReceived', makeResponse('req-a'));
    fireEvent(inspector, 's1', 'Network.loadingFinished', {
      requestId: 'req-a',
      timestamp: Date.now() / 1000,
      encodedDataLength: 17,
    });
    await waitFor(() => inspector.responseCount === 1);

    fireEvent(inspector, 's1', 'Network.requestWillBeSent', makeRequest({ requestId: 'req-b' }));
    fireEvent(inspector, 's1', 'Network.responseReceived', makeResponse('req-b'));
    fireEvent(inspector, 's1', 'Network.loadingFinished', {
      requestId: 'req-b',
      timestamp: Date.now() / 1000,
      encodedDataLength: 17,
    });
    await waitFor(() => inspector.identicalNetworkDedupeSkipped === 1);

    const n = db.prepare('SELECT count(*) as n FROM network_requests').get().n;
    assert.equal(n, 1, 'duplicate identical capture should not insert a second request row');
    assert.equal(inspector.responseCount, 1);
    assert.equal(inspector.requestCount, 1);

    db.close();
  });

  it('stores two rows when dedupeIdenticalNetworkMs is 0', async () => {
    const { inspector, db, browserSessionId, targetSessionDbId } = makeInspector({
      capture: { maxBodySizeBytes: 512 * 1024, dedupeIdenticalNetworkMs: 0 },
    });
    const cdpSend = makeCdpSend({
      'Network.getResponseBody': { body: '{"hello":"world"}', base64Encoded: false },
    });
    inspector.attachToSession({ sessionId: 's1', browserSessionId, targetSessionDbId, cdpSend });

    for (const rid of ['req-a', 'req-b']) {
      fireEvent(inspector, 's1', 'Network.requestWillBeSent', makeRequest({ requestId: rid }));
      fireEvent(inspector, 's1', 'Network.responseReceived', makeResponse(rid));
      fireEvent(inspector, 's1', 'Network.loadingFinished', {
        requestId: rid,
        timestamp: Date.now() / 1000,
        encodedDataLength: 17,
      });
    }
    await waitFor(() => inspector.responseCount === 2);

    const n = db.prepare('SELECT count(*) as n FROM network_requests').get().n;
    assert.equal(n, 2);
    assert.equal(inspector.identicalNetworkDedupeSkipped, 0);

    db.close();
  });
});

// 7. Body retrieval failure — getResponseBody throws, capture_success=0, no crash
describe('NetworkInspector: body retrieval failure sets capture_success=0', () => {
  let inspector, db, browserSessionId, targetSessionDbId;

  beforeEach(() => {
    ({ inspector, db, browserSessionId, targetSessionDbId } = makeInspector());
    const cdpSend = makeCdpSend({
      'Network.getResponseBody': new Error('No resource with given identifier found'),
    });
    inspector.attachToSession({ sessionId: 's1', browserSessionId, targetSessionDbId, cdpSend });
  });

  afterEach(() => { db.close(); });

  it('still persists rows but with capture_success=0, does not crash', async () => {
    fireEvent(inspector, 's1', 'Network.requestWillBeSent', makeRequest());
    fireEvent(inspector, 's1', 'Network.responseReceived', makeResponse());
    fireEvent(inspector, 's1', 'Network.loadingFinished', {
      requestId: 'req-1',
      timestamp: Date.now() / 1000,
      encodedDataLength: 0,
    });

    await waitFor(() => inspector.responseCount === 1);

    const reqRow = db.prepare('SELECT * FROM network_requests WHERE cdp_request_id = ?').get('req-1');
    assert.ok(reqRow, 'network_request row should exist');

    const respRow = getNetworkResponseByRequestId(db, reqRow.id);
    assert.ok(respRow, 'network_response row should exist');
    assert.equal(respRow.capture_success, 0, 'capture_success should be 0');
    assert.equal(respRow.response_body, null, 'body should be null on failure');

    assert.equal(inspector.bodyFailureCount, 1);
    assert.equal(inspector.bodySuccessCount, 0);
  });
});

// 8. Body truncation
describe('NetworkInspector: body > maxBodySizeBytes is truncated', () => {
  let inspector, db, browserSessionId, targetSessionDbId;

  beforeEach(() => {
    // Set a tiny max body size for testing
    const config = { capture: { maxBodySizeBytes: 10 } };
    ({ inspector, db, browserSessionId, targetSessionDbId } = makeInspector(config));
    // Make inspector with tiny limit
    const { db: db2, browserSessionId: bsid, targetSessionDbId: tsid } = makeDb();
    // Re-use the db2 for this test
    inspector = new NetworkInspector(config, db2);
    db.close();
    db = db2;
    browserSessionId = bsid;
    targetSessionDbId = tsid;

    const body20Chars = 'ABCDEFGHIJKLMNOPQRST'; // 20 chars > 10
    const cdpSend = makeCdpSend({
      'Network.getResponseBody': { body: body20Chars, base64Encoded: false },
    });
    inspector.attachToSession({ sessionId: 's1', browserSessionId, targetSessionDbId, cdpSend });
  });

  afterEach(() => { db.close(); });

  it('truncates body and sets response_body_truncated=1', async () => {
    fireEvent(inspector, 's1', 'Network.requestWillBeSent', makeRequest());
    fireEvent(inspector, 's1', 'Network.responseReceived', makeResponse());
    fireEvent(inspector, 's1', 'Network.loadingFinished', {
      requestId: 'req-1',
      timestamp: Date.now() / 1000,
      encodedDataLength: 20,
    });

    await waitFor(() => inspector.responseCount === 1);

    const reqRow = db.prepare('SELECT * FROM network_requests WHERE cdp_request_id = ?').get('req-1');
    const respRow = getNetworkResponseByRequestId(db, reqRow.id);
    assert.ok(respRow, 'response row should exist');
    assert.equal(respRow.response_body_truncated, 1);
    assert.equal(respRow.response_body.length, 10, 'body should be truncated to maxBodySizeBytes');
    assert.equal(respRow.response_body, 'ABCDEFGHIJ');
  });
});

// 9. Failed request — loadingFailed persists with error_text
describe('NetworkInspector: loadingFailed persists error_text', () => {
  let inspector, db, browserSessionId, targetSessionDbId;

  beforeEach(() => {
    ({ inspector, db, browserSessionId, targetSessionDbId } = makeInspector());
    const cdpSend = makeCdpSend({});
    inspector.attachToSession({ sessionId: 's1', browserSessionId, targetSessionDbId, cdpSend });
  });

  afterEach(() => { db.close(); });

  it('persists network_request with error_text and status=0 on loadingFailed', () => {
    fireEvent(inspector, 's1', 'Network.requestWillBeSent', makeRequest());
    fireEvent(inspector, 's1', 'Network.loadingFailed', {
      requestId: 'req-1',
      errorText: 'net::ERR_CONNECTION_REFUSED',
      timestamp: Date.now() / 1000,
    });

    const reqRow = db.prepare('SELECT * FROM network_requests WHERE cdp_request_id = ?').get('req-1');
    assert.ok(reqRow, 'network_request row should exist');
    assert.equal(reqRow.status, 0);
    assert.equal(reqRow.error_text, 'net::ERR_CONNECTION_REFUSED');
    // No response row should exist
    const respRow = getNetworkResponseByRequestId(db, reqRow.id);
    assert.equal(respRow, undefined, 'no network_response row for failed request');
  });
});

// 10. JSON body parsing
describe('NetworkInspector: JSON body is parsed into response_body_json', () => {
  let inspector, db, browserSessionId, targetSessionDbId;

  beforeEach(() => {
    ({ inspector, db, browserSessionId, targetSessionDbId } = makeInspector());
    const cdpSend = makeCdpSend({
      'Network.getResponseBody': {
        body: '{"users":[{"id":1,"name":"Alice"}]}',
        base64Encoded: false,
      },
    });
    inspector.attachToSession({ sessionId: 's1', browserSessionId, targetSessionDbId, cdpSend });
  });

  afterEach(() => { db.close(); });

  it('populates response_body_json for JSON mime type responses', async () => {
    fireEvent(inspector, 's1', 'Network.requestWillBeSent', makeRequest());
    fireEvent(inspector, 's1', 'Network.responseReceived', makeResponse('req-1', {
      response: {
        url: 'https://api.example.com/data',
        status: 200,
        statusText: 'OK',
        headers: { 'content-type': 'application/json' },
        mimeType: 'application/json',
        timing: null,
      },
    }));
    fireEvent(inspector, 's1', 'Network.loadingFinished', {
      requestId: 'req-1',
      timestamp: Date.now() / 1000,
      encodedDataLength: 35,
    });

    await waitFor(() => inspector.responseCount === 1);

    const reqRow = db.prepare('SELECT * FROM network_requests WHERE cdp_request_id = ?').get('req-1');
    const respRow = getNetworkResponseByRequestId(db, reqRow.id);
    assert.ok(respRow.response_body_json, 'response_body_json should be populated');
    // Should be valid JSON
    const parsed = JSON.parse(respRow.response_body_json);
    assert.ok(Array.isArray(parsed.users), 'parsed JSON should have users array');
  });
});

// 11. Request count / response count metrics
describe('NetworkInspector: metrics counters', () => {
  let inspector, db, browserSessionId, targetSessionDbId;

  beforeEach(() => {
    ({ inspector, db, browserSessionId, targetSessionDbId } = makeInspector());
    const cdpSend = makeCdpSend({
      'Network.getResponseBody': { body: 'ok', base64Encoded: false },
    });
    inspector.attachToSession({ sessionId: 's1', browserSessionId, targetSessionDbId, cdpSend });
  });

  afterEach(() => { db.close(); });

  it('requestCount increments on each qualifying request', () => {
    assert.equal(inspector.requestCount, 0);
    fireEvent(inspector, 's1', 'Network.requestWillBeSent', makeRequest());
    assert.equal(inspector.requestCount, 1);
    fireEvent(inspector, 's1', 'Network.requestWillBeSent', {
      ...makeRequest(), requestId: 'req-2',
    });
    assert.equal(inspector.requestCount, 2);
  });

  it('filteredCount increments for excluded resource types', () => {
    assert.equal(inspector.filteredCount, 0);
    fireEvent(inspector, 's1', 'Network.requestWillBeSent', makeRequest({
      type: 'Script',
      request: { url: 'https://cdn.example.com/app.js', method: 'GET', headers: {} },
    }));
    assert.equal(inspector.filteredCount, 1);
    assert.equal(inspector.requestCount, 0);
  });

  it('responseCount increments after loadingFinished + body retrieval', async () => {
    assert.equal(inspector.responseCount, 0);

    fireEvent(inspector, 's1', 'Network.requestWillBeSent', makeRequest());
    fireEvent(inspector, 's1', 'Network.responseReceived', makeResponse());
    fireEvent(inspector, 's1', 'Network.loadingFinished', {
      requestId: 'req-1',
      timestamp: Date.now() / 1000,
      encodedDataLength: 2,
    });

    await waitFor(() => inspector.responseCount === 1);
    assert.equal(inspector.responseCount, 1);
    assert.equal(inspector.bodySuccessCount, 1);
  });
});

// 12. Session detach cleanup
describe('NetworkInspector: session detach stops processing', () => {
  let inspector, db, browserSessionId, targetSessionDbId;

  beforeEach(() => {
    ({ inspector, db, browserSessionId, targetSessionDbId } = makeInspector());
    const cdpSend = makeCdpSend({
      'Network.getResponseBody': { body: 'ok', base64Encoded: false },
    });
    inspector.attachToSession({ sessionId: 's1', browserSessionId, targetSessionDbId, cdpSend });
  });

  afterEach(() => { db.close(); });

  it('after detachFromSession, events are silently ignored', () => {
    fireEvent(inspector, 's1', 'Network.requestWillBeSent', makeRequest());
    assert.equal(inspector.requestCount, 1);

    inspector.detachFromSession('s1');

    // Fire another event — should be ignored
    fireEvent(inspector, 's1', 'Network.requestWillBeSent', {
      ...makeRequest(), requestId: 'req-2',
    });
    assert.equal(inspector.requestCount, 1, 'count should not increase after detach');
  });

  it('pending requests are cleaned up on detach', () => {
    fireEvent(inspector, 's1', 'Network.requestWillBeSent', makeRequest());
    assert.equal(inspector._pending.size, 1);

    inspector.detachFromSession('s1');
    assert.equal(inspector._pending.size, 0);
  });
});

// 13. Extra request headers merge
describe('NetworkInspector: requestWillBeSentExtraInfo merges headers', () => {
  let inspector, db, browserSessionId, targetSessionDbId;

  beforeEach(() => {
    ({ inspector, db, browserSessionId, targetSessionDbId } = makeInspector());
    const cdpSend = makeCdpSend({
      'Network.getResponseBody': { body: '{}', base64Encoded: false },
    });
    inspector.attachToSession({ sessionId: 's1', browserSessionId, targetSessionDbId, cdpSend });
  });

  afterEach(() => { db.close(); });

  it('merges extra headers into pending request before DB persist', async () => {
    fireEvent(inspector, 's1', 'Network.requestWillBeSent', makeRequest({
      request: {
        url: 'https://api.example.com/data',
        method: 'GET',
        headers: { 'Accept': 'application/json' },
      },
    }));

    // Extra info arrives with additional headers
    fireEvent(inspector, 's1', 'Network.requestWillBeSentExtraInfo', {
      requestId: 'req-1',
      headers: {
        'Cookie': 'session=abc123',
        'X-Custom-Header': 'value',
      },
    });

    fireEvent(inspector, 's1', 'Network.responseReceived', makeResponse());
    fireEvent(inspector, 's1', 'Network.loadingFinished', {
      requestId: 'req-1',
      timestamp: Date.now() / 1000,
      encodedDataLength: 2,
    });

    await waitFor(() => inspector.responseCount === 1);

    const reqRow = db.prepare('SELECT * FROM network_requests WHERE cdp_request_id = ?').get('req-1');
    assert.ok(reqRow, 'request row should exist');

    const headers = JSON.parse(reqRow.request_headers);
    assert.equal(headers['Accept'], 'application/json', 'original header preserved');
    assert.equal(headers['Cookie'], 'session=abc123', 'extra header merged in');
    assert.equal(headers['X-Custom-Header'], 'value', 'extra header merged in');
  });

  it('ignores extraInfo for unknown requestId', () => {
    // No crash expected
    fireEvent(inspector, 's1', 'Network.requestWillBeSentExtraInfo', {
      requestId: 'unknown-req',
      headers: { 'X-Extra': '1' },
    });
    assert.equal(inspector._pending.size, 0);
  });
});
