import { EventEmitter } from 'node:events';
import {
  insertTargetSession,
  updateTargetSessionDetach,
  getActiveTargetSessions,
} from '../storage/writers/target-sessions.js';

const CDP_SEND_TIMEOUT_MS = 10_000;
const RELEVANT_TARGET_TYPES = new Set(['page', 'iframe']);

/**
 * Lightweight CDP client bound to a single WebSocket connection.
 * Supports:
 *   - browser-level messages (no sessionId)
 *   - flat-session messages (sessionId present)
 */
class CdpClient extends EventEmitter {
  constructor(ws) {
    super();
    this._ws = ws;
    this._nextId = 1;
    /** @type {Map<number, { resolve: Function, reject: Function, timer: NodeJS.Timeout }>} */
    this._pending = new Map();
    this._onMessage = this._handleMessage.bind(this);
    ws.on('message', this._onMessage);
  }

  /**
   * Send a CDP command and return a promise for its response.
   *
   * @param {string} method
   * @param {object} [params={}]
   * @param {string|null} [sessionId=null]
   * @param {number} [timeoutMs]
   * @returns {Promise<object>}
   */
  send(method, params = {}, sessionId = null, timeoutMs = CDP_SEND_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      const id = this._nextId++;
      const msg = { id, method, params };
      if (sessionId) msg.sessionId = sessionId;

      const timer = setTimeout(() => {
        this._pending.delete(id);
        reject(new Error(`CDP timeout: ${method} (id=${id})`));
      }, timeoutMs);

      this._pending.set(id, { resolve, reject, timer });

      try {
        this._ws.send(JSON.stringify(msg));
      } catch (err) {
        clearTimeout(timer);
        this._pending.delete(id);
        reject(err);
      }
    });
  }

  _handleMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    // Response to a command we sent
    if (typeof msg.id === 'number') {
      const pending = this._pending.get(msg.id);
      if (pending) {
        clearTimeout(pending.timer);
        this._pending.delete(msg.id);
        if (msg.error) {
          const err = new Error(msg.error.message ?? 'CDP error');
          err.code = msg.error.code;
          pending.reject(err);
        } else {
          pending.resolve(msg.result ?? {});
        }
      }
      return;
    }

    // CDP event (with or without sessionId)
    if (msg.method) {
      this.emit('event', msg);
      // Emit by event name for convenience, include sessionId in payload
      this.emit(msg.method, msg.params ?? {}, msg.sessionId ?? null);
    }
  }

  destroy() {
    // Reject all pending commands
    for (const [, { reject, timer }] of this._pending) {
      clearTimeout(timer);
      reject(new Error('CDP client destroyed'));
    }
    this._pending.clear();
    try {
      this._ws.off('message', this._onMessage);
    } catch {}
  }
}

/**
 * TargetSessionManager
 *
 * Manages CDP target sessions for all connected browsers.
 * - Sends Target.setAutoAttach + Target.setDiscoverTargets on browser connect
 * - Enumerates existing targets and attaches to page/iframe targets
 * - Handles Target.attachedToTarget / Target.detachedFromTarget events
 * - Persists target_session rows in the DB
 * - Emits 'target-attached' and 'target-detached' events for downstream phases
 *
 * Emits:
 *   'target-attached'  — { browserName, browserSessionId, sessionId, targetId,
 *                          targetType, url, dbRowId }
 *   'target-detached'  — { browserName, sessionId, targetId, reason, dbRowId }
 */
export class TargetSessionManager extends EventEmitter {
  /**
   * @param {object} config
   * @param {import('better-sqlite3').Database} db
   */
  constructor(config, db) {
    super();
    this.config = config;
    this.db = db;

    /**
     * Per-browser state keyed by browserName.
     * @type {Map<string, BrowserState>}
     */
    this._browsers = new Map();

    this._attachFailureCount = 0;
  }

  // ── Public API ────────────────────────────────────────────────────────────

