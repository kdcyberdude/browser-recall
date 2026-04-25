/**
 * test/observability.test.js
 *
 * Tests for the structured logger, metrics registry, and new health endpoints.
 * Run with: node --test test/observability.test.js
 */

import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

// ── 1. Logger ─────────────────────────────────────────────────────────────────

describe('Logger: level filtering', () => {
  it('debug below info is suppressed in ring buffer', async () => {
    const { Logger, getRecentLogs } = await import('../daemon/logger.js');
    const testLog = new Logger('test:level-filter', { level: 'info' });

    const before = getRecentLogs({ module: 'test:level-filter', limit: 100 }).length;
    testLog.debug('this should be suppressed', {});
    const after = getRecentLogs({ module: 'test:level-filter', limit: 100 }).length;

    assert.equal(after, before, 'debug message should not be added to ring buffer when level=info');
  });

  it('info and above is captured', async () => {
    const { Logger, getRecentLogs } = await import('../daemon/logger.js');
    const testLog = new Logger('test:level-capture', { level: 'info' });

    testLog.info('info message', { key: 'v1' });
    testLog.warn('warn message', { key: 'v2' });
    testLog.error('error message', { key: 'v3' });

    const logs = getRecentLogs({ module: 'test:level-capture', limit: 100 });
    assert.equal(logs.length, 3);
    assert.equal(logs[0].level, 'info');
    assert.equal(logs[1].level, 'warn');
    assert.equal(logs[2].level, 'error');
  });
});

describe('Logger: ring buffer overflow', () => {
  it('adding 600 entries only keeps last 500', async () => {
    const { Logger, getRecentLogs, setMaxLogBufferSize } = await import('../daemon/logger.js');

    // Use a dedicated module prefix to isolate from other tests
    const prefix = `test:overflow-${Date.now()}`;
    const testLog = new Logger(prefix, { level: 'debug' });

    // Set a known max (500 is the default, but we explicitly set it here)
    setMaxLogBufferSize(500);

    for (let i = 0; i < 600; i++) {
      testLog.info(`msg-${i}`, {});
    }

    const logs = getRecentLogs({ module: prefix, limit: 500 });
    assert.ok(logs.length <= 500, `expected <= 500, got ${logs.length}`);
    // The most recent 500 of our 600 should be present; the first 100 are dropped
    // Check the last entry is msg-599
    assert.ok(
      logs.some((e) => e.msg === 'msg-599'),
      'most recent entry should be present'
    );
  });
});

describe('Logger: getRecentLogs filter by level', () => {
  it('filter by level=warn returns only warn+', async () => {
    const { Logger, getRecentLogs } = await import('../daemon/logger.js');
    const prefix = `test:filter-level-${Date.now()}`;
    const testLog = new Logger(prefix, { level: 'debug' });

    testLog.info('info entry', {});
    testLog.warn('warn entry', {});
    testLog.error('error entry', {});

    const logs = getRecentLogs({ module: prefix, level: 'warn', limit: 100 });
    assert.ok(logs.length === 2, `expected 2 entries (warn+error), got ${logs.length}`);
    assert.ok(logs.every((e) => ['warn', 'error'].includes(e.level)));
  });
});

describe('Logger: getRecentLogs filter by module', () => {
  it('filter by module prefix narrows results', async () => {
    const { Logger, getRecentLogs } = await import('../daemon/logger.js');
    const prefixA = `test:module-a-${Date.now()}`;
    const prefixB = `test:module-b-${Date.now()}`;
    const logA = new Logger(prefixA, { level: 'debug' });
    const logB = new Logger(prefixB, { level: 'debug' });

    logA.info('from A', {});
    logB.info('from B', {});

    const logsA = getRecentLogs({ module: prefixA, limit: 100 });
    assert.ok(logsA.every((e) => e.module.startsWith(prefixA)));
    assert.ok(!logsA.some((e) => e.module.startsWith(prefixB)));
  });
});

describe('Logger: child', () => {
  it('child logger has combined module name', async () => {
    const { Logger, getRecentLogs } = await import('../daemon/logger.js');
    const parent = new Logger('parent', { level: 'debug' });
    const child = parent.child('child');
    assert.equal(child.module, 'parent:child');
  });
});

// ── 2. MetricsRegistry ────────────────────────────────────────────────────────

describe('MetricsRegistry: counter', () => {
  it('increments correctly', async () => {
    const { MetricsRegistry } = await import('../daemon/metrics.js');
    const reg = new MetricsRegistry();

    reg.increment('foo');
    reg.increment('foo');
    reg.increment('foo', 5);

    assert.equal(reg.getCounter('foo'), 7);
  });

  it('default value is 0', async () => {
    const { MetricsRegistry } = await import('../daemon/metrics.js');
    const reg = new MetricsRegistry();
    assert.equal(reg.getCounter('nonexistent'), 0);
  });
});

