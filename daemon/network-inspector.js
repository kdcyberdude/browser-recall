import { EventEmitter } from 'node:events';
import {
  insertNetworkRequest,
} from '../storage/writers/network-requests.js';
import {
  insertNetworkResponse,
} from '../storage/writers/network-responses.js';
import {
  insertWebSocketSession,
  updateWebSocketSessionClose,
  insertWebSocketMessage,
} from '../storage/writers/websockets.js';

/**
 * Resource types that should be captured.
 * Everything else is filtered out to reduce noise.
 */
const INCLUDED_RESOURCE_TYPES = new Set([
  'XHR', 'Fetch', 'Document', 'WebSocket', 'EventSource',
]);

/**
 * Static asset file extensions to exclude.
 */
const EXCLUDED_EXTENSIONS = [
  '.js', '.css', '.png', '.jpg', '.jpeg', '.gif', '.svg',
  '.ico', '.woff', '.woff2', '.ttf', '.eot', '.map',
];

/**
 * Static asset path prefixes to exclude (CDN / build artifacts).
 */
const EXCLUDED_PATH_PREFIXES = [
  '/_next/static/', '/static/', '/assets/', '/bundles/',
];

/**
 * Returns true if the request should be captured, false if it should be filtered.
 *
 * @param {string} resourceType  CDP resourceType (e.g. 'XHR', 'Script')
 * @param {string} url
 * @returns {boolean}
 */
export function shouldCapture(resourceType, url) {
  // Must be an included resource type
  if (!INCLUDED_RESOURCE_TYPES.has(resourceType)) return false;

  // Exclude data: URIs
  if (url.startsWith('data:')) return false;

  // Exclude chrome:// and chrome-extension://
  if (url.startsWith('chrome://') || url.startsWith('chrome-extension://')) return false;

  // Exclude by file extension (check path portion only)
  let pathname = url;
  try {
    pathname = new URL(url).pathname;
  } catch {
    // Not a valid URL — use as-is for extension check
  }
  const lower = pathname.toLowerCase();
  for (const ext of EXCLUDED_EXTENSIONS) {
    if (lower.endsWith(ext)) return false;
  }

  // Exclude common static asset path prefixes
  for (const prefix of EXCLUDED_PATH_PREFIXES) {
    if (lower.startsWith(prefix)) return false;
  }

  return true;
}

/**
 * Try to parse a string as JSON; return the parsed value or null.
 * @param {string|null|undefined} s
 * @returns {string|null}
 */
function tryJsonStringify(s) {
  if (!s) return null;
  try {
    JSON.parse(s);
    return s; // Already JSON — store as-is
  } catch {
    return null;
  }
}

/**
 * NetworkInspector
 *
 * Attaches to CDP target sessions and captures qualifying network
 * requests and responses, persisting them to the database.
 *
 * When config.capture.jsFallbackEnabled is true, also listens for
 * Runtime.consoleAPICalled events bearing the __RECALL_NETWORK__ prefix
 * and creates synthetic network_request rows for any requests not already
 * captured by CDP.
 *
 * Emits:
 *   'request-captured'  — { sessionId, networkRequestId }
 *   'response-captured' — { sessionId, networkRequestId }
 */
export class NetworkInspector extends EventEmitter {
  /**
   * @param {{ capture: { maxBodySizeBytes?: number, jsFallbackEnabled?: boolean } }} config
   * @param {import('better-sqlite3').Database} db
   */
  constructor(config, db) {
    super();
    this.config = config;
    this.db = db;

    /**
     * sessionId → Set of event-method → handler function
     * Used to remove listeners when detaching.
     * @type {Map<string, { handler: Function }>}
     */
    this._sessions = new Map();

    /**
     * sessionId + cdpRequestId → pending request state.
     * Key format: `${sessionId}:${cdpRequestId}`
     * @type {Map<string, object>}
     */
    this._pending = new Map();

    this._requestCount = 0;
    this._responseCount = 0;
    this._bodySuccessCount = 0;
    this._bodyFailureCount = 0;
    this._filteredCount = 0;

    /** @type {import('./navigation-tracker.js').NavigationTracker|null} */
    this._navigationTracker = null;

    /** @type {import('./correlation-engine.js').CorrelationEngine|null} */
    this._correlationEngine = null;

    /** @type {import('./cookie-harvester.js').CookieHarvester|null} */
    this._cookieHarvester = null;

    /**
     * CDP requestId → { dbRowId, browserName }  for open WS sessions
     * @type {Map<string, { dbRowId: number|bigint, browserName: string }>}
     */
    this._wsSessions = new Map();

    this._wsSessionCount = 0;
    this._wsMessageCount = 0;

    /**
     * Recent CDP requests for JS fallback deduplication.
     * Entries: { url, method, browserSessionId, insertedAt }
     * Kept for at most 5 seconds then pruned.
     * @type {Array<{ url: string, method: string, browserSessionId: number, insertedAt: number }>}
     */
    this._recentCdpUrls = [];

    this._jsFallbackRequestCount = 0;
  }

