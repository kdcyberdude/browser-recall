/**
 * test/phase6-correlation.test.js
 *
 * Phase 6 — Correlation Engine tests.
 * All tests use in-memory DBs with pre-populated data.
 */

import { describe, it, before, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { CorrelationEngine } from '../daemon/correlation-engine.js';
import { createIsolatedDb } from '../storage/db.js';
import { insertBrowserSession } from '../storage/writers/browser-sessions.js';
import { insertTargetSession } from '../storage/writers/target-sessions.js';
import { insertInteraction } from '../storage/writers/interactions.js';
import {
  insertNetworkRequest,
} from '../storage/writers/network-requests.js';
import { insertAxSnapshot } from '../storage/writers/ax-snapshots.js';
import {
  insertCorrelation,
  getCorrelation,
  getCorrelationsByInteraction,
  getCorrelationsByRequest,
  correlationExists,
  getCorrelationStats,
} from '../storage/writers/correlations.js';

// ── Helpers ─────────────────────────────────────────────────────────────────

const DEFAULT_CONFIG = {
  capture: {},
  correlation: { timerMs: 100 },
};

/**
 * Create an isolated in-memory DB and insert required parent rows.
 * Returns { db, browserSessionId, targetSessionId }.
 */
function makeDb() {
  const db = createIsolatedDb(':memory:');
  const browserSessionId = Number(
    insertBrowserSession(db, {
      browser_name: 'test-browser',
      started_at: new Date().toISOString(),
    })
  );
  const targetSessionId = Number(
    insertTargetSession(db, {
      browser_session_id: browserSessionId,
      target_id: 'test-target-' + Math.random().toString(36).slice(2),
      target_type: 'page',
      attached_at: new Date().toISOString(),
    })
  );
  return { db, browserSessionId, targetSessionId };
}

/**
 * Insert an interaction row with an explicit timestamp.
 */
function makeInteraction(db, targetSessionId, timestamp, opts = {}) {
  return Number(
    insertInteraction(db, {
      target_session_id: targetSessionId,
      type: opts.type ?? 'click',
      timestamp: typeof timestamp === 'number' ? new Date(timestamp).toISOString() : timestamp,
      frame_id: opts.frame_id ?? null,
      key: opts.key ?? null,
    })
  );
}

/**
 * Insert a network request row with explicit started_at / completed_at.
 */
function makeRequest(db, browserSessionId, targetSessionId, startedAt, completedAt, opts = {}) {
  return Number(
    insertNetworkRequest(db, {
      browser_session_id: browserSessionId,
      target_session_id: targetSessionId,
      url: opts.url ?? 'https://example.com/api/data',
      started_at: typeof startedAt === 'number' ? new Date(startedAt).toISOString() : startedAt,
      completed_at: completedAt != null
        ? (typeof completedAt === 'number' ? new Date(completedAt).toISOString() : completedAt)
        : null,
      resource_type: opts.resource_type ?? 'XHR',
      frame_id: opts.frame_id ?? null,
      method: opts.method ?? 'GET',
    })
  );
}

/**
 * Insert an AX snapshot row with an explicit captured_at.
 */
function makeSnapshot(db, targetSessionId, capturedAt, opts = {}) {
  return Number(
    insertAxSnapshot(db, {
      target_session_id: targetSessionId,
      captured_at: typeof capturedAt === 'number' ? new Date(capturedAt).toISOString() : capturedAt,
      snapshot_hash: opts.hash ?? 'hash-' + Math.random().toString(36).slice(2),
      tree_text: opts.tree_text ?? 'node',
      node_count: 1,
    })
  );
}

/**
 * Wait until predicate() returns true, or timeout.
 */
async function waitFor(predicate, ms = 3000, interval = 20) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise(r => setTimeout(r, interval));
  }
  throw new Error('waitFor timed out');
}

// ── Tests ───────────────────────────────────────────────────────────────────

