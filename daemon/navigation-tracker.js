import { EventEmitter } from 'node:events';
import {
  insertPageVisit,
  updatePageVisitEnd,
  updatePageVisitTitle,
} from '../storage/writers/page-visits.js';
import { log } from './logger.js';
import { metrics, M } from './metrics.js';

const _log = log.child('navigation-tracker');

/**
 * Extract the hostname from a URL string.
 * Returns null for unparseable URLs (chrome://, about:, etc.).
 *
 * @param {string} url
 * @returns {string|null}
 */
function extractDomain(url) {
  if (!url) return null;
  try {
    return new URL(url).hostname || null;
  } catch {
    return null;
  }
}

/**
 * Map a CDP frameNavigated `type` string to our navigation_type enum value.
 *
 * @param {string|undefined} cdpType  e.g. 'Navigation', 'Reload', 'BackForwardCacheRestore'
 * @returns {'full'|'reload'|'back_forward'}
 */
function mapNavigationType(cdpType) {
  switch (cdpType) {
    case 'Reload': return 'reload';
    case 'BackForward':
    case 'BackForwardCacheRestore': return 'back_forward';
    default: return 'full';
  }
}

/**
 * NavigationTracker
 *
 * Listens for CDP Page.* and Network.requestWillBeSent (Document type) events
 * forwarded by TargetSessionManager, creates/ends page_visit rows in the DB,
 * and exposes getActivePageVisitId() so NetworkInspector can link network
 * requests to the correct page visit.
 *
 * Emits:
 *   'page-visit-started'  — { sessionId, pageVisitId, url }
 *   'page-visit-ended'    — { sessionId, pageVisitId, endedAt }
 */
export class NavigationTracker extends EventEmitter {
  /**
   * @param {object} config
   * @param {import('better-sqlite3').Database} db
   */
  constructor(config, db) {
    super();
    this.config = config;
    this.db = db;

    /**
     * sessionId → session state object
     * @type {Map<string, {
     *   browserSessionId: number,
     *   targetSessionDbId: number|null,
     *   cdpSend: Function,
     *   currentPageVisitId: number|null,
     *   currentFrameId: string|null,
     *   currentLoaderId: string|null,
     *   currentUrl: string|null,
     * }>}
     */
    this._sessions = new Map();

    this._pageVisitCount = 0;
  }

  // ── Public API ─────────────────────────────────────────────────────────────

  /**
   * Start tracking navigation for a target session.
   *
   * @param {{
   *   sessionId: string,
   *   browserSessionId: number,
   *   targetSessionDbId: number|bigint|null,
   *   cdpSend: Function
   * }} opts
   */
  attachToSession({ sessionId, browserSessionId, targetSessionDbId, cdpSend }) {
    if (this._sessions.has(sessionId)) return;

    this._sessions.set(sessionId, {
      browserSessionId: Number(browserSessionId),
      targetSessionDbId: targetSessionDbId != null ? Number(targetSessionDbId) : null,
      cdpSend,
      currentPageVisitId: null,
      currentFrameId: null,
      currentLoaderId: null,
      currentUrl: null,
      // loader_id → referrer_url (captured from Network.requestWillBeSent Document type)
      pendingReferrers: new Map(),
    });
  }

  /**
   * End tracking for a session — close any open page visit.
   * @param {string} sessionId
   */
  detachFromSession(sessionId) {
    const state = this._sessions.get(sessionId);
    if (!state) return;

    if (state.currentPageVisitId != null) {
      const endedAt = new Date().toISOString();
      try {
        updatePageVisitEnd(this.db, state.currentPageVisitId, endedAt);
        metrics.increment(M.PAGE_VISIT_ENDED);
        this.emit('page-visit-ended', {
          sessionId,
          pageVisitId: state.currentPageVisitId,
          endedAt,
        });
      } catch (err) {
        console.error('[nav-tracker] error ending page visit on detach:', err.message);
      }
    }

    this._sessions.delete(sessionId);
  }

