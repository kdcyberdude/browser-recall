import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import { insertAxSnapshot } from '../storage/writers/ax-snapshots.js';
import { log } from './logger.js';
import { metrics, M } from './metrics.js';

const _log = log.child('ax-snapshotter');

/**
 * Roles to suppress in the tree output (but still recurse their children).
 */
const SUPPRESSED_ROLES = new Set(['none', 'generic', 'InlineTextBox', 'StaticText']);

/**
 * Maximum depth to render in the AX tree text.
 */
const MAX_DEPTH = 20;

/**
 * Maximum characters in the tree_text output.
 */
const MAX_CHARS = 50_000;

/**
 * Format a flat array of AX nodes (as returned by CDP Accessibility.getFullAXTree)
 * into an indented text representation.
 *
 * @param {Array<object>} nodes  CDP AX node objects
 * @returns {string}
 */
export function formatAxTree(nodes) {
  if (!nodes || nodes.length === 0) return '';

  // Build a map of nodeId → node and child list
  /** @type {Map<string, object>} */
  const byId = new Map();
  /** @type {Map<string, string[]>} */
  const childrenOf = new Map();

  for (const node of nodes) {
    const nodeId = node.nodeId;
    byId.set(nodeId, node);
    // CDP represents children as an array of childIds strings
    const kids = (node.childIds || node.children || []);
    childrenOf.set(nodeId, kids);
  }

  // Find root nodes (no parentId or parentId not in our set)
  const rootNodes = nodes.filter((n) => {
    const parentId = n.parentId;
    return !parentId || !byId.has(parentId);
  });

  const lines = [];
  let totalChars = 0;
  let truncated = false;

  function walk(nodeId, depth) {
    if (truncated) return;
    if (depth > MAX_DEPTH) return;

    const node = byId.get(nodeId);
    if (!node) return;

    const roleValue = node.role?.value ?? node.role ?? '';
    const nameValue = node.name?.value ?? node.name ?? '';
    const descValue = node.description?.value ?? node.description ?? '';

    const suppress = SUPPRESSED_ROLES.has(roleValue);

    if (!suppress) {
      const indent = '  '.repeat(depth);
      let line = `${indent}${roleValue}`;
      if (nameValue) line += `[${nameValue}]`;
      if (descValue) line += ` - ${descValue}`;
      line += '\n';

      if (totalChars + line.length > MAX_CHARS) {
        lines.push('[... truncated due to size limit ...]\n');
        truncated = true;
        return;
      }

      lines.push(line);
      totalChars += line.length;
    }

    const kids = childrenOf.get(nodeId) || [];
    for (const childId of kids) {
      walk(childId, suppress ? depth : depth + 1);
    }
  }

  for (const root of rootNodes) {
    walk(root.nodeId, 0);
    if (truncated) break;
  }

  return lines.join('');
}

/**
 * AXSnapshotter
 *
 * Captures accessibility tree snapshots from browser targets via CDP.
 * Triggers: Page.loadEventFired, Page.navigatedWithinDocument, manual.
 * Debounces rapid triggers per session.
 * Deduplicates by MD5 hash of tree_text.
 *
 * Emits:
 *   'snapshot-captured' — { sessionId, snapshotId, hash }
 */
export class AXSnapshotter extends EventEmitter {
  /**
   * @param {{ capture: { axSnapshotDebounceMs?: number, captureAx?: boolean } }} config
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
     *   navigationTracker: object,
     *   lastSnapshotAt: number,
     *   lastSnapshotHash: string|null,
     *   debounceTimer: ReturnType<typeof setTimeout>|null,
     *   accessibilityEnabled: boolean,
     * }>}
     */
    this._sessions = new Map();

    this._snapshotCount = 0;
    this._debounceSkipCount = 0;