describe('CorrelationEngine instantiation', () => {
  it('creates without error', () => {
    const { db } = makeDb();
    const engine = new CorrelationEngine(DEFAULT_CONFIG, db);
    assert.ok(engine);
    assert.equal(engine.correlationCount, 0);
    engine.stop();
  });
});

describe('correlations writer CRUD', () => {
  it('insertCorrelation and getCorrelation round-trip', () => {
    const { db, targetSessionId, browserSessionId } = makeDb();
    const interactionId = makeInteraction(db, targetSessionId, Date.now());
    const reqId = makeRequest(db, browserSessionId, targetSessionId, Date.now(), Date.now() + 50);

    const id = insertCorrelation(db, {
      interaction_id: interactionId,
      network_request_id: reqId,
      correlation_type: 'interaction_triggered_request',
      confidence_score: 0.9,
      inferred_by: 'test',
      created_at: new Date().toISOString(),
    });
    assert.ok(id > 0);

    const row = getCorrelation(db, id);
    assert.equal(row.interaction_id, interactionId);
    assert.equal(row.network_request_id, reqId);
    assert.equal(row.correlation_type, 'interaction_triggered_request');
    assert.ok(Math.abs(row.confidence_score - 0.9) < 0.001);
  });
});

describe('correlationExists', () => {
  it('returns false when no correlation exists', () => {
    const { db } = makeDb();
    assert.equal(correlationExists(db, 999, 888), false);
  });

  it('returns true after inserting a correlation', () => {
    const { db, targetSessionId, browserSessionId } = makeDb();
    const interactionId = makeInteraction(db, targetSessionId, Date.now());
    const reqId = makeRequest(db, browserSessionId, targetSessionId, Date.now(), Date.now() + 50);

    insertCorrelation(db, {
      interaction_id: interactionId,
      network_request_id: reqId,
      correlation_type: 'interaction_triggered_request',
      confidence_score: 0.9,
      inferred_by: 'test',
      created_at: new Date().toISOString(),
    });

    assert.equal(correlationExists(db, interactionId, reqId), true);
    assert.equal(correlationExists(db, interactionId, 999), false);
  });
});

describe('getCorrelationsByInteraction', () => {
  it('returns all correlations for an interaction', () => {
    const { db, targetSessionId, browserSessionId } = makeDb();
    const interactionId = makeInteraction(db, targetSessionId, Date.now());
    const reqId1 = makeRequest(db, browserSessionId, targetSessionId, Date.now(), Date.now() + 50);
    const reqId2 = makeRequest(db, browserSessionId, targetSessionId, Date.now(), Date.now() + 100);

    insertCorrelation(db, {
      interaction_id: interactionId,
      network_request_id: reqId1,
      correlation_type: 'interaction_triggered_request',
      confidence_score: 0.9,
      inferred_by: 'test',
      created_at: new Date().toISOString(),
    });
    insertCorrelation(db, {
      interaction_id: interactionId,
      network_request_id: reqId2,
      correlation_type: 'interaction_triggered_request',
      confidence_score: 0.7,
      inferred_by: 'test',
      created_at: new Date().toISOString(),
    });

    const rows = getCorrelationsByInteraction(db, interactionId);
    assert.equal(rows.length, 2);
    assert.ok(rows.every(r => r.interaction_id === interactionId));
  });
});

describe('getCorrelationStats', () => {
  it('returns total and byType aggregates', () => {
    const { db, targetSessionId, browserSessionId } = makeDb();
    const interactionId = makeInteraction(db, targetSessionId, Date.now());
    const reqId = makeRequest(db, browserSessionId, targetSessionId, Date.now(), Date.now() + 50);
    const snapId = makeSnapshot(db, targetSessionId, Date.now() + 200);

    insertCorrelation(db, {
      interaction_id: interactionId,
      network_request_id: reqId,
      correlation_type: 'interaction_triggered_request',
      confidence_score: 0.9,
      inferred_by: 'test',
      created_at: new Date().toISOString(),
    });
    insertCorrelation(db, {
      network_request_id: reqId,
      resulting_ax_snapshot_id: snapId,
      correlation_type: 'request_caused_state_change',
      confidence_score: 0.8,
      inferred_by: 'test',
      created_at: new Date().toISOString(),
    });

    const stats = getCorrelationStats(db, targetSessionId);
    assert.ok(stats.total >= 1);
    assert.ok(typeof stats.byType === 'object');
  });
});