  /**
   * Called when BrowserWatcher emits 'browser-connected'.
   * @param {{ browserName: string, ws: import('ws').WebSocket, browserSessionId: number }} opts
   */
  async attachToBrowser({ browserName, ws, browserSessionId }) {
    // Tear down any previous state for this browser name (safety)
    this._teardownBrowser(browserName, 'reconnect');

    const cdp = new CdpClient(ws);
    /** @type {Map<string, SessionEntry>} cdpSessionId → entry */
    const sessions = new Map();
    /** @type {Map<string, object>} targetId → targetInfo */
    const targets = new Map();

    const state = { browserName, browserSessionId, cdp, sessions, targets };
    this._browsers.set(browserName, state);

    // Forward CDP events to our handler
    cdp.on('event', (msg) => this._handleCdpEvent(browserName, msg));

    // Handle WS close — clean up all sessions for this browser
    ws.once('close', () => {
      this._teardownBrowser(browserName, 'ws-closed');
    });

    // Enable auto-attach and target discovery
    try {
      await cdp.send('Target.setAutoAttach', {
        autoAttach: true,
        waitForDebuggerOnStart: false,
        flatten: true,
      });
      await cdp.send('Target.setDiscoverTargets', { discover: true });
    } catch (err) {
      console.error(
        `[tsm] [${browserName}] failed to enable auto-attach/discover:`,
        err.message
      );
      // Continue — we can still work with events as they come in
    }

    // Enumerate and attach to existing targets
    try {
      const { targetInfos } = await cdp.send('Target.getTargets', {});
      for (const info of targetInfos ?? []) {
        targets.set(info.targetId, info);
        if (RELEVANT_TARGET_TYPES.has(info.type)) {
          await this._attachToTarget(browserName, info.targetId);
        }
      }
    } catch (err) {
      console.error(`[tsm] [${browserName}] failed to enumerate targets:`, err.message);
    }
  }

  /**
   * Called when BrowserWatcher emits 'browser-disconnected'.
   * @param {string} browserName
   */
  detachFromBrowser(browserName) {
    this._teardownBrowser(browserName, 'browser-disconnected');
  }

  /** Stop all browsers. */
  stop() {
    for (const browserName of [...this._browsers.keys()]) {
      this._teardownBrowser(browserName, 'stop');
    }
  }

  /**
   * Get a browser-level CDP send function for a given browser.
   * Used by CookieHarvester to call Network.getAllCookies.
   *
   * @param {string} browserName
   * @returns {{ send: (method: string, params?: object) => Promise<object> }|null}
   */
  getBrowserCdpClient(browserName) {
    const state = this._browsers.get(browserName);
    if (!state) return null;
    return state.cdp;
  }

  /** @returns {number} */
  get attachedTargetCount() {
    let n = 0;
    for (const state of this._browsers.values()) {
      n += state.sessions.size;
    }
    return n;
  }

  /** @returns {number} */
  get attachFailureCount() {
    return this._attachFailureCount;
  }

  // ── Private ───────────────────────────────────────────────────────────────

  /**
   * @param {string} browserName
   * @param {string} targetId
   */
  async _attachToTarget(browserName, targetId) {
    const state = this._browsers.get(browserName);
    if (!state) return;
    try {
      await state.cdp.send('Target.attachToTarget', { targetId, flatten: true });
      // The actual session registration happens in the Target.attachedToTarget event handler
    } catch (err) {
      this._attachFailureCount++;
      console.error(
        `[tsm] [${browserName}] failed to attach to target ${targetId}:`,
        err.message
      );
    }
  }

  /**
   * Enable CDP domains on a newly attached session.
   * @param {string} browserName
   * @param {string} sessionId  CDP session id
   */
  async _enableDomainsForSession(browserName, sessionId) {
    const state = this._browsers.get(browserName);
    if (!state) return;
    const cmds = ['Page.enable', 'Network.enable', 'Runtime.enable'];
    for (const method of cmds) {
      try {
        await state.cdp.send(method, {}, sessionId);
      } catch (err) {
        console.warn(
          `[tsm] [${browserName}] could not enable ${method} on session ${sessionId}:`,
          err.message
        );
      }
    }
  }

