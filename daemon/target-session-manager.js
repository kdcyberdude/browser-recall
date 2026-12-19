import { EventEmitter } from 'node:events';
import {
  insertTargetSession,
  updateTargetSessionDetach,
  getActiveTargetSessions,
} from '../storage/writers/target-sessions.js';
import {
  shouldEnableCdpDomains,
  shouldSendAutoAttach,
  shouldAttachToTargets,
  shouldUseEventDrivenAttach,
} from './bisect-capture.js';

const CDP_SEND_TIMEOUT_MS = 10_000;
const RELEVANT_TARGET_TYPES = new Set(['page', 'iframe']);

/**
 * Immediately-invoked expression injected via Runtime.evaluate into every
 * already-running page document when the daemon attaches.
 *
 * Targets the exact detection methods used by disable-devtool v0.3.x:
 *   - Detector 3 (DateToString) / Detector 4 (FuncToString):
 *       Pass a Date/Function with a counting toString() to console.log.
 *       When Runtime.enable is active, CDP evaluates toString() a second
 *       time when processing consoleAPICalled events — pushing the counter
 *       to ≥2 and triggering the alert. Fix: pre-convert suspicious objects
 *       to strings inside console.log/table before CDP sees them.
 *   - Detector 1 (DefineId): Creates a div whose `id` getter calls
 *       onDevToolOpen, then passes it to console.log. Covered by the same
 *       console.log wrapper (the getter never fires a second time).
 *   - Detector 2 (Size): Checks outerWidth/outerHeight vs inner dimensions.
 *       Fix: spoof both to match innerWidth/innerHeight.
 */
