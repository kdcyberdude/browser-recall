import { createHash } from 'node:crypto';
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
import { log } from './logger.js';
import { metrics, M } from './metrics.js';

const _log = log.child('network-inspector');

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
 * Default tracker/analytics URL substrings to exclude.
 * These can be overridden or extended via config.capture.excludeTrackerPatterns.
 */
const DEFAULT_TRACKER_PATTERNS = [
  'analytics', 'telemetry', 'tracking', 'beacon',
  'pixel', 'gtag', 'collect', 'ping', 'heartbeat',
  'metrics', 'rum', 'sentry', 'datadog', 'newrelic',
  'hotjar', 'mixpanel', 'segment', 'amplitude',
];

/**
 * Returns true if the request should be captured, false if it should be filtered.
 *
 * Accepts an optional config object to support runtime-configured patterns
 * (capture.excludeUrlPatterns, capture.excludeTrackerPatterns).
 *
 * @param {string} resourceType  CDP resourceType (e.g. 'XHR', 'Script')
 * @param {string} url
 * @param {object} [captureConfig]  config.capture section
 * @returns {boolean}
 */
export function shouldCapture(resourceType, url, captureConfig) {
  // Must be an included resource type
  if (!INCLUDED_RESOURCE_TYPES.has(resourceType)) return false;

  // Exclude data: URIs
  if (url.startsWith('data:')) return false;

  // Exclude chrome:// and chrome-extension://
  if (url.startsWith('chrome://') || url.startsWith('chrome-extension://')) return false;

  // Exclude by file extension (check path portion only)
  let pathname = url;
  let hostname = '';
  try {
    const parsed = new URL(url);
    pathname = parsed.pathname;
    hostname = parsed.hostname;
  } catch {
    // Not a valid URL — use as-is for extension check
  }
  const lowerPath = pathname.toLowerCase();
  const lowerUrl = url.toLowerCase();

  for (const ext of EXCLUDED_EXTENSIONS) {
    if (lowerPath.endsWith(ext)) return false;
  }

  // Exclude common static asset path prefixes
  for (const prefix of EXCLUDED_PATH_PREFIXES) {
    if (lowerPath.startsWith(prefix)) return false;
  }

  // Config-driven domain exclusions
  const excludeDomains = captureConfig?.excludeDomains ?? [];
  if (excludeDomains.length > 0 && hostname) {
    for (const domain of excludeDomains) {
      if (hostname === domain || hostname.endsWith(`.${domain}`)) return false;
    }
  }

  // Config-driven URL pattern exclusions (substring match on full URL)
  const excludeUrlPatterns = captureConfig?.excludeUrlPatterns ?? [];
  for (const pattern of excludeUrlPatterns) {
    if (lowerUrl.includes(pattern.toLowerCase())) return false;
  }

  // Tracker/analytics pattern exclusions. Matched against whole tokens, not raw substrings:
  // a hostname label part may start with the pattern (google-analytics.com, browser-intake-datadoghq.com),
  // a whole path segment (minus extension) must equal it (/collect, /g/collect, /rum, /beacon.gif). A substring match dropped real
  // endpoints such as /forum (rum), /shopping (ping), /collections (collect) and /orders/1/tracking.
  const trackerPatterns = captureConfig?.excludeTrackerPatterns ?? DEFAULT_TRACKER_PATTERNS;
  if (trackerPatterns.length > 0 && isTrackerUrl(hostname, lowerPath, trackerPatterns)) return false;

  return true;
}

/**
 * True if the URL looks like tracker/analytics traffic (see shouldCapture).
 * @param {string} hostname
 * @param {string} lowerPath
 * @param {string[]} patterns
 * @returns {boolean}
 */
export function isTrackerUrl(hostname, lowerPath, patterns) {
  const hostTokens = hostname.toLowerCase().split(/[.\-_]/).filter(Boolean);
  const pathTokens = lowerPath.split('/').filter(Boolean).map((seg) => seg.replace(/\.[a-z0-9]+$/, ''));
  for (const raw of patterns) {
    const p = raw.toLowerCase();
    if (hostTokens.some((t) => t.startsWith(p))) return true;
    if (pathTokens.some((t) => t === p)) return true;
  }
  return false;
}