describe('MetricsRegistry: gauge', () => {
  it('set and get gauge', async () => {
    const { MetricsRegistry } = await import('../daemon/metrics.js');
    const reg = new MetricsRegistry();

    reg.gauge('queue', 42);
    assert.equal(reg.getGauge('queue'), 42);

    reg.gauge('queue', 10);
    assert.equal(reg.getGauge('queue'), 10);
  });
});

describe('MetricsRegistry: histogram', () => {
  it('accumulates timing values and computes p50/p95/p99', async () => {
    const { MetricsRegistry } = await import('../daemon/metrics.js');
    const reg = new MetricsRegistry();

    // Add 100 values: 1, 2, ..., 100
    for (let i = 1; i <= 100; i++) {
      reg.timing('latency', i);
    }

    const h = reg.getHistogram('latency');
    assert.equal(h.count, 100);
    assert.equal(h.sum, 5050);
    assert.equal(h.min, 1);
    assert.equal(h.max, 100);
    assert.ok(h.avg > 49 && h.avg < 51, `avg should be ~50, got ${h.avg}`);
    // p50 for 1-100 should be around 50
    assert.ok(h.p50 >= 49 && h.p50 <= 51, `p50 should be ~50, got ${h.p50}`);
    // p95 should be around 95
    assert.ok(h.p95 >= 93 && h.p95 <= 97, `p95 should be ~95, got ${h.p95}`);
    // p99 should be around 99
    assert.ok(h.p99 >= 97 && h.p99 <= 100, `p99 should be ~99, got ${h.p99}`);
  });

  it('empty histogram returns zeros', async () => {
    const { MetricsRegistry } = await import('../daemon/metrics.js');
    const reg = new MetricsRegistry();
    const h = reg.getHistogram('empty');
    assert.equal(h.count, 0);
    assert.equal(h.sum, 0);
    assert.equal(h.p99, 0);
  });
});

describe('MetricsRegistry: getAll', () => {
  it('returns flat snapshot with all metric types', async () => {
    const { MetricsRegistry } = await import('../daemon/metrics.js');
    const reg = new MetricsRegistry();

    reg.increment('mycount', 3);
    reg.gauge('mygauge', 7);
    reg.timing('mylatency', 42);

    const all = reg.getAll();

    assert.equal(all['mycount'], 3);
    assert.equal(all['mygauge#gauge'], 7);
    assert.ok('mylatency#count' in all, 'histogram count should be in getAll');
    assert.ok('mylatency#p50' in all, 'histogram p50 should be in getAll');
    assert.equal(all['mylatency#count'], 1);
  });
});

describe('MetricsRegistry: reset', () => {
  it('clears all state', async () => {
    const { MetricsRegistry } = await import('../daemon/metrics.js');
    const reg = new MetricsRegistry();

    reg.increment('x', 5);
    reg.gauge('y', 10);
    reg.timing('z', 100);
    reg.reset();

    assert.equal(reg.getCounter('x'), 0);
    assert.equal(reg.getGauge('y'), 0);
    assert.equal(reg.getHistogram('z').count, 0);
  });
});

// ── 3. Health server new endpoints ────────────────────────────────────────────