  /**
   * Handle a CDP event forwarded from TargetSessionManager.
   *
   * @param {string} sessionId
   * @param {string} method
   * @param {object} params
   */
  handleSessionEvent(sessionId, method, params) {
    const state = this._sessions.get(sessionId);
    if (!state) return;

    switch (method) {
      case 'Page.frameNavigated':
        this._onFrameNavigated(sessionId, state, params);
        break;
      case 'Page.navigatedWithinDocument':
        this._onNavigatedWithinDocument(sessionId, state, params);
        break;
      case 'Page.loadEventFired':
        this._onLoadEventFired(sessionId, state, params);
        break;
      case 'Network.requestWillBeSent':
        this._onDocumentRequest(sessionId, state, params);
        break;
      default:
        break;
    }
  }

  /**
   * Look up the active page_visit_id for a given session and frame.
   * Called by NetworkInspector when persisting a network request.
   *
   * @param {string} sessionId
   * @param {string|null} _frameId   (currently unused — we key on session)
   * @param {string|null} _loaderId  (currently unused — we key on session)
   * @returns {number|null}
   */
  getActivePageVisitId(sessionId, _frameId, _loaderId) {
    const state = this._sessions.get(sessionId);
    if (!state) return null;
    return state.currentPageVisitId ?? null;
  }

  stop() {
    // End all open sessions
    for (const sessionId of [...this._sessions.keys()]) {
      this.detachFromSession(sessionId);
    }
  }

  get pageVisitCount() {
    return this._pageVisitCount;
  }

  // ── CDP event handlers ─────────────────────────────────────────────────────

  /**
   * Page.frameNavigated — fired when a frame completes a navigation.
   *
   * For the main frame (no parentId) we end the previous page visit and
   * start a new one.  Sub-frames are tracked but do not create their own
   * page_visit rows in v1.
   */
  _onFrameNavigated(sessionId, state, params) {
    const { frame, type } = params;
    if (!frame) return;

    const { id: frameId, parentId, url, loaderId } = frame;

    // Sub-frame — ignore in v1 (no separate page_visit row)
    if (parentId) return;

    const now = new Date().toISOString();

    // End the previous page visit
    if (state.currentPageVisitId != null) {
      try {
        updatePageVisitEnd(this.db, state.currentPageVisitId, now);
        metrics.increment(M.PAGE_VISIT_ENDED);
        this.emit('page-visit-ended', {
          sessionId,
          pageVisitId: state.currentPageVisitId,
          endedAt: now,
        });
      } catch (err) {
        console.error('[nav-tracker] error ending previous page visit:', err.message);
      }
    }

    // Skip special URLs that don't represent real navigations
    const cleanUrl = url ?? '';
    if (
      cleanUrl === '' ||
      cleanUrl === 'about:blank' ||
      cleanUrl.startsWith('chrome://') ||
      cleanUrl.startsWith('chrome-extension://')
    ) {
      state.currentPageVisitId = null;
      state.currentFrameId = frameId ?? null;
      state.currentLoaderId = loaderId ?? null;
      state.currentUrl = cleanUrl;
      return;
    }

    // Grab any referrer captured earlier for this loader
    const referrerUrl = state.pendingReferrers.get(loaderId) ?? null;

    // Create new page visit
    try {
      const pageVisitId = Number(insertPageVisit(this.db, {
        browser_session_id: state.browserSessionId,
        target_session_id: state.targetSessionDbId,
        tab_target_id: null,
        frame_id: frameId ?? null,
        loader_id: loaderId ?? null,
        url: cleanUrl,
        domain: extractDomain(cleanUrl),
        title: null,
        navigation_type: mapNavigationType(type),
        referrer_url: referrerUrl,
        started_at: now,
        ended_at: null,
      }));

      state.currentPageVisitId = pageVisitId;
      state.currentFrameId = frameId ?? null;
      state.currentLoaderId = loaderId ?? null;
      state.currentUrl = cleanUrl;
      this._pageVisitCount++;

      // Navigation type metrics
      const navType = mapNavigationType(type);
      if (navType === 'full') metrics.increment(M.NAV_FULL);
      else if (navType === 'reload') metrics.increment(M.NAV_RELOAD);
      else if (navType === 'back_forward') metrics.increment(M.NAV_BACK_FORWARD);
      metrics.increment(M.PAGE_VISIT_STARTED);
      _log.info('page-visit-started', { sessionId, pageVisitId, url: cleanUrl, navigationType: navType });

      this.emit('page-visit-started', { sessionId, pageVisitId, url: cleanUrl });
    } catch (err) {
      console.error('[nav-tracker] error inserting page visit:', err.message);
    }
  }

