/**
 * daemon/metrics.js
 *
 * Centralized metrics registry. Supports:
 *  - Counters  (increment-only)
 *  - Gauges    (set to any value)
 *  - Histograms (timing data: count, sum, min, max, p50, p95, p99)
 */

// ── Histogram helpers ─────────────────────────────────────────────────────────

/**
 * Insert a value into a sorted array in O(log n) using binary search.
 * @param {number[]} arr sorted ascending
 * @param {number} val
 */
function sortedInsert(arr, val) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] < val) lo = mid + 1;
    else hi = mid;
  }
  arr.splice(lo, 0, val);
}

/**
 * Compute a percentile from a sorted array.
 * @param {number[]} sorted  sorted ascending
 * @param {number} p  0‒1
 * @returns {number}
 */
function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.ceil(sorted.length * p) - 1;
  return sorted[Math.max(0, Math.min(idx, sorted.length - 1))];
}

// ── MetricsRegistry ──────────────────────────────────────────────────────────

export class MetricsRegistry {
  constructor() {
    /** @type {Map<string, number>} */
    this._counters = new Map();

    /** @type {Map<string, number>} */
    this._gauges = new Map();

    /**
     * Histogram state: { count, sum, min, max, sorted[] }
     * sorted is kept in ascending order for fast percentile computation.
     * @type {Map<string, { count: number, sum: number, min: number, max: number, sorted: number[] }>}
     */
    this._histograms = new Map();
  }

  // ── Write API ─────────────────────────────────────────────────────────────

  /**
   * Increment a counter.
   * @param {string} name
   * @param {number} [value=1]
   */
  increment(name, value = 1) {
    this._counters.set(name, (this._counters.get(name) ?? 0) + value);
  }

  /**
   * Set a gauge to an exact value.
   * @param {string} name
   * @param {number} value
   */
  gauge(name, value) {
    this._gauges.set(name, value);
  }

  /**
   * Record a timing observation in a histogram.
   * @param {string} name
   * @param {number} durationMs
   */
  timing(name, durationMs) {
    if (!this._histograms.has(name)) {
      this._histograms.set(name, { count: 0, sum: 0, min: Infinity, max: -Infinity, sorted: [] });
    }
    const h = this._histograms.get(name);
    h.count++;
    h.sum += durationMs;
    if (durationMs < h.min) h.min = durationMs;
    if (durationMs > h.max) h.max = durationMs;
    sortedInsert(h.sorted, durationMs);
  }

  // ── Read API ──────────────────────────────────────────────────────────────

  /**
   * @param {string} name
   * @returns {number}
   */
  getCounter(name) {
    return this._counters.get(name) ?? 0;
  }

  /**
   * @param {string} name
   * @returns {number}
   */
  getGauge(name) {
    return this._gauges.get(name) ?? 0;
  }

  /**
   * @param {string} name
   * @returns {{ count: number, sum: number, min: number, max: number, avg: number, p50: number, p95: number, p99: number }}
   */
  getHistogram(name) {
    const h = this._histograms.get(name);
    if (!h || h.count === 0) {
      return { count: 0, sum: 0, min: 0, max: 0, avg: 0, p50: 0, p95: 0, p99: 0 };
    }
    return {
      count: h.count,
      sum: h.sum,
      min: h.min === Infinity ? 0 : h.min,
      max: h.max === -Infinity ? 0 : h.max,
      avg: h.sum / h.count,
      p50: percentile(h.sorted, 0.5),
      p95: percentile(h.sorted, 0.95),
      p99: percentile(h.sorted, 0.99),
    };
  }

  /**
   * Return a flat snapshot of ALL metrics.
   * @returns {object}
   */
  getAll() {
    const out = {};

    for (const [name, value] of this._counters) {
      out[name] = value;
    }

    for (const [name, value] of this._gauges) {
      out[`${name}#gauge`] = value;
    }

    for (const [name] of this._histograms) {
      const h = this.getHistogram(name);
      out[`${name}#count`] = h.count;
      out[`${name}#sum`] = h.sum;
      out[`${name}#avg`] = h.avg;
      out[`${name}#p50`] = h.p50;
      out[`${name}#p95`] = h.p95;
      out[`${name}#p99`] = h.p99;
    }

    return out;
  }

  /**
   * Reset all metrics.  Useful in tests.
   */
  reset() {
    this._counters.clear();
    this._gauges.clear();
    this._histograms.clear();
  }
}

// ── Singleton ─────────────────────────────────────────────────────────────────

export const metrics = new MetricsRegistry();

// ── Metric name constants ─────────────────────────────────────────────────────
// These are exported so every module references the same strings.