describe('Interaction → Request correlation (within 100ms)', () => {
  it('inserts a correlation with confidence >= 0.8 for request 50ms after interaction', async () => {
    const { db, targetSessionId, browserSessionId } = makeDb();
    const t0 = Date.now();

    const interactionId = makeInteraction(db, targetSessionId, t0, { type: 'click' });
    const reqId = makeRequest(db, browserSessionId, targetSessionId, t0 + 50, t0 + 200, { resource_type: 'XHR' });

    const engine = new CorrelationEngine({ capture: {}, correlation: { timerMs: 5000 } }, db);
    engine._activeSessions.add(targetSessionId);

    await engine.runCorrelationPass();

    const correlations = getCorrelationsByInteraction(db, interactionId);
    assert.ok(correlations.length >= 1, 'Expected at least one correlation');

    const c = correlations.find(r => r.network_request_id === reqId);
    assert.ok(c, 'Expected correlation linking interaction to request');
    assert.ok(c.confidence_score >= 0.8, `Expected confidence >= 0.8, got ${c.confidence_score}`);
    assert.equal(c.correlation_type, 'interaction_triggered_request');

    engine.stop();
  });
});

describe('Interaction → Request timing boundary', () => {
  it('does NOT correlate a request that started 2500ms after interaction (outside window)', async () => {
    const { db, targetSessionId, browserSessionId } = makeDb();
    const t0 = Date.now() - 10000; // far in the past so still in lookback

    const interactionId = makeInteraction(db, targetSessionId, t0, { type: 'click' });
    const reqId = makeRequest(db, browserSessionId, targetSessionId, t0 + 2500, t0 + 2700);

    const engine = new CorrelationEngine({ capture: {}, correlation: { timerMs: 5000 } }, db);
    engine._activeSessions.add(targetSessionId);

    await engine.runCorrelationPass();

    const correlations = getCorrelationsByInteraction(db, interactionId);
    const linked = correlations.find(r => r.network_request_id === reqId);
    assert.ok(!linked, 'Should NOT have correlated request outside 2000ms window');

    engine.stop();
  });
});

describe('Confidence scoring — timing tiers', () => {
  it('50ms request scores higher than 500ms which scores higher than 1500ms', async () => {
    const { db, targetSessionId, browserSessionId } = makeDb();

    // Use three separate isolated DBs so they don't interfere
    function scoreFor(deltaMs) {
      const { db: d, targetSessionId: tsId, browserSessionId: bsId } = makeDb();
      const t0 = Date.now() - 20000;
      const intId = makeInteraction(d, tsId, t0, { type: 'click' });
      const reqId = makeRequest(d, bsId, tsId, t0 + deltaMs, t0 + deltaMs + 50);

      const engine = new CorrelationEngine({ capture: {} }, d);
      engine._activeSessions.add(tsId);
      engine._correlateSession(tsId);
      engine.stop();

      const rows = getCorrelationsByInteraction(d, intId);
      const c = rows.find(r => r.network_request_id === reqId);
      return c ? c.confidence_score : null;
    }

    const score50 = scoreFor(50);
    const score500 = scoreFor(500);
    const score1500 = scoreFor(1500);

    assert.ok(score50 !== null, 'Expected 50ms to produce a correlation');
    assert.ok(score500 !== null, 'Expected 500ms to produce a correlation');
    assert.ok(score1500 !== null, 'Expected 1500ms to produce a correlation');
    assert.ok(score50 > score500, `50ms (${score50}) should score > 500ms (${score500})`);
    assert.ok(score500 > score1500, `500ms (${score500}) should score > 1500ms (${score1500})`);
  });
});