  /**
   * Page.navigatedWithinDocument — SPA navigation (hash / History API).
   *
   * Ends the current page visit and starts a new one with navigation_type='spa'.
   */
  _onNavigatedWithinDocument(sessionId, state, params) {
    const { frameId, url } = params;
    if (!frameId || !url) return;

    const now = new Date().toISOString();

    // Only handle main-frame SPA navigations — we don't store parentId on state
    // so we accept any frameId that matches current or is the first nav on this session.

    // End previous visit
    if (state.currentPageVisitId != null) {
      try {
        updatePageVisitEnd(this.db, state.currentPageVisitId, now);
        metrics.increment(M.PAGE_VISIT_ENDED);
        this.emit('page-visit-ended', {
          sessionId,
          pageVisitId: state.currentPageVisitId,
          endedAt: now,
        });
      } catch (err) {
        console.error('[nav-tracker] error ending page visit on SPA nav:', err.message);
      }
    }

    // Create new page visit
    try {
      const pageVisitId = Number(insertPageVisit(this.db, {
        browser_session_id: state.browserSessionId,
        target_session_id: state.targetSessionDbId,
        tab_target_id: null,
        frame_id: frameId,
        loader_id: state.currentLoaderId,
        url,
        domain: extractDomain(url),
        title: null,
        navigation_type: 'spa',
        referrer_url: state.currentUrl ?? null,
        started_at: now,
        ended_at: null,
      }));

      state.currentPageVisitId = pageVisitId;
      state.currentFrameId = frameId;
      state.currentUrl = url;
      this._pageVisitCount++;

      metrics.increment(M.NAV_SPA);
      metrics.increment(M.PAGE_VISIT_STARTED);
      _log.info('page-visit-started', { sessionId, pageVisitId, url, navigationType: 'spa' });

      this.emit('page-visit-started', { sessionId, pageVisitId, url });
    } catch (err) {
      console.error('[nav-tracker] error inserting SPA page visit:', err.message);
    }
  }

  /**
   * Page.loadEventFired — fired when window.load completes.
   *
   * Use Runtime.evaluate to fetch document.title and update the page visit row.
   */
  _onLoadEventFired(sessionId, state, _params) {
    if (state.currentPageVisitId == null) return;

    // Bisection: RECALL_DISABLE_RUNTIME_EVALUATE=1 keeps everything else in
    // NavigationTracker running (page_visit rows etc.) but skips the one
    // Runtime.evaluate call we make per load. Runtime.evaluate runs JS inside
    // the page's VM, so it's a plausible culprit for VM-pause interactions.
    if (process.env.RECALL_DISABLE_RUNTIME_EVALUATE === '1') return;

    const pageVisitId = state.currentPageVisitId;

    state.cdpSend('Runtime.evaluate', {
      expression: 'document.title',
      returnByValue: true,
    }).then((result) => {
      const title = result?.result?.value ?? null;
      if (title && typeof title === 'string') {
        try {
          updatePageVisitTitle(this.db, pageVisitId, title);
        } catch (err) {
          console.error('[nav-tracker] error updating title:', err.message);
        }
      }
    }).catch((err) => {
      // Non-fatal — title is optional
      console.warn('[nav-tracker] Runtime.evaluate for title failed:', err.message);
    });
  }

  /**
   * Network.requestWillBeSent — capture referrer from Document requests
   * so we can populate referrer_url on the next page visit.
   */
  _onDocumentRequest(sessionId, state, params) {
    const { type: resourceType, loaderId, request } = params;
    if (resourceType !== 'Document') return;
    if (!loaderId) return;

    const referer = request?.headers?.Referer || request?.headers?.referer || null;
    if (referer) {
      state.pendingReferrers.set(loaderId, referer);
    }
  }
}