  /**
   * Handle a CDP event from a browser.
   * @param {string} browserName
   * @param {{ method: string, params: object, sessionId?: string }} msg
   */
  _handleCdpEvent(browserName, msg) {
    const { method, params, sessionId } = msg;
    const state = this._browsers.get(browserName);
    if (!state) return;

    switch (method) {
      case 'Target.attachedToTarget':
        this._onAttachedToTarget(browserName, params);
        break;
      case 'Target.detachedFromTarget':
        this._onDetachedFromTarget(browserName, params);
        break;
      case 'Target.targetCreated':
        if (params?.targetInfo) {
          state.targets.set(params.targetInfo.targetId, params.targetInfo);
          console.log(
            `[tsm] [${browserName}] target created: ${params.targetInfo.type} ${params.targetInfo.targetId}`
          );
        }
        break;
      case 'Target.targetDestroyed':
        if (params?.targetId) {
          state.targets.delete(params.targetId);
          console.log(`[tsm] [${browserName}] target destroyed: ${params.targetId}`);
        }
        break;
      case 'Target.targetInfoChanged':
        if (params?.targetInfo) {
          state.targets.set(params.targetInfo.targetId, params.targetInfo);
        }
        break;
      case 'Target.receivedMessageFromTarget':
        // Legacy flat-session CDP; handled gracefully by ignoring
        break;
      default:
        // Route session-scoped events (e.g. Network.*, Page.*, Runtime.*) to subscribers.
        // sessionId is present on events from flat-session CDP.
        if (sessionId && state.sessions.has(sessionId)) {
          const entry = state.sessions.get(sessionId);
          this.emit('session-event', {
            sessionId,
            method,
            params: params ?? {},
            browserSessionId: state.browserSessionId,
            targetSessionDbId: entry.dbRowId,
          });
        }
        break;
    }
  }

  /**
   * @param {string} browserName
   * @param {{ sessionId: string, targetInfo: object, waitingForDebugger?: boolean }} params
   */
  _onAttachedToTarget(browserName, params) {
    const state = this._browsers.get(browserName);
    if (!state) return;

    const { sessionId, targetInfo } = params;
    const { targetId, type: targetType, url } = targetInfo ?? {};

    // Record in DB
    let dbRowId;
    try {
      dbRowId = insertTargetSession(this.db, {
        browser_session_id: state.browserSessionId,
        target_id: targetId,
        target_type: targetType,
        parent_target_id: targetInfo?.openerId ?? null,
        attached_at: new Date().toISOString(),
        url_at_attach: url ?? null,
      });
    } catch (err) {
      console.error(`[tsm] [${browserName}] DB insert target_session failed:`, err.message);
      dbRowId = null;
    }

    state.sessions.set(sessionId, {
      dbRowId,
      targetId,
      targetType,
      url,
    });

    // Update target info cache
    if (targetInfo) state.targets.set(targetId, targetInfo);

    console.log(
      `[tsm] [${browserName}] attached to ${targetType} target ${targetId} (session ${sessionId})`
    );

    // Enable domains for relevant targets
    if (RELEVANT_TARGET_TYPES.has(targetType)) {
      this._enableDomainsForSession(browserName, sessionId).catch((err) => {
        console.warn(`[tsm] [${browserName}] domain enable error:`, err.message);
      });
    }

    this.emit('target-attached', {
      browserName,
      browserSessionId: state.browserSessionId,
      sessionId,
      targetId,
      targetType,
      url,
      dbRowId,
      // Convenience helper: send a CDP command scoped to this session
      cdpSend: (method, params) => state.cdp.send(method, params ?? {}, sessionId),
    });
  }

  /**
   * @param {string} browserName
   * @param {{ sessionId: string, targetId?: string }} params
   */
  _onDetachedFromTarget(browserName, params) {
    const state = this._browsers.get(browserName);
    if (!state) return;

    const { sessionId, targetId } = params;
    const entry = state.sessions.get(sessionId);
    if (!entry) return;

    state.sessions.delete(sessionId);

    // Update DB
    if (entry.dbRowId != null) {
      try {
        updateTargetSessionDetach(this.db, entry.dbRowId, new Date().toISOString());
      } catch (err) {
        console.error(`[tsm] [${browserName}] DB update target_session failed:`, err.message);
      }
    }

    console.log(
      `[tsm] [${browserName}] detached from target ${entry.targetId} (session ${sessionId})`
    );

    this.emit('target-detached', {
      browserName,
      sessionId,
      targetId: targetId ?? entry.targetId,
      reason: 'detached',
      dbRowId: entry.dbRowId,
    });
  }

  /**
   * Clean up all state for a browser.
   * @param {string} browserName
   * @param {string} reason
   */
  _teardownBrowser(browserName, reason) {
    const state = this._browsers.get(browserName);
    if (!state) return;

    // Close out all open sessions in the DB
    const now = new Date().toISOString();
    for (const [sessionId, entry] of state.sessions) {
      if (entry.dbRowId != null) {
        try {
          updateTargetSessionDetach(this.db, entry.dbRowId, now);
        } catch {}
      }
      this.emit('target-detached', {
        browserName,
        sessionId,
        targetId: entry.targetId,
        reason,
        dbRowId: entry.dbRowId,
      });
    }

    state.cdp.destroy();
    this._browsers.delete(browserName);
  }
}