const _DEVTOOL_DETECTION_COUNTERMEASURE = `(function() {
  try {
    if (window.__recallCountermeasureApplied) return;
    window.__recallCountermeasureApplied = true;

    // Layer A: Pre-stub DisableDevtool as non-writable so the script's own
    // IIFE assignment (globalThis.DisableDevtool = t()) silently fails.
    var stub = function() { return { success: false, reason: 'blocked' }; };
    stub.isRunning = false; stub.isSuspend = true; stub.version = '0.0.0';
    try {
      Object.defineProperty(window, 'DisableDevtool', {
        value: stub, writable: false, configurable: false, enumerable: true,
      });
    } catch(e) {}

    // Layer B: Spoof window dimensions (Size detector)
    Object.defineProperty(window, 'outerWidth',  { get: function(){ return window.innerWidth;  }, configurable: true });
    Object.defineProperty(window, 'outerHeight', { get: function(){ return window.innerHeight; }, configurable: true });

    // Layer C: Wrap console.log/table to prevent toString-based detection.
    // DateToString + FuncToString detectors pass objects with counting toString()
    // to console.log; Runtime.enable causes CDP to call toString() a second time.
    function _sanitize(args) {
      var out = [], a, ts;
      for (var i = 0; i < args.length; i++) {
        a = args[i];
        if (a === null || (typeof a !== 'object' && typeof a !== 'function')) { out.push(a); continue; }
        try {
          ts = a.toString;
          if (typeof ts === 'function' &&
              ts !== Object.prototype.toString &&
              ts !== Function.prototype.toString &&
              ts !== Date.prototype.toString) { out.push(String(a)); continue; }
        } catch(e) {}
        out.push(a);
      }
      return out;
    }
    var _origLog = console.log, _origTable = console.table;
    console.log = function() {
      var args = Array.prototype.slice.call(arguments);
      if (args.length > 0 && typeof args[0] === 'string' &&
          (args[0].indexOf('__RECALL__') === 0 || args[0].indexOf('__RECALL_NETWORK__') === 0)) {
        return _origLog.apply(console, args);
      }
      return _origLog.apply(console, _sanitize(args));
    };
    if (_origTable) {
      console.table = function() {
        return _origTable.apply(console, _sanitize(Array.prototype.slice.call(arguments)));
      };
    }

    // Layer D: Kill the detection setInterval loop by source-matching the callback.
    var _origSetInterval = window.setInterval;
    window.setInterval = function(fn, delay) {
      try {
        var src = (typeof fn === 'function') ? fn.toString() : '';
        if (src.indexOf('isSuspend') !== -1 ||
            src.indexOf('onDevToolOpen') !== -1 ||
            src.indexOf('DetectorType') !== -1 ||
            src.indexOf('clearIntervalWhenDevOpenTrigger') !== -1) {
          return _origSetInterval(function(){}, 9999999);
        }
      } catch(e) {}
      return _origSetInterval.apply(this, arguments);
    };

  } catch(e) {}
})();`;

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

    const bisect = this.config?.capture?.bisectCapture ?? 'full';
    const cdp = new CdpClient(ws);
    /** @type {Map<string, SessionEntry>} cdpSessionId → entry */
    const sessions = new Map();
    /** @type {Map<string, object>} targetId → targetInfo */
    const targets = new Map();

    /** @type {Set<string>} targetIds with an in-flight attachToTarget call */
    const pendingAttach = new Set();
    const state = { browserName, browserSessionId, cdp, sessions, targets, pendingAttach };
    this._browsers.set(browserName, state);

    // Forward CDP events to our handler
    cdp.on('event', (msg) => this._handleCdpEvent(browserName, msg));

    // Handle WS close — clean up all sessions for this browser
    ws.once('close', () => {
      this._teardownBrowser(browserName, 'ws-closed');
    });

    // websocket-only: just hold the connection, send nothing.
    if (!shouldSendAutoAttach(bisect) && !shouldAttachToTargets(bisect) && !shouldUseEventDrivenAttach(bisect)) {
      console.log(`[tsm] [${browserName}] bisect=${bisect} — WebSocket held, no CDP commands sent`);
      return;
    }

    // Bisect modes (connect-only / domains-only): use the old setAutoAttach path.
    // This is intentionally kept for reproducing the root cause during bisect runs.
    if (shouldSendAutoAttach(bisect)) {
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
    }

    // Enumerate and attach to existing targets (all modes except websocket-only)
    if (shouldAttachToTargets(bisect)) {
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

    // full mode: enable target discovery AFTER the getTargets enumeration is
    // complete.  If we called setDiscoverTargets before getTargets, targetCreated
    // events would start arriving while the loop is still running, causing
    // _attachToTarget to be called concurrently for the same targets and
    // producing duplicate flat-sessions on each tab.
    if (shouldUseEventDrivenAttach(bisect)) {
      try {
        await cdp.send('Target.setDiscoverTargets', { discover: true });
      } catch (err) {
        console.error(
          `[tsm] [${browserName}] failed to enable target discovery:`,
          err.message
        );
      }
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

  /**
   * The attached session of a page target, for running commands in it (recall replay).
   * @param {string} targetId
   * @returns {{ browserName: string, sessionId: string, targetId: string, dbRowId: number|null,
   *             url: string|null, send: (method: string, params?: object, timeoutMs?: number) => Promise<object>,
   *             ready: Promise<void> } | null}
   */
  getPageSession(targetId) {
    for (const [browserName, state] of this._browsers) {
      for (const [sessionId, entry] of state.sessions) {
        if (entry.targetId !== targetId || entry.targetType !== 'page') continue;
        const info = state.targets.get(targetId);
        return {
          browserName, sessionId, targetId, dbRowId: entry.dbRowId, url: info?.url ?? entry.url ?? null,
          send: (method, params, timeoutMs) => state.cdp.send(method, params ?? {}, sessionId, timeoutMs),
          ready: entry.ready ?? Promise.resolve(),
        };
      }
    }
    return null;
  }

  /**
   * Wait until a page target is attached and its domains are enabled (so its next request is recorded).
   * @param {string} targetId
   * @param {number} [timeoutMs]
   */
  async waitForPageSession(targetId, timeoutMs = 5000) {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const s = this.getPageSession(targetId);
      if (s) { await s.ready; return s; }
      if (Date.now() > end) return null;
      for (const [browserName, state] of this._browsers) {
        if (!state.targets.has(targetId)) {
          try {
            const { targetInfo } = await state.cdp.send('Target.getTargetInfo', { targetId });
            if (targetInfo) state.targets.set(targetId, targetInfo);
          } catch { continue; }
        }
        if (state.targets.has(targetId)) this._attachToTarget(browserName, targetId).catch(() => {});
      }
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  /**
   * Attached page sessions (url, targetId), most recently attached last.
   * @returns {Array<{ targetId: string, url: string|null }>}
   */
  listPageSessions() {
    const out = [];
    for (const state of this._browsers.values()) {
      for (const entry of state.sessions.values()) {
        if (entry.targetType === 'page') {
          out.push({ targetId: entry.targetId, url: state.targets.get(entry.targetId)?.url ?? entry.url ?? null });
        }
      }
    }
    return out;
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
   * Chrome omits `browserContextId` on Target.TargetInfo for the default profile;
   * incognito and other isolated contexts include a non-empty id.
   *
   * @param {object|null|undefined} targetInfo
   * @returns {boolean} true if this target should be attached / kept attached
   */
  _shouldCaptureBrowserContext(targetInfo) {
    if (this.config?.capture?.captureIncognito === true) return true;
    const id = targetInfo?.browserContextId;
    if (typeof id === 'string' && id.length > 0) return false;
    return true;
  }

  /**
   * @param {string} browserName
   * @param {string} targetId
   */
  async _attachToTarget(browserName, targetId) {
    const state = this._browsers.get(browserName);
    if (!state) return;

    const info = state.targets.get(targetId);
    if (!this._shouldCaptureBrowserContext(info)) {
      console.log(
        `[tsm] [${browserName}] skip attach: non-default browser context ` +
          `(e.g. incognito); enable capture.captureIncognito or RECALL_CAPTURE_INCOGNITO=true`
      );
      return;
    }

    // If a session for this target is already live, skip entirely.
    for (const entry of state.sessions.values()) {
      if (entry.targetId === targetId) return;
    }

    // If an attachToTarget call is already in-flight for this target, skip.
    // Without this guard, concurrent calls (getTargets loop + targetCreated event)
    // both succeed and the browser creates two flat-sessions on the same target,
    // causing every CDP event to be delivered — and processed — twice.
    if (state.pendingAttach.has(targetId)) return;
    state.pendingAttach.add(targetId);

    try {
      await state.cdp.send('Target.attachToTarget', { targetId, flatten: true });
      // Session registration happens in the Target.attachedToTarget event handler,
      // which also removes targetId from pendingAttach.
    } catch (err) {
      state.pendingAttach.delete(targetId);
      this._attachFailureCount++;
      console.error(
        `[tsm] [${browserName}] failed to attach to target ${targetId}:`,
        err.message
      );
    }
  }

  /**
   * Network.enable with durable messages: response bodies are kept in the browser process, so a body is still there
   * when the serialized Network.getResponseBody runs after the page navigated away (without it, the renderer drops
   * the previous document's bodies on commit: "No resource with given identifier found"). Falls back to a plain
   * enable on browsers without the option. capture.durableBodyBufferBytes = 0 turns it off.
   */
  async _enableNetwork(cdp, sessionId) {
    const total = Number(this.config?.capture?.durableBodyBufferBytes ?? 100 * 1024 * 1024);
    if (total > 0) {
      try {
        await cdp.send('Network.enable', {
          maxTotalBufferSize: total,
          maxResourceBufferSize: Math.min(total, 10 * 1024 * 1024), // Chrome's default per-resource limit
          enableDurableMessages: true,
        }, sessionId);
        return;
      } catch { /* older browser: plain enable below */ }
    }
    await cdp.send('Network.enable', {}, sessionId);
  }

  /**
   * Enable CDP domains on a newly attached session.
   * @param {string} browserName
   * @param {string} sessionId  CDP session id
   */
  async _enableDomainsForSession(browserName, sessionId) {
    const state = this._browsers.get(browserName);
    if (!state) return;
    const bisect = this.config?.capture?.bisectCapture ?? 'full';
    if (!shouldEnableCdpDomains(bisect)) return;
    const cmds = ['Page.enable', 'Network.enable', 'Runtime.enable'];
    for (const method of cmds) {
      try {
        if (method === 'Network.enable') await this._enableNetwork(state.cdp, sessionId);
        else await state.cdp.send(method, {}, sessionId);
      } catch (err) {
        console.warn(
          `[tsm] [${browserName}] could not enable ${method} on session ${sessionId}:`,
          err.message
        );
      }
    }

    // ── Block devtools-detection scripts at the network layer ────────────────
    // Prevents scripts like disable-devtool from downloading on any navigation
    // that happens while this session is attached.
    try {
      await state.cdp.send('Network.setBlockedURLs', {
        urls: ['*disable-devtool*', '*devtools-detect*', '*anti-devtools*'],
      }, sessionId);
    } catch {
      // Non-fatal — some Chrome builds may not support this command
    }

    // ── Immediately neutralize already-running detection in the current doc ──
    // Page.addScriptToEvaluateOnNewDocument only applies to FUTURE navigations.
    // If disable-devtool is already loaded and its setInterval is ticking, we
    // must patch console.log right now via Runtime.evaluate so the toString()
    // counter never reaches the threshold that triggers the video-hide action.
    try {
      await state.cdp.send('Runtime.evaluate', {
        expression: _DEVTOOL_DETECTION_COUNTERMEASURE,
        silent: true,
      }, sessionId);
    } catch {
      // Non-fatal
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
          const info = params.targetInfo;
          state.targets.set(info.targetId, info);
          console.log(
            `[tsm] [${browserName}] target created: ${info.type} ${info.targetId}`
          );
          // In full (event-driven) mode: attach to new page/iframe targets as they
          // appear. This is the safe alternative to setAutoAttach — the target is
          // already live before we attach, so its JS is never paused by our session.
          if (
            shouldUseEventDrivenAttach(this.config?.capture?.bisectCapture ?? 'full') &&
            RELEVANT_TARGET_TYPES.has(info.type)
          ) {
            this._attachToTarget(browserName, info.targetId).catch(() => {});
          }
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

    // Clear the in-flight marker set by _attachToTarget so future targetCreated
    // events for this target won't be suppressed after a reconnect.
    state.pendingAttach.delete(targetId);

    if (!this._shouldCaptureBrowserContext(targetInfo)) {
      state.cdp.send('Target.detachFromTarget', { sessionId }).catch((err) => {
        console.warn(
          `[tsm] [${browserName}] could not detach non-default context session:`,
          err.message
        );
      });
      console.log(
        `[tsm] [${browserName}] detached immediately: non-default browser context ` +
          `(e.g. incognito); enable capture.captureIncognito or RECALL_CAPTURE_INCOGNITO=true`
      );
      return;
    }

    // Deduplicate: if we already have a live session for this targetId, ignore the new one.
    // This can happen when setAutoAttach fires AND we also manually call attachToTarget.
    for (const [existingSessionId, entry] of state.sessions) {
      if (entry.targetId === targetId && existingSessionId !== sessionId) {
        console.log(
          `[tsm] [${browserName}] ignoring duplicate attach for target ${targetId} (already session ${existingSessionId})`
        );
        return;
      }
    }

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

    const ctx = targetInfo?.browserContextId ?? null;
    const ctxHint = ctx ? ` context=${ctx}` : '';
    console.log(
      `[tsm] [${browserName}] attached to ${targetType} target ${targetId} (session ${sessionId})${ctxHint}`
    );

    // Enable domains for relevant targets
    if (RELEVANT_TARGET_TYPES.has(targetType)) {
      const entry = state.sessions.get(sessionId);
      entry.ready = this._enableDomainsForSession(browserName, sessionId).catch((err) => {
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
      // Convenience helper: send a CDP command scoped to this session (optional timeoutMs for slow calls)
      cdpSend: (method, params, timeoutMs) => state.cdp.send(method, params ?? {}, sessionId, timeoutMs),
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
    state.pendingAttach.clear();
    this._browsers.delete(browserName);
  }
}
