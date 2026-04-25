import { EventEmitter } from 'node:events';
import {
  insertCorrelation,
  correlationExists,
} from '../storage/writers/correlations.js';
import { getRecentUncorrelatedInteractions } from '../storage/writers/interactions.js';
import { getRecentRequestsBySession } from '../storage/writers/network-requests.js';
import { getSnapshotsAfter, getSnapshotBefore } from '../storage/writers/ax-snapshots.js';
import { log } from './logger.js';
import { metrics, M } from './metrics.js';

const _log = log.child('correlation-engine');

/**
 * How long (ms) to look back when querying uncorrelated interactions / requests.
 */
const LOOKBACK_MS = 30_000;

/**
 * Maximum time window (ms) after an interaction for a network request
 * to be considered triggered by that interaction.
 */
const INTERACTION_REQUEST_WINDOW_MS = 2_000;

/**
 * Maximum time window (ms) after a response completes for an AX snapshot
 * to be considered caused by that request.
 */
const REQUEST_SNAPSHOT_WINDOW_MS = 3_000;

/**
 * Maximum time window (ms) after an interaction for a direct AX state change
 * (when no network request is involved).
 */
const INTERACTION_SNAPSHOT_WINDOW_MS = 1_500;

/**
 * Minimum confidence score to store a correlation.
 */
const MIN_CONFIDENCE = 0.2;

/**
 * Default timer interval (ms) for the automatic correlation pass.
 */
const DEFAULT_TIMER_MS = 5_000;

// ── Helpers ─────────────────────────────────────────────────────────────────

/**
 * Parse an ISO 8601 timestamp (or a number in ms) to a Date.
 * @param {string|number} ts
 * @returns {Date}
 */
function toDate(ts) {
  if (typeof ts === 'number') return new Date(ts);
  return new Date(ts);
}

/**
 * Return the difference in ms: (b - a).
 * @param {string|number} a
 * @param {string|number} b
 * @returns {number}
 */
function diffMs(a, b) {
  return toDate(b).getTime() - toDate(a).getTime();
}

/**
 * Clamp a value to [min, max].
 * @param {number} v
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

// ── CorrelationEngine ───────────────────────────────────────────────────────

/**
 * CorrelationEngine
 *
 * Applies temporal-proximity heuristics to link:
 *   • user interactions → triggered network requests
 *   • network requests  → resulting AX state changes
 *   • interactions      → direct AX state changes (when no network request)
 *
 * Emits:
 *   'correlation' — { correlationId, type, confidence }
 */
export class CorrelationEngine extends EventEmitter {
  /**
   * @param {{ capture?: object, correlation?: { timerMs?: number } }} config
   * @param {import('better-sqlite3').Database} db
   */
  constructor(config, db) {
    super();
    this.config = config;
    this.db = db;

    this._correlationCount = 0;
    this._timer = null;

    /** Set of target session IDs we've seen recently, used to scope passes. */
    this._activeSessions = new Set();

    /** Pending items queued by on*() methods before the first pass. */
    this._pendingInteractions = [];
    this._pendingRequests = [];
    this._pendingSnapshots = [];
  }

  // ── Public event hooks ────────────────────────────────────────────────────

  /**
   * Called by InteractionLogger after an interaction is stored.
   * @param {{ id: number, target_session_id: number, timestamp: string, type: string, frame_id: string|null }} interaction
   */
  onInteraction(interaction) {
    if (interaction?.target_session_id) {
      this._activeSessions.add(interaction.target_session_id);
    }
    this._schedulePass();
  }

  /**
   * Called by NetworkInspector after a network request is stored.
   * @param {{ id: number, target_session_id: number, started_at: string, completed_at: string|null, resource_type: string|null, frame_id: string|null }} networkRequest
   */
  onNetworkRequest(networkRequest) {
    if (networkRequest?.target_session_id) {
      this._activeSessions.add(networkRequest.target_session_id);
    }
    this._schedulePass();
  }

  /**
   * Called by AXSnapshotter after a snapshot is stored.
   * @param {{ id: number, target_session_id: number, captured_at: string, snapshot_hash: string|null }} axSnapshot
   */
  onAxSnapshot(axSnapshot) {
    if (axSnapshot?.target_session_id) {
      this._activeSessions.add(axSnapshot.target_session_id);
    }
    this._schedulePass();
  }

  // ── Core pass ─────────────────────────────────────────────────────────────

  /**
   * Run a full correlation pass across all known active sessions.
   * Safe to call concurrently — SQLite serializes writes automatically.
   */
  async runCorrelationPass() {
    const sessionIds = [...this._activeSessions];
    for (const sessionId of sessionIds) {
      this._correlateSession(sessionId);
    }
    metrics.increment(M.CORR_PASS);
    _log.debug('correlation-pass', { sessions: sessionIds.length });
  }