  /**
   * Inject a NavigationTracker so network requests can be linked to page visits.
   * @param {import('./navigation-tracker.js').NavigationTracker} tracker
   */
  setNavigationTracker(tracker) {
    this._navigationTracker = tracker;
  }

  /**
   * Inject a CorrelationEngine so completed requests can trigger correlation passes.
   * @param {import('./correlation-engine.js').CorrelationEngine} engine
   */
  setCorrelationEngine(engine) {
    this._correlationEngine = engine;
  }

  /**
   * Inject a CookieHarvester so auth responses trigger cookie snapshots.
   * @param {import('./cookie-harvester.js').CookieHarvester} harvester
   */
  setCookieHarvester(harvester) {
    this._cookieHarvester = harvester;
  }

  // ── Public API ─────────────────────────────────────────────────────────────

  /**
   * Subscribe to CDP network events for a target session.
   *
   * @param {{
   *   sessionId: string,
   *   browserSessionId: number,
   *   targetSessionDbId: number|bigint|null,
   *   cdpSend: (method: string, params: object) => Promise<object>,
   *   browserName?: string
   * }} opts
   */
  attachToSession({ sessionId, browserSessionId, targetSessionDbId, cdpSend, browserName }) {
    if (this._sessions.has(sessionId)) return;

    const handler = (method, params) => {
      this._handleNetworkEvent(sessionId, browserSessionId, targetSessionDbId, cdpSend, method, params, browserName);
    };

    this._sessions.set(sessionId, { handler, cdpSend, browserSessionId, targetSessionDbId, browserName });
  }

  /**
   * Unsubscribe from a session's events and clean up pending state.
   * @param {string} sessionId
   */
  detachFromSession(sessionId) {
    if (!this._sessions.has(sessionId)) return;
    this._sessions.delete(sessionId);

    // Drop any pending requests for this session
    for (const key of this._pending.keys()) {
      if (key.startsWith(`${sessionId}:`)) {
        this._pending.delete(key);
      }
    }
  }

  /**
   * Dispatch a CDP event received from TargetSessionManager into the inspector.
   *
   * This is the entry point called by TargetSessionManager via `session-event`.
   *
   * @param {{ sessionId: string, method: string, params: object }} evt
   */
  handleSessionEvent({ sessionId, method, params }) {
    const entry = this._sessions.get(sessionId);
    if (!entry) return;
    entry.handler(method, params);
  }

  stop() {
    this._sessions.clear();
    this._pending.clear();
  }

  // ── Metrics ────────────────────────────────────────────────────────────────

  get requestCount() { return this._requestCount; }
  get responseCount() { return this._responseCount; }
  get bodySuccessCount() { return this._bodySuccessCount; }
  get bodyFailureCount() { return this._bodyFailureCount; }
  get filteredCount() { return this._filteredCount; }
  get wsSessionCount() { return this._wsSessionCount; }
  get wsMessageCount() { return this._wsMessageCount; }
  get jsFallbackRequestCount() { return this._jsFallbackRequestCount; }

  // ── Internal event routing ─────────────────────────────────────────────────

