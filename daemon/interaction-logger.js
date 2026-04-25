import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { insertInteraction } from '../storage/writers/interactions.js';
import { log } from './logger.js';
import { metrics, M } from './metrics.js';

const _log = log.child('interaction-logger');

const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * Prefix used by the injected script to mark recall events in console output.
 */
const RECALL_PREFIX = '__RECALL__';

/**
 * When true, Page.addScriptToEvaluateOnNewDocument uses runImmediately: false so the
 * injected script does not run on the current document — only on the next navigation.
 * Skipping immediate execution on empty / about: shells avoids races with sites that
 * open `about:blank` then assign the real URL (e.g. Kaggle notebooks in a new tab).
 *
 * @param {string|undefined|null} urlAtAttach  Target.url from CDP at attach time
 * @returns {boolean}
 */
function shouldDeferScriptInjection(urlAtAttach) {
  if (urlAtAttach === undefined || urlAtAttach === null) return false;
  const s = String(urlAtAttach).trim();
  if (s === '' || s === 'about:blank') return true;
  if (s.toLowerCase().startsWith('about:')) return true;
  return false;
}

/**
 * InteractionLogger
 *
 * Optionally injects strip-dynamic-debugger-prelude.js first (eval/Function
 * debugger stripping), then injected-script.js into each new document via
 * Page.addScriptToEvaluateOnNewDocument and listens for
 * Runtime.consoleAPICalled events bearing the __RECALL__ prefix.
 * Persists interaction rows (click, fill, keypress) to the DB.
 *
 * After recording a click, optionally notifies AXSnapshotter to take
 * a debounced snapshot via axSnapshotter.scheduleDebouncedSnapshot().
 *
 * Emits:
 *   'interaction' — { sessionId, interactionId, type }
 */
export class InteractionLogger extends EventEmitter {
  /**
   * @param {{ capture: { captureInteractions?: boolean } }} config
   * @param {import('better-sqlite3').Database} db
   */
  constructor(config, db) {
    super();
    this.config = config;
    this.db = db;

    /**
     * sessionId → session state
     * @type {Map<string, {
     *   browserSessionId: number,
     *   targetSessionDbId: number|null,
     *   cdpSend: Function,
     *   navigationTracker: object|null,
     *   axSnapshotter: object|null,
     *   scriptIdentifier: string|null,
     *   urlAtAttach: string|undefined|null,
     * }>}
     */
    this._sessions = new Map();

    this._interactionCount = 0;

    /** @type {import('./correlation-engine.js').CorrelationEngine|null} */
    this._correlationEngine = null;

    // Load injected script text once
    try {
      this._injectedScriptText = readFileSync(
        join(__dirname, 'injected-script.js'),
        'utf8'
      );
    } catch (err) {
      console.error('[interaction-logger] failed to load injected-script.js:', err.message);
      this._injectedScriptText = '';
    }

    try {
      this._debuggerStripPreludeText = readFileSync(
        join(__dirname, 'strip-dynamic-debugger-prelude.js'),
        'utf8'
      );
    } catch (err) {
      console.error(
        '[interaction-logger] failed to load strip-dynamic-debugger-prelude.js:',
        err.message
      );
      this._debuggerStripPreludeText = '';
    }
  }

  // ── Public API ──────────────────────────────────────────────────────────────

  /**
   * Inject a CorrelationEngine to notify after each interaction.
   * @param {import('./correlation-engine.js').CorrelationEngine} engine
   */
  setCorrelationEngine(engine) {
    this._correlationEngine = engine;
  }

  /**
   * Start tracking a target session.
   *
   * @param {{
   *   sessionId: string,
   *   browserSessionId: number,
   *   targetSessionDbId: number|null,
   *   cdpSend: Function,
   *   navigationTracker?: object,
   *   axSnapshotter?: object,
   *   urlAtAttach?: string|null,
   * }} opts
   */
  attachToSession({
    sessionId,
    browserSessionId,
    targetSessionDbId,
    cdpSend,
    navigationTracker,
    axSnapshotter,
    urlAtAttach,
  }) {
    if (this._sessions.has(sessionId)) return;

    this._sessions.set(sessionId, {
      browserSessionId: Number(browserSessionId),
      targetSessionDbId: targetSessionDbId != null ? Number(targetSessionDbId) : null,
      cdpSend,
      navigationTracker: navigationTracker ?? null,
      axSnapshotter: axSnapshotter ?? null,
      scriptIdentifier: null,
      urlAtAttach: urlAtAttach ?? null,
    });

    // Inject the script into new documents for this session
    this._injectScript(sessionId).catch((err) => {
      console.error('[interaction-logger] script injection failed:', err.message);
    });
  }

  /**
   * Stop tracking a target session.
   * @param {string} sessionId
   */
  detachFromSession(sessionId) {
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
    if (!this._sessions.has(sessionId)) return;

    if (method === 'Runtime.consoleAPICalled') {
      this._onConsoleAPICalled(sessionId, params);
    }
  }

  stop() {
    this._sessions.clear();
  }

  get interactionCount() {
    return this._interactionCount;
  }

  // ── Internal ────────────────────────────────────────────────────────────────

