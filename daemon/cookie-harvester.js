import { EventEmitter } from 'node:events';
import {
  insertCookieSnapshot,
  insertCookie,
} from '../storage/writers/cookies.js';

const DEFAULT_INTERVAL_MS = 60_000;
const AUTH_DEBOUNCE_MS = 5_000;

/**
 * CookieHarvester
 *
 * Periodically calls Network.getAllCookies on the browser-level CDP connection
 * to snapshot all cookies.  Also takes triggered snapshots when an auth-related
 * response is detected (Set-Cookie header) — debounced to at most once per 5 s
 * per browser.
 *
 * Emits:
 *   'snapshot-captured' — { browserName, snapshotId, cookieCount, trigger }
 */
export class CookieHarvester extends EventEmitter {
  /**
   * @param {{ capture: { cookieIntervalMs?: number } }} config
   * @param {import('better-sqlite3').Database} db
   */
  constructor(config, db) {
    super();
    this.config = config;
    this.db = db;

    /**
     * browserName → { browserSessionId, cdpClient, timer }
     * @type {Map<string, { browserSessionId: number, cdpClient: object, timer: NodeJS.Timeout|null }>}
     */
    this._browsers = new Map();

    /**
     * browserName → timestamp of last triggered snapshot (for debounce)
     * @type {Map<string, number>}
     */
    this._lastTriggered = new Map();

    this._snapshotCount = 0;
  }

  // ── Public API ─────────────────────────────────────────────────────────────

  /**
   * Called after a browser connects.  Takes an initial snapshot and starts
   * the periodic timer.
   *
   * @param {{ browserName: string, browserSessionId: number, cdpClient: object }} opts
   *   cdpClient must have a `.send(method, params)` method.
   */
  async attachToBrowser({ browserName, browserSessionId, cdpClient }) {
    // Tear down any previous state for this browser
    this._detachBrowser(browserName);

    // Try to enable Network at the browser level (needed for getAllCookies).
    // This may fail on some Chrome versions — that's fine, we handle it gracefully.
    try {
      await cdpClient.send('Network.enable', {});
    } catch {
      // Not fatal — Network.getAllCookies will still be attempted; if it fails
      // we log a warning in takeCookieSnapshot.
    }

    const intervalMs = this.config?.capture?.cookieIntervalMs ?? DEFAULT_INTERVAL_MS;

    const timer = setInterval(() => {
      this.takeCookieSnapshot(browserName, 'scheduled').catch((err) => {
        console.warn(`[cookie-harvester] scheduled snapshot error for ${browserName}:`, err.message);
      });
    }, intervalMs);

    // Prevent the timer from keeping the process alive
    if (timer.unref) timer.unref();

    this._browsers.set(browserName, { browserSessionId, cdpClient, timer });

    // Initial snapshot — fire and forget
    this.takeCookieSnapshot(browserName, 'initial').catch((err) => {
      console.warn(`[cookie-harvester] initial snapshot error for ${browserName}:`, err.message);
    });
  }

  /**
   * Called after a browser disconnects.  Stops the periodic timer.
   * @param {string} browserName
   */
  detachFromBrowser(browserName) {
    this._detachBrowser(browserName);
  }

  /**
   * Notify the harvester that a response with Set-Cookie was seen.
   * Debounced: at most one triggered snapshot per 5 s per browser.
   *
   * @param {string} browserName
   */
  onPotentialAuthResponse(browserName) {
    const now = Date.now();
    const last = this._lastTriggered.get(browserName) ?? 0;
    if (now - last < AUTH_DEBOUNCE_MS) return;

    this._lastTriggered.set(browserName, now);

    this.takeCookieSnapshot(browserName, 'auth_response').catch((err) => {
      console.warn(`[cookie-harvester] auth_response snapshot error for ${browserName}:`, err.message);
    });
  }

  /**
   * Take a cookie snapshot right now.
   *
   * @param {string} browserName
   * @param {'initial'|'scheduled'|'auth_response'|'manual'} [trigger='scheduled']
   * @returns {Promise<{ snapshotId: number|bigint, cookieCount: number }>}
   */
  async takeCookieSnapshot(browserName, trigger = 'scheduled') {
    const entry = this._browsers.get(browserName);
    if (!entry) return { snapshotId: null, cookieCount: 0 };

    const { browserSessionId, cdpClient } = entry;
    let cookies = [];

    try {
      // browser-level Network.getAllCookies (works when the browser-level CDP
      // connection supports it; Brave in DevTools-active-port mode often does not).
      const result = await cdpClient.send('Network.getAllCookies', {});
      cookies = result?.cookies ?? [];
    } catch {
      // Fall back to Storage.getCookies which is available even without a
      // browser-level Network domain. This returns the same set of cookies.
      try {
        const result = await cdpClient.send('Storage.getCookies', {});
        cookies = result?.cookies ?? [];
      } catch (err) {
        console.warn(`[cookie-harvester] cookie harvest failed for ${browserName}:`, err.message);
      }
    }

    const capturedAt = new Date().toISOString();

    let snapshotId;
    try {
      snapshotId = insertCookieSnapshot(this.db, {
        browser_session_id: browserSessionId,
        captured_at: capturedAt,
        trigger,
        cookie_count: cookies.length,
      });
    } catch (err) {
      console.error(`[cookie-harvester] DB error inserting snapshot for ${browserName}:`, err.message);
      return { snapshotId: null, cookieCount: cookies.length };
    }

    for (const c of cookies) {
      try {
        insertCookie(this.db, {
          snapshot_id: snapshotId,
          name: c.name ?? null,
          value: c.value ?? null,
          domain: c.domain ?? null,
          path: c.path ?? null,
          expires: c.expires != null && c.expires > 0
            ? new Date(c.expires * 1000).toISOString()
            : null,
          http_only: c.httpOnly ? 1 : 0,
          secure: c.secure ? 1 : 0,
          same_site: c.sameSite ?? null,
          session: c.session ? 1 : 0,
        });
      } catch (err) {
        console.warn(`[cookie-harvester] DB error inserting cookie for ${browserName}:`, err.message);
      }
    }

    this._snapshotCount++;
    this.emit('snapshot-captured', {
      browserName,
      snapshotId,
      cookieCount: cookies.length,
      trigger,
    });

    return { snapshotId, cookieCount: cookies.length };
  }

  /** Stop all timers and clear state. */
  stop() {
    for (const browserName of [...this._browsers.keys()]) {
      this._detachBrowser(browserName);
    }
  }

  /** Total number of snapshots taken across all browsers. */
  get snapshotCount() {
    return this._snapshotCount;
  }

  // ── Private ────────────────────────────────────────────────────────────────

  _detachBrowser(browserName) {
    const entry = this._browsers.get(browserName);
    if (!entry) return;
    if (entry.timer) clearInterval(entry.timer);
    this._browsers.delete(browserName);
  }
}