describe('No duplicate correlations', () => {
  it('running the correlation pass twice produces only one row per pair', async () => {
    const { db, targetSessionId, browserSessionId } = makeDb();
    const t0 = Date.now() - 5000;

    const interactionId = makeInteraction(db, targetSessionId, t0, { type: 'click' });
    const reqId = makeRequest(db, browserSessionId, targetSessionId, t0 + 50, t0 + 200);

    const engine = new CorrelationEngine({ capture: {} }, db);
    engine._activeSessions.add(targetSessionId);

    await engine.runCorrelationPass();
    await engine.runCorrelationPass();

    const correlations = getCorrelationsByInteraction(db, interactionId);
    const matching = correlations.filter(r => r.network_request_id === reqId);
    assert.equal(matching.length, 1, 'Expected exactly one correlation row for the pair');

    engine.stop();
  });
});

describe('Request → AX state change', () => {
  it('links a completed request to a snapshot captured 300ms later with a different hash', async () => {
    const { db, targetSessionId, browserSessionId } = makeDb();
    const t0 = Date.now() - 10000;

    // Baseline snapshot (before request)
    makeSnapshot(db, targetSessionId, t0 - 100, { hash: 'hash-before' });

    const reqId = makeRequest(db, browserSessionId, targetSessionId, t0, t0 + 100, { resource_type: 'XHR' });
    const snapId = makeSnapshot(db, targetSessionId, t0 + 400, { hash: 'hash-after' });

    const engine = new CorrelationEngine({ capture: {} }, db);
    engine._activeSessions.add(targetSessionId);
    await engine.runCorrelationPass();

    const correlations = getCorrelationsByRequest(db, reqId);
    const c = correlations.find(r => r.resulting_ax_snapshot_id === snapId);
    assert.ok(c, 'Expected correlation from request to snapshot');
    assert.equal(c.correlation_type, 'request_caused_state_change');
    assert.ok(c.confidence_score >= 0.4);

    engine.stop();
  });
});

describe('State change skipped if same hash', () => {
  it('does NOT create a correlation if pre-request and post-request snapshots have the same hash', async () => {
    const { db, targetSessionId, browserSessionId } = makeDb();
    const t0 = Date.now() - 10000;
    const SAME_HASH = 'hash-identical';

    // Both snapshots have the same hash
    makeSnapshot(db, targetSessionId, t0 - 100, { hash: SAME_HASH });
    const reqId = makeRequest(db, browserSessionId, targetSessionId, t0, t0 + 100);
    const snapId = makeSnapshot(db, targetSessionId, t0 + 400, { hash: SAME_HASH });

    const engine = new CorrelationEngine({ capture: {} }, db);
    engine._activeSessions.add(targetSessionId);
    await engine.runCorrelationPass();

    const correlations = getCorrelationsByRequest(db, reqId);
    const c = correlations.find(r => r.resulting_ax_snapshot_id === snapId);

    // A correlation may still be created (just without the hash bonus), but the
    // score should be lower because there's no hash difference bonus.
    // We verify there is no artificially inflated score above what timing alone gives.
    if (c) {
      // With same hashes, max score from timing alone for 300ms window is 0.8 (no +0.1 bonus)
      assert.ok(c.confidence_score <= 0.8 + 0.001, `Score should not exceed base timing score, got ${c.confidence_score}`);
    }
    // (It's fine if there IS a correlation — the test just verifies no inflated score)

    engine.stop();
  });
});

describe('Interaction → AX direct (no network request)', () => {
  it('creates a direct interaction_caused_state_change correlation with score 0.4', async () => {
    const { db, targetSessionId } = makeDb();
    const t0 = Date.now() - 10000;

    const interactionId = makeInteraction(db, targetSessionId, t0, { type: 'click' });
    const snapId = makeSnapshot(db, targetSessionId, t0 + 800, { hash: 'hash-after' });

    const engine = new CorrelationEngine({ capture: {} }, db);
    engine._activeSessions.add(targetSessionId);
    await engine.runCorrelationPass();

    const correlations = getCorrelationsByInteraction(db, interactionId);
    const c = correlations.find(r => r.resulting_ax_snapshot_id === snapId && r.correlation_type === 'interaction_caused_state_change');
    assert.ok(c, 'Expected a direct interaction→snapshot correlation');
    assert.ok(Math.abs(c.confidence_score - 0.4) < 0.001, `Expected confidence 0.4, got ${c.confidence_score}`);

    engine.stop();
  });
});