  /**
   * @param {string} sessionId
   * @param {number} browserSessionId
   * @param {number|bigint|null} targetSessionDbId
   * @param {Function} cdpSend
   * @param {string} method
   * @param {object} params
   * @param {string} [browserName]
   */
  _handleNetworkEvent(sessionId, browserSessionId, targetSessionDbId, cdpSend, method, params, browserName) {
    switch (method) {
      case 'Network.requestWillBeSent':
        this._onRequestWillBeSent(sessionId, browserSessionId, targetSessionDbId, params);
        break;
      case 'Network.responseReceived':
        this._onResponseReceived(sessionId, params, browserName);
        break;
      case 'Network.loadingFinished':
        this._onLoadingFinished(sessionId, cdpSend, params);
        break;
      case 'Network.loadingFailed':
        this._onLoadingFailed(sessionId, params);
        break;
      case 'Network.requestWillBeSentExtraInfo':
        this._onRequestWillBeSentExtraInfo(sessionId, params);
        break;
      // WebSocket events
      case 'Network.webSocketCreated':
        this._onWebSocketCreated(sessionId, browserSessionId, targetSessionDbId, params);
        break;
      case 'Network.webSocketHandshakeResponseReceived':
        // Nothing extra needed — session already created
        break;
      case 'Network.webSocketFrameSent':
        this._onWebSocketFrame(sessionId, params, 'sent');
        break;
      case 'Network.webSocketFrameReceived':
        this._onWebSocketFrame(sessionId, params, 'received');
        break;
      case 'Network.webSocketClosed':
        this._onWebSocketClosed(sessionId, params);
        break;
      case 'Network.webSocketFrameError':
        // Logged but not stored
        break;
      // JS fallback: synthetic network events from console messages
      case 'Runtime.consoleAPICalled':
        if (this.config?.capture?.jsFallbackEnabled) {
          this._onFallbackConsoleAPICalled(sessionId, browserSessionId, targetSessionDbId, params);
        }
        break;
      default:
        break;
    }
  }

  /**
   * @param {string} sessionId
   * @param {number} browserSessionId
   * @param {number|bigint|null} targetSessionDbId
   * @param {object} params
   */
  _onRequestWillBeSent(sessionId, browserSessionId, targetSessionDbId, params) {
    const {
      requestId: cdpRequestId,
      request,
      type: resourceType,
      initiator,
      timestamp,
      frameId,
      loaderId,
      documentURL,
    } = params;

    const url = request?.url ?? '';

    if (!shouldCapture(resourceType, url)) {
      this._filteredCount++;
      return;
    }

    const key = `${sessionId}:${cdpRequestId}`;
    this._pending.set(key, {
      cdpRequestId,
      sessionId,
      browserSessionId,
      targetSessionDbId: targetSessionDbId != null ? Number(targetSessionDbId) : null,
      url,
      method: request?.method ?? null,
      resourceType,
      initiatorType: initiator?.type ?? null,
      headers: request?.headers ?? {},
      postData: request?.postData ?? null,
      timestamp,
      frameId: frameId ?? null,
      loaderId: loaderId ?? null,
      documentURL: documentURL ?? null,
      // response fields (populated on responseReceived)
      status: null,
      statusText: null,
      mimeType: null,
      responseHeaders: null,
      fromCache: false,
      timing: null,
    });

    // Track for JS fallback deduplication
    this._recentCdpUrls.push({
      url,
      method: request?.method ?? 'GET',
      browserSessionId: Number(browserSessionId),
      insertedAt: Date.now(),
    });
    // Prune entries older than 5 seconds
    const cutoff = Date.now() - 5000;
    this._recentCdpUrls = this._recentCdpUrls.filter((e) => e.insertedAt > cutoff);

    this._requestCount++;
  }

  /**
   * @param {string} sessionId
   * @param {object} params
   * @param {string} [browserName]
   */
  _onResponseReceived(sessionId, params, browserName) {
    const { requestId: cdpRequestId, response } = params;
    const key = `${sessionId}:${cdpRequestId}`;
    const pending = this._pending.get(key);
    if (!pending) return;

    pending.status = response?.status ?? null;
    pending.statusText = response?.statusText ?? null;
    pending.mimeType = response?.mimeType ?? null;
    pending.responseHeaders = response?.headers ?? null;
    pending.fromCache = response?.fromDiskCache || response?.fromServiceWorker || false;
    pending.timing = response?.timing ?? null;

    // Detect Set-Cookie header to trigger a cookie snapshot
    if (browserName && this._cookieHarvester && response?.headers) {
      const headers = response.headers;
      const hasSetCookie = Object.keys(headers).some(
        (k) => k.toLowerCase() === 'set-cookie'
      );
      if (hasSetCookie) {
        this._cookieHarvester.onPotentialAuthResponse(browserName);
      }
    }
  }