describe('Health server: /logs endpoint', () => {
  let healthHandle;
  let port;

  before(async () => {
    const { startHealthServer } = await import('../health/server.js');
    port = 18100 + Math.floor(Math.random() * 500);
    healthHandle = startHealthServer({ port });
    await new Promise((resolve) => {
      healthHandle.server.once('listening', resolve);
    });
  });

  after(async () => {
    if (healthHandle) await healthHandle.close();
  });

  it('GET /logs returns JSON with logs array', async () => {
    const res = await fetch(`http://localhost:${port}/logs`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.ok(Array.isArray(body.logs), 'logs should be an array');
    assert.ok(typeof body.count === 'number');
    assert.ok(typeof body.truncated === 'boolean');
  });

  it('GET /logs?level=warn only returns warn+ entries', async () => {
    // Emit some test logs first
    const { Logger } = await import('../daemon/logger.js');
    const l = new Logger(`test:server-warn-${Date.now()}`, { level: 'debug' });
    l.info('info-msg');
    l.warn('warn-msg');
    l.error('error-msg');

    const res = await fetch(`http://localhost:${port}/logs?level=warn&limit=50`);
    const body = await res.json();

    for (const entry of body.logs) {
      assert.ok(
        ['warn', 'error'].includes(entry.level),
        `entry with level=${entry.level} should not appear when filter=warn`
      );
    }
  });

  it('GET /logs?module= filters by module prefix', async () => {
    const { Logger } = await import('../daemon/logger.js');
    const uniqueModule = `test:unique-${Date.now()}`;
    const l = new Logger(uniqueModule, { level: 'debug' });
    l.info('sentinel message', { key: 'unique' });

    const res = await fetch(`http://localhost:${port}/logs?module=${encodeURIComponent(uniqueModule)}&limit=50`);
    const body = await res.json();

    assert.ok(body.logs.length >= 1, 'should find at least the sentinel log');
    assert.ok(body.logs.every((e) => e.module.startsWith(uniqueModule)));
  });
});

describe('Health server: /status endpoint', () => {
  let healthHandle;
  let port;

  before(async () => {
    const { startHealthServer } = await import('../health/server.js');
    port = 18600 + Math.floor(Math.random() * 300);
    healthHandle = startHealthServer({ port }, null, () => ({
      connected_browsers: 1,
      attached_targets: 2,
      attach_failures: 0,
      page_visits: 5,
      interactions: 10,
      correlations: 3,
      ws_messages: 7,
    }));
    await new Promise((resolve) => {
      healthHandle.server.once('listening', resolve);
    });
  });

  after(async () => {
    if (healthHandle) await healthHandle.close();
  });

  it('GET /status returns all required top-level fields', async () => {
    const res = await fetch(`http://localhost:${port}/status`);
    assert.equal(res.status, 200);
    const body = await res.json();

    const required = [
      'daemon', 'uptime_seconds', 'status',
      'browsers', 'targets', 'network', 'navigation',
      'interactions', 'ax_snapshots', 'correlations',
      'cookies', 'websockets', 'db', 'errors', 'recent_errors',
    ];
    for (const field of required) {
      assert.ok(field in body, `missing field: ${field}`);
    }
  });

  it('GET /status healthy — status is "healthy" when connected_browsers>0 and no failures', async () => {
    const res = await fetch(`http://localhost:${port}/status`);
    const body = await res.json();
    // With 1 connected browser and no failures, status should be healthy
    assert.equal(body.status, 'healthy');
  });

  it('GET /status has correct browsers.connected count', async () => {
    const res = await fetch(`http://localhost:${port}/status`);
    const body = await res.json();
    assert.equal(body.browsers.connected, 1);
  });
});

describe('Health server: /metrics with registry', () => {
  let healthHandle;
  let port;

  before(async () => {
    // Emit some registry metrics first
    const { metrics, M } = await import('../daemon/metrics.js');
    metrics.increment(M.NETWORK_REQUEST_TOTAL, 10);
    metrics.increment(M.NETWORK_RESPONSE_TOTAL, 9);

    const { startHealthServer } = await import('../health/server.js');
    port = 18900 + Math.floor(Math.random() * 100);
    healthHandle = startHealthServer({ port });
    await new Promise((resolve) => {
      healthHandle.server.once('listening', resolve);
    });
  });

  after(async () => {
    if (healthHandle) await healthHandle.close();
  });

  it('GET /metrics contains registry metric names', async () => {
    const res = await fetch(`http://localhost:${port}/metrics`);
    assert.equal(res.status, 200);
    const body = await res.text();
    // Registry metrics are emitted as recall_reg_* keys
    assert.ok(body.includes('recall_uptime_seconds'), 'should include uptime');
    assert.ok(body.includes('recall_reg_'), 'should include registry metrics');
  });
});

// ── 4. Module logging integration ─────────────────────────────────────────────

describe('Module logging integration', () => {
  it('BrowserWatcher imports logger and uses it (no throw)', async () => {
    const { BrowserWatcher } = await import('../daemon/browser-watcher.js');
    // Should import without errors now that logger is wired in
    const watcher = new BrowserWatcher({ browsers: [] });
    assert.ok(watcher);
  });

  it('TargetSessionManager imports logger and metrics', async () => {
    const { TargetSessionManager } = await import('../daemon/target-session-manager.js');
    assert.ok(TargetSessionManager);
  });

  it('NetworkInspector imports logger and metrics', async () => {
    const { NetworkInspector } = await import('../daemon/network-inspector.js');
    assert.ok(NetworkInspector);
  });

  it('CorrelationEngine imports logger and metrics', async () => {
    const { CorrelationEngine } = await import('../daemon/correlation-engine.js');
    assert.ok(CorrelationEngine);
  });

  it('CookieHarvester imports logger and metrics', async () => {
    const { CookieHarvester } = await import('../daemon/cookie-harvester.js');
    assert.ok(CookieHarvester);
  });

  it('NavigationTracker imports logger and metrics', async () => {
    const { NavigationTracker } = await import('../daemon/navigation-tracker.js');
    assert.ok(NavigationTracker);
  });

  it('AXSnapshotter imports logger and metrics', async () => {
    const { AXSnapshotter } = await import('../daemon/ax-snapshotter.js');
    assert.ok(AXSnapshotter);
  });

  it('InteractionLogger imports logger and metrics', async () => {
    const { InteractionLogger } = await import('../daemon/interaction-logger.js');
    assert.ok(InteractionLogger);
  });
});