/**
 * Request body of a CDP Network.Request: postData, else the joined postDataEntries (base64 bytes).
 * @param {object} request
 * @returns {string|null}
 */
function requestBody(request) {
  if (request?.postData != null) return request.postData;
  const entries = request?.postDataEntries;
  if (Array.isArray(entries) && entries.length > 0) {
    try {
      return entries.map((e) => (e.bytes ? Buffer.from(e.bytes, 'base64').toString('utf8') : '')).join('');
    } catch { /* fall through */ }
  }
  return null;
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
 * Intelligent truncation of response bodies.
 *
 * - JSON: parse → prune deep arrays and long strings → re-serialize.
 *   Produces valid JSON that the LLM can parse, not a mid-object slice.
 * - HTML: strip <script>, <style>, <svg>, <img> noise before size check.
 *   Preserves text nodes and ARIA attributes that carry AI value.
 * - Other: raw slice with [TRUNCATED] marker.
 *
 * @param {string} raw
 * @param {string} mime  lowercase mime type string
 * @param {{ maxBytes: number, maxJsonDepth: number, maxJsonArrayItems: number, stripHtmlNoise: boolean }} opts
 * @returns {{ body: string, truncated: boolean }}
 */
function _intelligentTruncate(raw, mime, opts) {
  const { maxBytes, maxJsonDepth, maxJsonArrayItems, stripHtmlNoise } = opts;

  if (!raw || raw.length === 0) return { body: raw, truncated: false };

  // ── JSON ──────────────────────────────────────────────────────────────────
  if (mime.includes('json')) {
    let parsed;
    try { parsed = JSON.parse(raw); } catch { /* fall through to raw slice */ }
    if (parsed !== undefined) {
      const pruned = _pruneJson(parsed, maxJsonDepth, maxJsonArrayItems, 0);
      const out = JSON.stringify(pruned);
      const truncated = out.length < raw.length || raw.length > maxBytes;
      return { body: out.length > maxBytes ? out.slice(0, maxBytes) + '…' : out, truncated };
    }
    // Unparseable JSON — raw slice (no suffix; suffix would break byte budgets)
    if (raw.length > maxBytes) {
      return { body: raw.slice(0, maxBytes), truncated: true };
    }
    return { body: raw, truncated: false };
  }

  // ── HTML ──────────────────────────────────────────────────────────────────
  if (mime.includes('html') && stripHtmlNoise) {
    // Remove noise tags and their content
    let cleaned = raw
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
      .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, '[svg]')
      .replace(/<img\b[^>]*/gi, '<img')
      .replace(/\s{3,}/g, '  ');

    if (cleaned.length > maxBytes) {
      return { body: cleaned.slice(0, maxBytes) + ' [HTML_TRUNCATED]', truncated: true };
    }
    return { body: cleaned, truncated: cleaned.length < raw.length };
  }

  // ── Default raw slice ─────────────────────────────────────────────────────
  if (raw.length > maxBytes) {
    return { body: raw.slice(0, maxBytes) + ' [TRUNCATED]', truncated: true };
  }
  return { body: raw, truncated: false };
}

/**
 * Recursively prune a JSON value to stay within depth and array-item limits.
 *
 * @param {*} val
 * @param {number} maxDepth
 * @param {number} maxItems
 * @param {number} depth
 * @returns {*}
 */