  /**
   * @param {string} sessionId
   * @param {Function} cdpSend
   * @param {object} params
   */
  _onLoadingFinished(sessionId, cdpSend, params) {
    const { requestId: cdpRequestId, timestamp: finishedTimestamp, encodedDataLength } = params;
    const key = `${sessionId}:${cdpRequestId}`;
    const pending = this._pending.get(key);
    if (!pending) return;

    this._pending.delete(key);

    // Persist to DB asynchronously — never block the event loop
    this._persistRequest(pending, cdpSend, finishedTimestamp, encodedDataLength).catch((err) => {
      console.error(`[net-inspector] unexpected error persisting request ${cdpRequestId}:`, err.message);
    });
  }

  /**
   * @param {string} sessionId
   * @param {object} params
   */
  _onLoadingFailed(sessionId, params) {
    const {
      requestId: cdpRequestId,
      errorText,
      timestamp: failedTimestamp,
    } = params;

    const key = `${sessionId}:${cdpRequestId}`;
    const pending = this._pending.get(key);
    if (!pending) return;

    this._pending.delete(key);

    const startedAt = pending.timestamp
      ? new Date(pending.timestamp * 1000).toISOString()
      : new Date().toISOString();
    const completedAt = failedTimestamp
      ? new Date(failedTimestamp * 1000).toISOString()
      : new Date().toISOString();

    try {
      const networkRequestId = insertNetworkRequest(this.db, {
        browser_session_id: pending.browserSessionId,
        target_session_id: pending.targetSessionDbId,
        frame_id: pending.frameId,
        page_visit_id: this._navigationTracker?.getActivePageVisitId(sessionId, pending.frameId, pending.loaderId) ?? null,
        cdp_request_id: pending.cdpRequestId,
        loader_id: pending.loaderId,
        url: pending.url,
        method: pending.method,
        resource_type: pending.resourceType,
        initiator_type: pending.initiatorType,
        request_headers: JSON.stringify(pending.headers),
        request_body: pending.postData ?? null,
        request_body_json: tryJsonStringify(pending.postData),
        started_at: startedAt,
        completed_at: completedAt,
        status: 0,
        error_text: errorText ?? null,
      });

      this.emit('request-captured', { sessionId, networkRequestId });
      // Phase 6: notify correlation engine
      if (this._correlationEngine) {
        const req = { id: networkRequestId, target_session_id: pending.targetSessionDbId, started_at: startedAt, completed_at: completedAt, resource_type: pending.resourceType, frame_id: pending.frameId };
        this._correlationEngine.onNetworkRequest(req);
      }
    } catch (err) {
      console.error(`[net-inspector] DB error on loadingFailed for ${cdpRequestId}:`, err.message);
    }
  }

  /**
   * @param {string} sessionId
   * @param {object} params
   */
  _onRequestWillBeSentExtraInfo(sessionId, params) {
    const { requestId: cdpRequestId, headers } = params;
    const key = `${sessionId}:${cdpRequestId}`;
    const pending = this._pending.get(key);
    if (!pending) return;

    // Merge extra headers into existing headers
    if (headers && typeof headers === 'object') {
      pending.headers = { ...pending.headers, ...headers };
    }
  }

  // ── WebSocket event handlers ───────────────────────────────────────────────

  /**
   * @param {string} sessionId
   * @param {number} browserSessionId
   * @param {number|bigint|null} targetSessionDbId
   * @param {object} params
   */
  _onWebSocketCreated(sessionId, browserSessionId, targetSessionDbId, params) {
    const { requestId, url, timestamp } = params;
    if (!requestId) return;

    const openedAt = timestamp
      ? new Date(timestamp * 1000).toISOString()
      : new Date().toISOString();

    let dbRowId;
    try {
      dbRowId = insertWebSocketSession(this.db, {
        browser_session_id: browserSessionId,
        target_session_id: targetSessionDbId != null ? Number(targetSessionDbId) : null,
        page_visit_id: null,
        url: url ?? '',
        opened_at: openedAt,
        closed_at: null,
      });
    } catch (err) {
      console.warn(`[net-inspector] DB error inserting websocket_session for ${requestId}:`, err.message);
      return;
    }

    this._wsSessions.set(`${sessionId}:${requestId}`, { dbRowId });
    this._wsSessionCount++;
    this.emit('ws-session-opened', { sessionId, requestId, dbRowId, url });
  }