  stop() {
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    this._activeSessions.clear();
  }

  // ── Metrics ───────────────────────────────────────────────────────────────

  get correlationCount() {
    return this._correlationCount;
  }

  // ── Internal ──────────────────────────────────────────────────────────────

  /**
   * Debounce-style pass scheduler: schedules a pass soon but doesn't
   * pile up multiple concurrent ones. When the timer fires it also
   * re-arms itself for the next automatic cycle.
   */
  _schedulePass() {
    if (this._timer) return; // already scheduled
    const timerMs = this.config?.correlation?.timerMs ?? DEFAULT_TIMER_MS;
    this._timer = setTimeout(() => {
      this._timer = null;
      this.runCorrelationPass().catch((err) => {
        console.error('[correlation] pass error:', err.message);
      });
      // Re-arm for next automatic cycle
      this._rearmTimer();
    }, 0); // run on next tick so callers can batch multiple triggers
  }

  /**
   * Re-arm the periodic timer after a pass completes.
   */
  _rearmTimer() {
    if (this._timer) return;
    const timerMs = this.config?.correlation?.timerMs ?? DEFAULT_TIMER_MS;
    this._timer = setTimeout(() => {
      this._timer = null;
      this.runCorrelationPass().catch((err) => {
        console.error('[correlation] timer pass error:', err.message);
      });
      this._rearmTimer();
    }, timerMs);
  }

  /**
   * Run correlation heuristics for a single target session.
   * @param {number} sessionId
   */
  _correlateSession(sessionId) {
    const sinceTs = new Date(Date.now() - LOOKBACK_MS).toISOString();

    // 1. Get uncorrelated interactions
    const interactions = getRecentUncorrelatedInteractions(this.db, sessionId, LOOKBACK_MS);

    // 2. Get recent network requests
    const requests = getRecentRequestsBySession(this.db, sessionId, sinceTs);

    // 3. Heuristic A: Interaction → Request
    this._linkInteractionsToRequests(interactions, requests);

    // 4. Heuristic B: Request → AX state change
    this._linkRequestsToSnapshots(sessionId, requests);

    // 5. Heuristic C: Direct Interaction → AX state change (no network request)
    this._linkInteractionsDirectToSnapshots(sessionId, interactions, requests);
  }

  // ── Heuristic A: Interaction → Request ───────────────────────────────────

  /**
   * @param {object[]} interactions
   * @param {object[]} requests
   */
  _linkInteractionsToRequests(interactions, requests) {
    if (!interactions.length || !requests.length) return;

    // For each request, find the best-scoring interaction candidate
    for (const req of requests) {
      const reqStartedAt = req.started_at;

      let bestInteraction = null;
      let bestScore = MIN_CONFIDENCE - 0.001;

      for (const interaction of interactions) {
        const deltaMs = diffMs(interaction.timestamp, reqStartedAt);

        // Must be within the time window and AFTER the interaction
        if (deltaMs < 0 || deltaMs > INTERACTION_REQUEST_WINDOW_MS) continue;

        const score = this._scoreInteractionRequest(interaction, req, deltaMs);
        if (score > bestScore) {
          bestScore = score;
          bestInteraction = interaction;
        }
      }

      if (!bestInteraction) continue;
      if (correlationExists(this.db, bestInteraction.id, req.id)) {
        metrics.increment(M.CORR_SKIPPED_DUPLICATE);
        continue;
      }

      const correlationId = insertCorrelation(this.db, {
        interaction_id: bestInteraction.id,
        network_request_id: req.id,
        resulting_ax_snapshot_id: null,
        correlation_type: 'interaction_triggered_request',
        confidence_score: clamp(bestScore, 0, 1),
        inferred_by: 'correlation-engine',
        created_at: new Date().toISOString(),
      });
      this._correlationCount++;
      metrics.increment(M.CORR_INTERACTION_REQUEST);
      this.emit('correlation', {
        correlationId,
        type: 'interaction_triggered_request',
        confidence: clamp(bestScore, 0, 1),
      });
    }
  }

  /**
   * Calculate confidence score for an interaction → request pair.
   * @param {object} interaction
   * @param {object} req
   * @param {number} deltaMs  time from interaction to request start
   * @returns {number}
   */
  _scoreInteractionRequest(interaction, req, deltaMs) {
    let score = 0;

    // Timing score
    if (deltaMs <= 100) {
      score += 0.9;
    } else if (deltaMs <= 300) {
      score += 0.7;
    } else if (deltaMs <= 800) {
      score += 0.5;
    } else {
      score += 0.3;
    }

    // Same frame
    if (interaction.frame_id && req.frame_id && interaction.frame_id === req.frame_id) {
      score += 0.1;
    }

    // Resource type bonuses / penalties
    const rt = (req.resource_type ?? '').toUpperCase();
    if (rt === 'XHR' || rt === 'FETCH') {
      score += 0.05;
    } else if (rt === 'DOCUMENT') {
      score -= 0.1;
    }

    // Interaction type bonuses
    const type = (interaction.type ?? '').toLowerCase();
    if (type === 'click') {
      score += 0.05;
    } else if (type === 'keypress' && interaction.key === 'Enter') {
      score += 0.05;
    }

    return score;
  }