function _pruneJson(val, maxDepth, maxItems, depth) {
  if (val === null || typeof val !== 'object') return val;
  if (depth >= maxDepth) {
    if (Array.isArray(val)) return val.length > 0 ? ['…'] : [];
    return '…';
  }
  if (Array.isArray(val)) {
    const items = val.slice(0, maxItems).map((v) => _pruneJson(v, maxDepth, maxItems, depth + 1));
    if (val.length > maxItems) items.push(`… (${val.length - maxItems} more)`);
    return items;
  }
  const out = {};
  for (const [k, v] of Object.entries(val)) {
    out[k] = _pruneJson(v, maxDepth, maxItems, depth + 1);
  }
  return out;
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

    /**
     * Three-tier semantic TTL dedup windows (ms). Set a tier to 0 to disable.
     * - API tier: XHR/Fetch (JSON APIs, polling endpoints)
     * - static tier: Script/Stylesheet
     * - doc tier: Document navigations
     * Legacy dedupeIdenticalNetworkMs is used as fallback for API tier.
     */
    const cap = this.config?.capture ?? {};
    this._dedupeApiMs    = Number(cap.dedupeApiMs    ?? cap.dedupeIdenticalNetworkMs ?? 0) || 0;
    this._dedupeStaticMs = Number(cap.dedupeStaticMs ?? 600000) || 0;
    this._dedupeDocMs    = Number(cap.dedupeDocMs    ?? 60000)  || 0;

    /**
     * Dedup cache: Map from stable digest → { until: number }
     * Replaced the old array — Map gives O(1) lookup.
     * @type {Map<string, { until: number }>}
     */
    this._identicalNetworkDedupe = new Map();
    this._identicalNetworkDedupeSkipped = 0;

    // Keep legacy accessor for health-server compatibility
    this._dedupeIdenticalMs = this._dedupeApiMs;

    /**
     * Per browser_session_id: promise chain so Network.getResponseBody runs serially
     * on the shared browser CDP socket (reduces timeouts under many parallel tabs).
     * @type {Map<number, Promise<unknown>>}
     */
    this._bodyFetchChains = new Map();

    /**
     * Session IDs that have been detached while body-fetch tasks were still
     * queued in _bodyFetchChains.  Tasks check this set before calling CDP so
     * they can bail silently instead of producing "No resource with given
     * identifier found" WARN noise.
     * @type {Set<string>}
     */
    this._detachedSessions = new Set();

    /**
     * Per CDP session id: requests that finished loading and are being persisted (post data / body fetch / insert),
     * so flush() can wait for exactly these.
     * @type {Map<string, Set<Promise<void>>>}
     */
    this._persisting = new Map();
  }

  /**
   * Fetch response body via CDP, one in-flight getResponseBody per browser session at a time.
   *
   * @param {object} pending
   * @param {Function} cdpSend
   * @returns {Promise<object>}
   */
  async _cdpGetResponseBody(pending, cdpSend) {
    const bid = Number(pending.browserSessionId);
    const prev = this._bodyFetchChains.get(bid) ?? Promise.resolve();
    const timeoutMs = Number(this.config?.capture?.getResponseBodyTimeoutMs ?? 8_000) || 8_000;
    const task = () => {
      // If the target session was destroyed between when this task was queued
      // and when it runs, skip the CDP call entirely — the browser will have
      // already discarded the resource and would return "No resource with given
      // identifier found".
      if (this._detachedSessions.has(pending.sessionId)) {
        return Promise.reject(Object.assign(new Error('session detached'), { _skipLog: true }));
      }
      return cdpSend('Network.getResponseBody', { requestId: pending.cdpRequestId }, timeoutMs);
    };
    const done = prev.then(task, task);
    this._bodyFetchChains.set(bid, done.catch(() => {}));
    return done;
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
   *   cdpSend: (method: string, params: object, timeoutMs?: number) => Promise<object>,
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

    // Mark as detached so any body-fetch tasks still queued in _bodyFetchChains
    // for this session's requests know to bail out silently.
    this._detachedSessions.add(sessionId);
    this._persisting.delete(sessionId);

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

  /**
   * Wait until the requests of a CDP session that are in flight now are persisted (or `timeoutMs` passes), so a
   * reader of recall.db sees everything up to this moment.
   * @param {string} sessionId
   * @param {number} [timeoutMs]
   */
  async flush(sessionId, timeoutMs = 3000) {
    const end = Date.now() + timeoutMs;
    const inFlight = () => [...this._pending.keys()].some((k) => k.startsWith(`${sessionId}:`));
    while (inFlight() && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
    // every finished request of this session that is still being persisted (its post data / body fetch can wait
    // behind other pages' body fetches in the per-browser queue)
    const work = [...(this._persisting.get(sessionId) ?? [])];
    if (work.length) await Promise.race([Promise.all(work), new Promise((r) => setTimeout(r, Math.max(0, end - Date.now())))]);
    await new Promise((r) => setImmediate(r));
  }

  stop() {
    this._sessions.clear();
    this._pending.clear();
    this._detachedSessions.clear();
    this._persisting.clear();
    // Drop references to in-flight body-fetch chains so their pending CDP
    // timeout timers don't hold the event loop open during shutdown.
    this._bodyFetchChains.clear();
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
  /** @returns {number} rows skipped as identical duplicates */
  get identicalNetworkDedupeSkipped() { return this._identicalNetworkDedupeSkipped; }

  // ── Internal event routing ─────────────────────────────────────────────────

  /**
   * Three-tier semantic TTL dedup.
   *
   * Returns true when this capture is redundant and should be dropped.
   *
   * Tier assignment:
   *   XHR / Fetch → dedupeApiMs (default 30 s)
   *   Script / Stylesheet → dedupeStaticMs (default 10 min)
   *   Document → dedupeDocMs (default 60 s)
   *   Other included types → dedupeApiMs
   *
   * The stable digest intentionally excludes volatile headers (Date, Set-Cookie,
   * X-Request-Id, etc.) so that repeated polling to the same endpoint with the
   * same response body matches even when those headers rotate.
   *
   * @param {object} pending
   * @param {string|null} bodyString  response body after truncation rules applied
   * @returns {boolean}
   */
  _shouldSkipIdenticalNetworkCapture(pending, bodyString) {
    const rt = (pending.resourceType ?? '').toUpperCase();

    let windowMs;
    if (rt === 'SCRIPT' || rt === 'STYLESHEET') {
      windowMs = this._dedupeStaticMs;
    } else if (rt === 'DOCUMENT') {
      windowMs = this._dedupeDocMs;
    } else {
      windowMs = this._dedupeApiMs;
    }

    if (!windowMs || windowMs <= 0) return false;

    const now = Date.now();

    // Prune expired entries periodically (every ~50 checks)
    if (this._identicalNetworkDedupe.size > 0 && Math.random() < 0.02) {
      for (const [key, entry] of this._identicalNetworkDedupe) {
        if (entry.until <= now) this._identicalNetworkDedupe.delete(key);
      }
    }

    // Stable digest: exclude volatile headers; include content hash of body
    const h = createHash('sha256');
    h.update(String(pending.targetSessionDbId ?? ''));
    h.update('\n');
    h.update(pending.url ?? '');
    h.update('\n');
    h.update(String(pending.method ?? '').toUpperCase());
    h.update('\n');
    h.update(String(pending.status ?? ''));
    h.update('\n');
    h.update(pending.postData ?? '');
    h.update('\n');
    h.update(pending.resourceType ?? '');
    h.update('\n');
    h.update(bodyString ?? '');

    const digest = h.digest('hex');

    const existing = this._identicalNetworkDedupe.get(digest);
    if (existing && existing.until > now) return true;

    this._identicalNetworkDedupe.set(digest, { until: now + windowMs });
    return false;
  }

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

    // A redirect reuses the requestId: the previous hop (e.g. a form POST answered with 302) gets
    // no loadingFinished. Persist it now, before its pending entry is replaced by the next hop.
    if (params.redirectResponse) {
      const prevKey = `${sessionId}:${cdpRequestId}`;
      const prev = this._pending.get(prevKey);
      if (prev) {
        this._pending.delete(prevKey);
        this._persistRedirectHop(prev, params.redirectResponse, timestamp);
      }
    }

    if (!shouldCapture(resourceType, url, this.config?.capture)) {
      this._filteredCount++;
      metrics.increment(M.NETWORK_REQUEST_FILTERED);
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
      postData: requestBody(request),
      hasPostData: !!request?.hasPostData,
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
    metrics.increment(M.NETWORK_REQUEST_TOTAL);
    const rtUpper = (resourceType ?? '').toUpperCase();
    if (rtUpper === 'XHR') metrics.increment(M.NETWORK_REQUEST_XHR);
    else if (rtUpper === 'FETCH') metrics.increment(M.NETWORK_REQUEST_FETCH);
    else if (rtUpper === 'DOCUMENT') metrics.increment(M.NETWORK_REQUEST_DOCUMENT);
    else if (rtUpper === 'WEBSOCKET') metrics.increment(M.NETWORK_REQUEST_WEBSOCKET);
    _log.debug('request-captured', { url, method: request?.method, resourceType });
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
    const work = this._persistRequest(pending, cdpSend, finishedTimestamp, encodedDataLength).catch((err) => {
      metrics.increment(M.NETWORK_ERROR);
      console.error(`[net-inspector] unexpected error persisting request ${cdpRequestId}:`, err.message);
    });
    if (!this._persisting.has(sessionId)) this._persisting.set(sessionId, new Set());
    const set = this._persisting.get(sessionId);
    set.add(work);
    work.finally(() => set.delete(work));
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

    const startedAt = pending.timestamp && pending.timestamp > 1_000_000
      ? new Date(pending.timestamp * 1000).toISOString()
      : new Date().toISOString();
    const completedAt = failedTimestamp && failedTimestamp > 1_000_000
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
      metrics.increment(M.NETWORK_ERROR);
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
    metrics.increment(M.WS_SESSION_OPENED);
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
      metrics.increment(M.WS_MSG_TRUNCATED);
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
      if (direction === 'sent') metrics.increment(M.WS_MSG_SENT);
      else metrics.increment(M.WS_MSG_RECEIVED);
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
    metrics.increment(M.WS_SESSION_CLOSED);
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
   * Persist one redirect hop (request + its 3xx response, no body).
   *
   * @param {object} pending
   * @param {object} redirectResponse  CDP Network.Response of the 3xx
   * @param {number} timestamp  CDP timestamp of the next hop's requestWillBeSent
   */
  _persistRedirectHop(pending, redirectResponse, timestamp) {
    const startedAt = pending.timestamp && pending.timestamp > 1_000_000
      ? new Date(pending.timestamp * 1000).toISOString()
      : new Date().toISOString();
    const completedAt = timestamp && timestamp > 1_000_000
      ? new Date(timestamp * 1000).toISOString()
      : new Date().toISOString();
    try {
      const networkRequestId = insertNetworkRequest(this.db, {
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
        status: redirectResponse.status ?? null,
        error_text: null,
      });
      const networkResponseId = insertNetworkResponse(this.db, {
        network_request_id: networkRequestId,
        status_code: redirectResponse.status ?? null,
        status_text: redirectResponse.statusText ?? null,
        mime_type: redirectResponse.mimeType ?? null,
        response_headers: redirectResponse.headers ? JSON.stringify(redirectResponse.headers) : null,
        response_body: null,
        response_body_json: null,
        response_body_truncated: 0,
        ttfb_ms: null,
        duration_ms: null,
        body_size_bytes: 0,
        source: 'CDP-redirect',
        capture_success: 1,
      });
      this._responseCount++;
      this.emit('request-captured', { sessionId: pending.sessionId, networkRequestId });
      this.emit('response-captured', { sessionId: pending.sessionId, networkRequestId, networkResponseId });
      if (this._correlationEngine) {
        this._correlationEngine.onNetworkRequest({ id: networkRequestId, target_session_id: pending.targetSessionDbId, started_at: startedAt, completed_at: completedAt, resource_type: pending.resourceType, frame_id: pending.frameId });
      }
    } catch (err) {
      metrics.increment(M.NETWORK_ERROR);
      console.error(`[net-inspector] DB error persisting redirect hop ${pending.cdpRequestId}:`, err.message);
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

    const startedAt = pending.timestamp && pending.timestamp > 1_000_000
      ? new Date(pending.timestamp * 1000).toISOString()
      : new Date().toISOString();
    const completedAt = finishedTimestamp && finishedTimestamp > 1_000_000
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

    // Large and multipart bodies are not inlined in requestWillBeSent: fetch them.
    if (pending.hasPostData && pending.postData == null) {
      try {
        const r = await cdpSend('Network.getRequestPostData', { requestId: pending.cdpRequestId });
        pending.postData = r?.postData ?? null;
      } catch { /* body gone; keep null */ }
    }

    // Retrieve body before inserting rows so we can skip truly identical captures
    let bodyString = null;
    let bodyJson = null;
    let truncated = false;
    let captureSuccess = true;
    let captureError = null;

    try {
      const bodyResult = await this._cdpGetResponseBody(pending, cdpSend);

      let raw = bodyResult.body ?? '';

      if (bodyResult.base64Encoded) {
        raw = Buffer.from(raw, 'base64').toString('utf8');
      }

      const mime = (pending.mimeType ?? '').toLowerCase();
      const useIntelligent = this.config?.capture?.intelligentTruncation !== false;

      if (useIntelligent) {
        const result = _intelligentTruncate(raw, mime, {
          maxBytes:         maxBodySize,
          maxJsonDepth:     this.config?.capture?.maxJsonDepth     ?? 6,
          maxJsonArrayItems: this.config?.capture?.maxJsonArrayItems ?? 50,
          stripHtmlNoise:   this.config?.capture?.stripHtmlNoise   !== false,
        });
        bodyString = result.body;
        truncated  = result.truncated;
      } else {
        if (raw.length > maxBodySize) {
          raw = raw.slice(0, maxBodySize);
          truncated = true;
        }
        bodyString = raw;
      }

      if (mime.includes('json') || mime.includes('application/')) {
        try {
          JSON.parse(bodyString);
          bodyJson = bodyString;
        } catch {
          // Not JSON
        }
      }
    } catch (err) {
      captureSuccess = false;
      captureError = err.message ?? String(err);
      // Suppress noisy but expected failures:
      //  • "session detached"      — target was destroyed while the task was queued
      //  • "No resource with given identifier found" — tab navigated away before
      //    the body was fetched (body already evicted by the browser)
      // These are logged at DEBUG to keep the noise floor low.
      // Genuine timeouts / unexpected errors stay at WARN.
      if (err._skipLog) {
        // completely silent — already logged nothing
      } else if (captureError.includes('No resource with given identifier found')) {
        _log.debug('response-body-gone', { requestId: pending.cdpRequestId, url: pending.url });
      } else {
        _log.warn('response-body-failed', { requestId: pending.cdpRequestId, error: captureError });
      }
    }

    if (this._shouldSkipIdenticalNetworkCapture(pending, bodyString)) {
      this._requestCount--;
      metrics.increment(M.NETWORK_REQUEST_TOTAL, -1);
      this._identicalNetworkDedupeSkipped++;
      metrics.increment(M.NETWORK_CAPTURE_DEDUPED_IDENTICAL);
      _log.debug('network-capture-deduped', { url: pending.url, requestId: pending.cdpRequestId });
      return;
    }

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

    if (captureSuccess) {
      this._bodySuccessCount++;
      metrics.increment(M.NETWORK_BODY_SUCCESS);
      if (truncated) metrics.increment(M.NETWORK_BODY_TRUNCATED);
      if (encodedDataLength) metrics.timing(M.NETWORK_BODY_SIZE, encodedDataLength);
    } else {
      this._bodyFailureCount++;
      metrics.increment(M.NETWORK_BODY_FAILURE);
    }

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
      metrics.increment(M.NETWORK_RESPONSE_TOTAL);
      if (durationMs != null) metrics.timing(M.NETWORK_DURATION, durationMs);
      _log.debug('response-body-success', { requestId: pending.cdpRequestId, size: encodedDataLength ?? (bodyString ? bodyString.length : 0) });
      this.emit('request-captured', { sessionId: pending.sessionId, networkRequestId });
      this.emit('response-captured', { sessionId: pending.sessionId, networkRequestId, networkResponseId });
      if (this._correlationEngine) {
        const req = { id: networkRequestId, target_session_id: pending.targetSessionDbId, started_at: startedAt, completed_at: completedAt, resource_type: pending.resourceType, frame_id: pending.frameId };
        this._correlationEngine.onNetworkRequest(req);
      }
    } catch (err) {
      console.error(`[net-inspector] DB error inserting network_response for request ${networkRequestId}:`, err.message);
    }
  }
}