    /** @type {import('./correlation-engine.js').CorrelationEngine|null} */
    this._correlationEngine = null;
  }

  // ── Public API ──────────────────────────────────────────────────────────────

  /**
   * Inject a CorrelationEngine to notify after each snapshot.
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
   *   navigationTracker: object,
   * }} opts
   */
  attachToSession({ sessionId, browserSessionId, targetSessionDbId, cdpSend, navigationTracker }) {
    if (this._sessions.has(sessionId)) return;

    this._sessions.set(sessionId, {
      browserSessionId: Number(browserSessionId),
      targetSessionDbId: targetSessionDbId != null ? Number(targetSessionDbId) : null,
      cdpSend,
      navigationTracker,
      lastSnapshotAt: 0,
      lastSnapshotHash: null,
      debounceTimer: null,
      accessibilityEnabled: false,
    });
  }

  /**
   * Stop tracking a target session.
   * @param {string} sessionId
   */
  detachFromSession(sessionId) {
    const state = this._sessions.get(sessionId);
    if (!state) return;

    if (state.debounceTimer) {
      clearTimeout(state.debounceTimer);
      state.debounceTimer = null;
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
    if (!this._sessions.has(sessionId)) return;

    switch (method) {
      case 'Page.loadEventFired':
        this._scheduleSnapshot(sessionId, 'load', 0);
        break;
      case 'Page.navigatedWithinDocument':
        this._scheduleSnapshot(sessionId, 'spa', 0);
        break;
      default:
        break;
    }
  }

  /**
   * Schedule a debounced snapshot after an interaction or DOM change.
   * Called by InteractionLogger after a click.
   *
   * @param {string} sessionId
   * @param {string} [trigger='interaction']
   */
  scheduleDebouncedSnapshot(sessionId, trigger = 'interaction') {
    const debounceMs = this.config?.capture?.axSnapshotDebounceMs ?? 500;
    this._scheduleSnapshot(sessionId, trigger, debounceMs);
  }

  /**
   * Manually trigger a snapshot (for testing/debugging).
   *
   * @param {string} sessionId
   * @param {string} [trigger='manual']
   * @returns {Promise<number|null>} snapshot DB row id or null
   */
  async takeSnapshot(sessionId, trigger = 'manual') {
    return this._captureSnapshot(sessionId, trigger);
  }

  stop() {
    for (const sessionId of [...this._sessions.keys()]) {
      this.detachFromSession(sessionId);
    }
  }

  get snapshotCount() {
    return this._snapshotCount;
  }

  get debounceSkipCount() {
    return this._debounceSkipCount;
  }

  // ── Internal ────────────────────────────────────────────────────────────────

  /**
   * Schedule a snapshot, optionally debouncing.
   *
   * @param {string} sessionId
   * @param {string} trigger
   * @param {number} delayMs  0 = immediate (no debounce check), >0 = debounced
   */
  _scheduleSnapshot(sessionId, trigger, delayMs) {
    const state = this._sessions.get(sessionId);
    if (!state) return;

    if (delayMs <= 0) {
      // Immediate: check debounce window
      const debounceMs = this.config?.capture?.axSnapshotDebounceMs ?? 500;
      const now = Date.now();
      if (now - state.lastSnapshotAt < debounceMs) {
        this._debounceSkipCount++;
        metrics.increment(M.AX_SNAPSHOT_DEBOUNCED);
        _log.debug('ax-snapshot-debounced', { sessionId });
        return;
      }
      this._captureSnapshot(sessionId, trigger).catch((err) => {
        console.error('[ax-snapshotter] snapshot error:', err.message);
      });
    } else {
      // Debounced: clear existing timer, set new one
      if (state.debounceTimer) {
        clearTimeout(state.debounceTimer);
      }
      state.debounceTimer = setTimeout(() => {
        state.debounceTimer = null;
        const debounceMs = this.config?.capture?.axSnapshotDebounceMs ?? 500;
        const now = Date.now();
        if (now - state.lastSnapshotAt < debounceMs) {
          this._debounceSkipCount++;
          metrics.increment(M.AX_SNAPSHOT_DEBOUNCED);
          _log.debug('ax-snapshot-debounced', { sessionId });
          return;
        }
        this._captureSnapshot(sessionId, trigger).catch((err) => {
          console.error('[ax-snapshotter] debounced snapshot error:', err.message);
        });
      }, delayMs);
    }
  }

  /**
   * Execute an AX tree capture and persist to DB.
   *
   * @param {string} sessionId
   * @param {string} trigger
   * @returns {Promise<number|null>} inserted row id or null
   */
  async _captureSnapshot(sessionId, trigger) {
    const state = this._sessions.get(sessionId);
    if (!state) return null;

    const { cdpSend, navigationTracker, targetSessionDbId } = state;

    try {
      // Enable Accessibility domain if not already done
      if (!state.accessibilityEnabled) {
        await cdpSend('Accessibility.enable', {});
        state.accessibilityEnabled = true;
      }

      // Get the full AX tree
      const result = await cdpSend('Accessibility.getFullAXTree', {});
      const nodes = result?.nodes ?? [];

      // Format
      const treeText = formatAxTree(nodes);

      // Compute hash for deduplication
      const hash = crypto.createHash('md5').update(treeText).digest('hex');

      // Skip if identical to previous snapshot
      if (hash === state.lastSnapshotHash) {
        metrics.increment(M.AX_SNAPSHOT_DEDUPED);
        return null;
      }

      // Record snapshot timing before DB write (to block rapid re-snapshots)
      state.lastSnapshotAt = Date.now();
      state.lastSnapshotHash = hash;
      const snapshotStartMs = Date.now();
      // Look up active page visit
      const pageVisitId = navigationTracker
        ? navigationTracker.getActivePageVisitId(sessionId, null, null)
        : null;

      const rowId = insertAxSnapshot(this.db, {
        page_visit_id: pageVisitId,
        target_session_id: targetSessionDbId,
        frame_id: null,
        captured_at: new Date().toISOString(),
        trigger,
        tree_text: treeText,
        node_count: nodes.length,
        snapshot_hash: hash,
      });

      this._snapshotCount++;
      metrics.increment(M.AX_SNAPSHOT_TAKEN);
      metrics.timing(M.AX_SNAPSHOT_DURATION, Date.now() - snapshotStartMs);
      metrics.timing(M.AX_NODE_COUNT, nodes.length);
      _log.debug('ax-snapshot-taken', { sessionId, trigger, nodeCount: nodes.length });

      this.emit('snapshot-captured', {
        sessionId,
        snapshotId: Number(rowId),
        hash,
      });

      // Phase 6: notify correlation engine
      if (this._correlationEngine) {
        this._correlationEngine.onAxSnapshot({
          id: Number(rowId),
          target_session_id: targetSessionDbId,
          captured_at: new Date().toISOString(),
          snapshot_hash: hash,
        });
      }

      return Number(rowId);
    } catch (err) {
      metrics.increment(M.AX_SNAPSHOT_FAILED);
      const msg = err.message ?? String(err);
      // Tab closed or CDP session torn down before our debounced snapshot — expected race.
      const staleSession =
        /session with given id not found|no target with given id|target closed|invalid session id/i.test(
          msg
        );
      if (staleSession) {
        _log.debug('ax-snapshot-skipped-stale-session', { sessionId, trigger, error: msg });
        return null;
      }
      _log.warn('ax-snapshot-failed', { sessionId, trigger, error: msg });
      console.error('[ax-snapshotter] failed to capture AX tree:', msg);
      return null;
    }
  }
}