  // ── Heuristic B: Request → AX state change ───────────────────────────────

  /**
   * @param {number} sessionId
   * @param {object[]} requests
   */
  _linkRequestsToSnapshots(sessionId, requests) {
    for (const req of requests) {
      const completedAt = req.completed_at;
      if (!completedAt) continue; // request not yet finished

      const windowEnd = new Date(toDate(completedAt).getTime() + REQUEST_SNAPSHOT_WINDOW_MS).toISOString();

      // Get snapshot before request started (baseline)
      const baselineSnapshot = getSnapshotBefore(this.db, sessionId, req.started_at);
      const baselineHash = baselineSnapshot?.snapshot_hash ?? null;

      // Get snapshots after response completed
      const snapshots = getSnapshotsAfter(this.db, sessionId, completedAt, 20);

      for (const snap of snapshots) {
        if (snap.captured_at > windowEnd) break;

        const deltaMs = diffMs(completedAt, snap.captured_at);

        let score;
        if (deltaMs <= 500) {
          score = 0.8;
        } else if (deltaMs <= 1500) {
          score = 0.6;
        } else {
          score = 0.4;
        }

        // Bonus if hash differs from pre-request snapshot
        if (baselineHash && snap.snapshot_hash && snap.snapshot_hash !== baselineHash) {
          score += 0.1;
        }

        if (score < MIN_CONFIDENCE) continue;

        // Check if a correlation for this request+snapshot already exists
        const existsAlready = this.db.prepare(`
          SELECT 1 FROM correlations
          WHERE network_request_id = ? AND resulting_ax_snapshot_id = ?
          LIMIT 1
        `).get(req.id, snap.id);
        if (existsAlready) continue;

        const correlationId = insertCorrelation(this.db, {
          interaction_id: null,
          network_request_id: req.id,
          resulting_ax_snapshot_id: snap.id,
          correlation_type: 'request_caused_state_change',
          confidence_score: clamp(score, 0, 1),
          inferred_by: 'correlation-engine',
          created_at: new Date().toISOString(),
        });
        this._correlationCount++;
        metrics.increment(M.CORR_REQUEST_STATE);
        this.emit('correlation', {
          correlationId,
          type: 'request_caused_state_change',
          confidence: clamp(score, 0, 1),
        });
        break; // link to the first (closest) qualifying snapshot only
      }
    }
  }

  // ── Heuristic C: Direct Interaction → AX state change ────────────────────

  /**
   * @param {number} sessionId
   * @param {object[]} interactions
   * @param {object[]} requests
   */
  _linkInteractionsDirectToSnapshots(sessionId, interactions, requests) {
    for (const interaction of interactions) {
      // Only consider interactions that have no matching network request correlation
      const hasRequest = requests.some((req) => {
        const delta = diffMs(interaction.timestamp, req.started_at);
        return delta >= 0 && delta <= INTERACTION_REQUEST_WINDOW_MS;
      });
      if (hasRequest) continue;

      const windowEnd = new Date(
        toDate(interaction.timestamp).getTime() + INTERACTION_SNAPSHOT_WINDOW_MS
      ).toISOString();

      const snapshots = getSnapshotsAfter(this.db, sessionId, interaction.timestamp, 10);

      for (const snap of snapshots) {
        if (snap.captured_at > windowEnd) break;

        const score = 0.4;
        if (score < MIN_CONFIDENCE) continue;

        // Check if a direct correlation for this interaction+snapshot already exists
        const existsAlready = this.db.prepare(`
          SELECT 1 FROM correlations
          WHERE interaction_id = ? AND resulting_ax_snapshot_id = ?
            AND network_request_id IS NULL
          LIMIT 1
        `).get(interaction.id, snap.id);
        if (existsAlready) continue;

        const correlationId = insertCorrelation(this.db, {
          interaction_id: interaction.id,
          network_request_id: null,
          resulting_ax_snapshot_id: snap.id,
          correlation_type: 'interaction_caused_state_change',
          confidence_score: score,
          inferred_by: 'correlation-engine',
          created_at: new Date().toISOString(),
        });
        this._correlationCount++;
        metrics.increment(M.CORR_INTERACTION_STATE);
        this.emit('correlation', {
          correlationId,
          type: 'interaction_caused_state_change',
          confidence: score,
        });
        break; // link to the first qualifying snapshot only
      }
    }
  }
}