  /**
   * @param {string} sessionId
   * @param {object} params
   * @param {'sent'|'received'} direction
   */
  _onWebSocketFrame(sessionId, params, direction) {
    const { requestId, response, timestamp } = params;
    if (!requestId) return;

    const wsKey = `${sessionId}:${requestId}`;
    const wsEntry = this._wsSessions.get(wsKey);
    if (!wsEntry) return;

    const maxPayload = this.config?.capture?.maxWsPayloadBytes ?? 65536;
    let payload = response?.payloadData ?? null;
    const payloadSize = payload != null ? payload.length : 0;

    if (payload != null && payload.length > maxPayload) {
      payload = payload.slice(0, maxPayload) + `[TRUNCATED: original size ${payloadSize}]`;
    }

    const capturedAt = timestamp
      ? new Date(timestamp * 1000).toISOString()
      : new Date().toISOString();

    try {
      insertWebSocketMessage(this.db, {
        ws_session_id: wsEntry.dbRowId,
        direction,
        payload,
        payload_size: payloadSize,
        is_binary: response?.opcode === 2 ? 1 : 0,
        captured_at: capturedAt,
      });
      this._wsMessageCount++;
    } catch (err) {
      console.warn(`[net-inspector] DB error inserting websocket_message for ${requestId}:`, err.message);
    }
  }

  /**
   * @param {string} sessionId
   * @param {object} params
   */
  _onWebSocketClosed(sessionId, params) {
    const { requestId, timestamp } = params;
    if (!requestId) return;

    const wsKey = `${sessionId}:${requestId}`;
    const wsEntry = this._wsSessions.get(wsKey);
    if (!wsEntry) return;

    const closedAt = timestamp
      ? new Date(timestamp * 1000).toISOString()
      : new Date().toISOString();

    try {
      updateWebSocketSessionClose(this.db, wsEntry.dbRowId, closedAt);
    } catch (err) {
      console.warn(`[net-inspector] DB error closing websocket_session for ${requestId}:`, err.message);
    }

    this._wsSessions.delete(wsKey);
    this.emit('ws-session-closed', { sessionId, requestId, dbRowId: wsEntry.dbRowId });
  }

  /**
   * Handle Runtime.consoleAPICalled events for JS fallback network capture.
   * Looks for log messages starting with __RECALL_NETWORK__ and creates synthetic
   * network_request rows for requests not already captured by CDP.
   *
   * @param {string} sessionId
   * @param {number} browserSessionId
   * @param {number|bigint|null} targetSessionDbId
   * @param {object} params  Runtime.consoleAPICalled params
   */
  _onFallbackConsoleAPICalled(sessionId, browserSessionId, targetSessionDbId, params) {
    if (params.type !== 'log') return;

    const args = params.args ?? [];
    if (args.length === 0) return;

    const raw = args[0]?.value;
    if (typeof raw !== 'string' || !raw.startsWith('__RECALL_NETWORK__')) return;

    let data;
    try {
      data = JSON.parse(raw.slice('__RECALL_NETWORK__'.length));
    } catch {
      return;
    }

    const { url, method = 'GET', status, duration_ms } = data;
    if (!url) return;

    // Deduplication: check if CDP already captured this request within the last 5 seconds
    const cutoff = Date.now() - 5000;
    const isDuplicate = this._recentCdpUrls.some(
      (e) =>
        e.insertedAt > cutoff &&
        e.url === url &&
        e.method.toUpperCase() === (method || 'GET').toUpperCase() &&
        e.browserSessionId === Number(browserSessionId)
    );

    if (isDuplicate) return;

    const now = new Date().toISOString();

    try {
      const networkRequestId = insertNetworkRequest(this.db, {
        browser_session_id: Number(browserSessionId),
        target_session_id: targetSessionDbId != null ? Number(targetSessionDbId) : null,
        frame_id: null,
        page_visit_id: null,
        cdp_request_id: null,
        loader_id: null,
        url,
        method: method || 'GET',
        resource_type: data.type === 'xhr' ? 'XHR' : 'Fetch',
        initiator_type: 'js-fallback',
        request_headers: null,
        request_body: null,
        request_body_json: null,
        started_at: now,
        completed_at: now,
        status: status ?? null,
        error_text: data.error ?? null,
      });

      this._jsFallbackRequestCount++;
      this.emit('request-captured', { sessionId, networkRequestId });
    } catch (err) {
      console.warn('[net-inspector] JS fallback: failed to insert synthetic request:', err.message);
    }
  }