  /**
   * Register the injected script with the CDP Page domain.
   * When jsFallbackEnabled is true, first injects a flag-setter script so the
   * main injected script can activate its fetch/XHR overrides.
   * @param {string} sessionId
   */
  async _injectScript(sessionId) {
    const state = this._sessions.get(sessionId);
    if (!state || !this._injectedScriptText) return;

    // Bisection: RECALL_DISABLE_INJECTION=1 skips only the addScriptToEvaluateOnNewDocument
    // call but keeps the rest of InteractionLogger (so we can tell whether the script
    // itself, the Runtime.consoleAPICalled listener, or something else is at fault).
    if (process.env.RECALL_DISABLE_INJECTION === '1') {
      console.log('[interaction-logger] injection SKIPPED (RECALL_DISABLE_INJECTION)');
      return;
    }

    const defer = shouldDeferScriptInjection(state.urlAtAttach);

    const preludeOn =
      process.env.RECALL_STRIP_DYNAMIC_DEBUGGER_PRELUDE !== '0' &&
      String(process.env.RECALL_STRIP_DYNAMIC_DEBUGGER_PRELUDE ?? '').toLowerCase() !==
        'false' &&
      this.config?.capture?.stripDynamicDebuggerPrelude !== false;

    try {
      // Strip `debugger;` from eval()/Function() sources on each new document — runs
      // before the JS-fallback flag and main recall script so dynamic widget code
      // sees patched eval/Function first.
      if (preludeOn && this._debuggerStripPreludeText) {
        await state.cdpSend('Page.addScriptToEvaluateOnNewDocument', {
          source: this._debuggerStripPreludeText,
          ...(defer ? { runImmediately: false } : {}),
        });
      }

      // When JS fallback is enabled, set the flag BEFORE the main script runs
      if (this.config?.capture?.jsFallbackEnabled) {
        await state.cdpSend('Page.addScriptToEvaluateOnNewDocument', {
          source: 'window.__RECALL_JS_FALLBACK_ENABLED = true;',
          ...(defer ? { runImmediately: false } : {}),
        });
      }

      const result = await state.cdpSend('Page.addScriptToEvaluateOnNewDocument', {
        source: this._injectedScriptText,
        ...(defer ? { runImmediately: false } : {}),
      });
      state.scriptIdentifier = result?.identifier ?? null;
    } catch (err) {
      // Non-fatal — CDP may not support this command or target may have detached
      console.warn('[interaction-logger] addScriptToEvaluateOnNewDocument failed:', err.message);
    }
  }

  /**
   * Process a Runtime.consoleAPICalled event.
   * Looks for console.log calls whose first arg starts with __RECALL__.
   *
   * @param {string} sessionId
   * @param {object} params  CDP Runtime.consoleAPICalled params
   */
  _onConsoleAPICalled(sessionId, params) {
    const state = this._sessions.get(sessionId);
    if (!state) return;

    // Only care about log calls
    if (params.type !== 'log') return;

    const args = params.args ?? [];
    if (args.length === 0) return;

    const firstArg = args[0];
    // Value should be a string starting with __RECALL__
    const raw = firstArg?.value;
    if (typeof raw !== 'string' || !raw.startsWith(RECALL_PREFIX)) return;

    // Parse the JSON payload
    let data;
    try {
      data = JSON.parse(raw.slice(RECALL_PREFIX.length));
    } catch (err) {
      // Malformed payload — ignore
      metrics.increment(M.INTERACTION_PARSE_FAILED);
      _log.warn('interaction-parse-failed', { error: err.message });
      return;
    }

    this._persistInteraction(sessionId, state, data);
  }

  /**
   * Persist a parsed recall event to the DB.
   *
   * @param {string} sessionId
   * @param {object} state
   * @param {object} data  Parsed payload from injected script
   */
  _persistInteraction(sessionId, state, data) {
    const { navigationTracker, targetSessionDbId, axSnapshotter } = state;

    const pageVisitId = navigationTracker
      ? navigationTracker.getActivePageVisitId(sessionId, null, null)
      : null;

    const timestamp = data.timestamp
      ? new Date(data.timestamp).toISOString()
      : new Date().toISOString();

    try {
      const rowId = insertInteraction(this.db, {
        page_visit_id: pageVisitId,
        target_session_id: targetSessionDbId,
        frame_id: null,
        type: data.type,
        timestamp,
        element_role: data.role ?? null,
        element_name: data.name ?? null,
        element_text: data.text ?? null,
        element_tag: data.tag ?? null,
        element_path: data.path ?? null,
        element_href: data.href ?? null,
        field_label: data.label ?? null,
        field_type: data.fieldType ?? null,
        field_value: data.value ?? null,
        key: data.key ?? null,
        modifiers: data.modifiers ? JSON.stringify(data.modifiers) : null,
        x: data.x ?? null,
        y: data.y ?? null,
      });

      this._interactionCount++;

      const itype = (data.type ?? '').toLowerCase();
      if (itype === 'click') metrics.increment(M.INTERACTION_CLICK);
      else if (itype === 'fill') metrics.increment(M.INTERACTION_FILL);
      else if (itype === 'keypress') metrics.increment(M.INTERACTION_KEYPRESS);
      _log.debug('interaction-captured', { type: data.type, elementTag: data.tag, elementRole: data.role });

      this.emit('interaction', {
        sessionId,
        interactionId: Number(rowId),
        type: data.type,
      });

      // Phase 6: notify correlation engine
      if (this._correlationEngine) {
        this._correlationEngine.onInteraction({
          id: Number(rowId),
          target_session_id: targetSessionDbId,
          timestamp,
          type: data.type,
          frame_id: null,
          key: data.key ?? null,
        });
      }

      // After a click, notify AXSnapshotter to take a debounced snapshot
      if (data.type === 'click' && axSnapshotter) {
        axSnapshotter.scheduleDebouncedSnapshot(sessionId, 'interaction');
      }
    } catch (err) {
      console.error('[interaction-logger] failed to persist interaction:', err.message);
    }
  }
}