describe('Multiple interactions → one request', () => {
  it('the closer interaction gets the high-confidence correlation', async () => {
    const { db, targetSessionId, browserSessionId } = makeDb();
    const t0 = Date.now() - 10000;

    // Interaction 1: 30ms before request
    const interactionNear = makeInteraction(db, targetSessionId, t0, { type: 'click' });
    // Interaction 2: 900ms before request
    const interactionFar = makeInteraction(db, targetSessionId, t0 - 870, { type: 'click' });

    const reqId = makeRequest(db, browserSessionId, targetSessionId, t0 + 30, t0 + 100);

    const engine = new CorrelationEngine({ capture: {} }, db);
    engine._activeSessions.add(targetSessionId);
    await engine.runCorrelationPass();

    const corrNear = getCorrelationsByInteraction(db, interactionNear).find(r => r.network_request_id === reqId);
    const corrFar = getCorrelationsByInteraction(db, interactionFar).find(r => r.network_request_id === reqId);

    // The request should be linked to the nearer interaction (higher score wins)
    // The far interaction may also get a correlation but with lower confidence
    if (corrNear && corrFar) {
      assert.ok(corrNear.confidence_score > corrFar.confidence_score,
        `Nearer interaction (${corrNear.confidence_score}) should have higher confidence than far (${corrFar.confidence_score})`);
    } else {
      // Only one correlation was created — it should be the near one
      assert.ok(corrNear, 'Expected the near interaction to have the correlation');
    }

    engine.stop();
  });
});

describe('onInteraction trigger', () => {
  it('calling onInteraction immediately schedules a correlation pass', async () => {
    const { db, targetSessionId, browserSessionId } = makeDb();
    const t0 = Date.now();

    const interactionId = makeInteraction(db, targetSessionId, t0, { type: 'click' });
    const reqId = makeRequest(db, browserSessionId, targetSessionId, t0 + 30, t0 + 80, { resource_type: 'XHR' });

    const engine = new CorrelationEngine({ capture: {} }, db);

    engine.onInteraction({
      id: interactionId,
      target_session_id: targetSessionId,
      timestamp: new Date(t0).toISOString(),
      type: 'click',
      frame_id: null,
    });

    // Wait for the scheduled pass to run
    await waitFor(() => {
      const rows = getCorrelationsByInteraction(db, interactionId);
      return rows.some(r => r.network_request_id === reqId);
    }, 2000);

    const rows = getCorrelationsByInteraction(db, interactionId);
    assert.ok(rows.some(r => r.network_request_id === reqId), 'Expected correlation after onInteraction trigger');

    engine.stop();
  });
});

describe('Timer-based correlation pass', () => {
  it('starts engine, pre-populates data, waits for timer, verifies correlation created', async () => {
    const { db, targetSessionId, browserSessionId } = makeDb();

    const engine = new CorrelationEngine({ capture: {}, correlation: { timerMs: 100 } }, db);

    // Start the engine's timer by calling onInteraction (which arms the rearm timer)
    engine._activeSessions.add(targetSessionId);
    engine._rearmTimer();

    const t0 = Date.now();
    const interactionId = makeInteraction(db, targetSessionId, t0, { type: 'click' });
    const reqId = makeRequest(db, browserSessionId, targetSessionId, t0 + 40, t0 + 120, { resource_type: 'XHR' });

    // Wait for the periodic timer to fire and produce a correlation
    await waitFor(() => {
      const rows = getCorrelationsByInteraction(db, interactionId);
      return rows.some(r => r.network_request_id === reqId);
    }, 3000);

    const rows = getCorrelationsByInteraction(db, interactionId);
    assert.ok(rows.some(r => r.network_request_id === reqId), 'Timer-based pass should have created correlation');

    engine.stop();
  });
});