export const M = {
  // Browser
  BROWSER_CONNECT_ATTEMPTS:  'browser.connect.attempts',
  BROWSER_CONNECT_SUCCESS:   'browser.connect.success',
  BROWSER_CONNECT_FAILURES:  'browser.connect.failures',
  BROWSER_DISCONNECT:        'browser.disconnect.count',
  BROWSER_RECONNECT:         'browser.reconnect.attempts',

  // Target
  TARGET_ATTACH_ATTEMPTS:    'target.attach.attempts',
  TARGET_ATTACH_SUCCESS:     'target.attach.success',
  TARGET_ATTACH_FAILURES:    'target.attach.failures',
  TARGET_DETACH:             'target.detach.count',
  TARGET_TYPE_PAGE:          'target.type.page',
  TARGET_TYPE_IFRAME:        'target.type.iframe',
  TARGET_TYPE_WORKER:        'target.type.worker',
  TARGET_TYPE_OTHER:         'target.type.other',

  // Network
  NETWORK_REQUEST_TOTAL:     'network.request.total',
  NETWORK_REQUEST_XHR:       'network.request.xhr',
  NETWORK_REQUEST_FETCH:     'network.request.fetch',
  NETWORK_REQUEST_DOCUMENT:  'network.request.document',
  NETWORK_REQUEST_WEBSOCKET: 'network.request.websocket',
  NETWORK_REQUEST_FILTERED:  'network.request.filtered',
  /** Identical request+response skipped (see capture.dedupeIdenticalNetworkMs) */
  NETWORK_CAPTURE_DEDUPED_IDENTICAL: 'network.capture.deduped_identical',
  NETWORK_RESPONSE_TOTAL:    'network.response.total',
  NETWORK_BODY_SUCCESS:      'network.response.body.success',
  NETWORK_BODY_FAILURE:      'network.response.body.failure',
  NETWORK_BODY_TRUNCATED:    'network.response.body.truncated',
  NETWORK_BODY_SIZE:         'network.response.body.size_bytes',
  NETWORK_DURATION:          'network.request.duration_ms',
  NETWORK_ERROR:             'network.error.total',

  // Navigation
  NAV_FULL:                  'navigation.full',
  NAV_SPA:                   'navigation.spa',
  NAV_RELOAD:                'navigation.reload',
  NAV_BACK_FORWARD:          'navigation.back_forward',
  PAGE_VISIT_STARTED:        'page_visit.started',
  PAGE_VISIT_ENDED:          'page_visit.ended',

  // AX
  AX_SNAPSHOT_TAKEN:         'ax.snapshot.taken',
  AX_SNAPSHOT_DEDUPED:       'ax.snapshot.deduplicated',
  AX_SNAPSHOT_DEBOUNCED:     'ax.snapshot.debounced',
  AX_SNAPSHOT_FAILED:        'ax.snapshot.failed',
  AX_SNAPSHOT_DURATION:      'ax.snapshot.duration_ms',
  AX_NODE_COUNT:             'ax.node.count',

  // Interaction
  INTERACTION_CLICK:         'interaction.click',
  INTERACTION_FILL:          'interaction.fill',
  INTERACTION_KEYPRESS:      'interaction.keypress',
  INTERACTION_PARSE_FAILED:  'interaction.parse.failed',

  // Correlation
  CORR_PASS:                 'correlation.pass.count',
  CORR_INTERACTION_REQUEST:  'correlation.created.interaction_request',
  CORR_REQUEST_STATE:        'correlation.created.request_state_change',
  CORR_INTERACTION_STATE:    'correlation.created.interaction_state_change',
  CORR_SKIPPED_DUPLICATE:    'correlation.skipped.duplicate',

  // Cookie
  COOKIE_SNAPSHOT:           'cookie.snapshot.taken',
  COOKIE_SNAPSHOT_FAILED:    'cookie.snapshot.failed',
  COOKIE_COUNT_TOTAL:        'cookie.count.total',

  // WebSocket
  WS_SESSION_OPENED:         'ws.session.opened',
  WS_SESSION_CLOSED:         'ws.session.closed',
  WS_MSG_SENT:               'ws.message.sent',
  WS_MSG_RECEIVED:           'ws.message.received',
  WS_MSG_TRUNCATED:          'ws.message.truncated',

  // DB
  DB_WRITE_TOTAL:            'db.write.total',
  DB_WRITE_ERROR:            'db.write.error',
  DB_WRITE_DURATION:         'db.write.duration_ms',
  DB_WRITE_QUEUE_DEPTH:      'db.write.queue_depth',

  // Errors
  ERROR_UNHANDLED_EXCEPTION: 'error.unhandled_exception',
  ERROR_UNHANDLED_REJECTION: 'error.unhandled_rejection',
  ERROR_CDP_TIMEOUT:         'error.cdp.timeout',
  ERROR_CDP_SEND_FAILED:     'error.cdp.send_failed',
};