  /**
   * Retrieve the response body, then persist both request and response rows.
   *
   * @param {object} pending
   * @param {Function} cdpSend
   * @param {number} finishedTimestamp  CDP timestamp (seconds since epoch)
   * @param {number} encodedDataLength
   */
  async _persistRequest(pending, cdpSend, finishedTimestamp, encodedDataLength) {
    const maxBodySize = this.config?.capture?.maxBodySizeBytes ?? 524288;

    const startedAt = pending.timestamp
      ? new Date(pending.timestamp * 1000).toISOString()
      : new Date().toISOString();
    const completedAt = finishedTimestamp
      ? new Date(finishedTimestamp * 1000).toISOString()
      : new Date().toISOString();

    // Calculate timing
    let ttfbMs = null;
    let durationMs = null;
    if (pending.timing && typeof pending.timing.requestTime === 'number') {
      const reqTime = pending.timing.requestTime; // seconds
      if (typeof pending.timing.receiveHeadersEnd === 'number') {
        ttfbMs = pending.timing.receiveHeadersEnd; // already in ms relative to requestTime
      }
      if (finishedTimestamp) {
        durationMs = (finishedTimestamp - reqTime) * 1000;
      }
    }

    // Persist the request row first
    let networkRequestId;
    try {
      networkRequestId = insertNetworkRequest(this.db, {
        browser_session_id: pending.browserSessionId,
        target_session_id: pending.targetSessionDbId,
        frame_id: pending.frameId,
        page_visit_id: this._navigationTracker?.getActivePageVisitId(pending.sessionId, pending.frameId, pending.loaderId) ?? null,
        cdp_request_id: pending.cdpRequestId,
        loader_id: pending.loaderId,
        url: pending.url,
        method: pending.method,
        resource_type: pending.resourceType,
        initiator_type: pending.initiatorType,
        request_headers: JSON.stringify(pending.headers),
        request_body: pending.postData ?? null,
        request_body_json: tryJsonStringify(pending.postData),
        started_at: startedAt,
        completed_at: completedAt,
        status: pending.status,
        error_text: null,
      });
    } catch (err) {
      console.error(`[net-inspector] DB error inserting network_request ${pending.cdpRequestId}:`, err.message);
      return;
    }

    // Attempt body retrieval
    let bodyString = null;
    let bodyJson = null;
    let truncated = false;
    let captureSuccess = true;
    let captureError = null;

    try {
      const bodyResult = await cdpSend('Network.getResponseBody', { requestId: pending.cdpRequestId });

      let raw = bodyResult.body ?? '';

      if (bodyResult.base64Encoded) {
        raw = Buffer.from(raw, 'base64').toString('utf8');
      }

      // Truncate if over limit
      if (raw.length > maxBodySize) {
        raw = raw.slice(0, maxBodySize);
        truncated = true;
      }

      bodyString = raw;

      // Try to parse JSON body
      const mime = (pending.mimeType ?? '').toLowerCase();
      if (mime.includes('json') || mime.includes('application/')) {
        try {
          JSON.parse(raw);
          bodyJson = raw; // Store original JSON string
        } catch {
          // Not JSON
        }
      }

      this._bodySuccessCount++;
    } catch (err) {
      captureSuccess = false;
      captureError = err.message ?? String(err);
      this._bodyFailureCount++;
    }

    // Persist response row
    try {
      const networkResponseId = insertNetworkResponse(this.db, {
        network_request_id: networkRequestId,
        status_code: pending.status,
        status_text: pending.statusText,
        mime_type: pending.mimeType,
        response_headers: pending.responseHeaders ? JSON.stringify(pending.responseHeaders) : null,
        response_body: bodyString,
        response_body_json: bodyJson,
        response_body_truncated: truncated ? 1 : 0,
        ttfb_ms: ttfbMs,
        duration_ms: durationMs,
        body_size_bytes: encodedDataLength ?? (bodyString ? bodyString.length : null),
        source: 'CDP',
        capture_success: captureSuccess ? 1 : 0,
      });
      this._responseCount++;
      this.emit('request-captured', { sessionId: pending.sessionId, networkRequestId });
      this.emit('response-captured', { sessionId: pending.sessionId, networkRequestId, networkResponseId });
      // Phase 6: notify correlation engine
      if (this._correlationEngine) {
        const req = { id: networkRequestId, target_session_id: pending.targetSessionDbId, started_at: startedAt, completed_at: completedAt, resource_type: pending.resourceType, frame_id: pending.frameId };
        this._correlationEngine.onNetworkRequest(req);
      }
    } catch (err) {
      console.error(`[net-inspector] DB error inserting network_response for request ${networkRequestId}:`, err.message);
    }
  }
}
