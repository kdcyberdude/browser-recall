import { createServer } from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { getRecentLogs } from '../daemon/logger.js';
import { metrics } from '../daemon/metrics.js';

const START_TIME = Date.now();
const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * Prometheus metric descriptors — used for /metrics output (legacy flat keys).
 */
const METRIC_DESCRIPTORS = {
  connected_browsers:   { help: 'Currently connected browsers',           type: 'gauge' },
  attached_targets:     { help: 'Currently attached CDP targets',          type: 'gauge' },
  attach_failures:      { help: 'Total CDP target attach failures',        type: 'counter' },
  network_requests:     { help: 'Total network requests captured',         type: 'counter' },
  network_responses:    { help: 'Total network responses captured',        type: 'counter' },
  body_success_rate:    { help: 'Response body capture success rate',      type: 'gauge' },
  filtered_requests:    { help: 'Total requests filtered out',             type: 'counter' },
  page_visits:          { help: 'Total page visits recorded',              type: 'counter' },
  ax_snapshots:         { help: 'Total accessibility snapshots captured',  type: 'counter' },
  ax_debounce_skips:    { help: 'Total AX snapshot debounce skips',        type: 'counter' },
  interactions:         { help: 'Total user interactions captured',        type: 'counter' },
  correlations:         { help: 'Total correlations computed',             type: 'counter' },
  cookie_snapshots:     { help: 'Total cookie snapshots taken',            type: 'counter' },
  ws_sessions:          { help: 'Total WebSocket sessions seen',           type: 'counter' },
  ws_messages:          { help: 'Total WebSocket messages captured',       type: 'counter' },
  db_write_queue_depth: { help: 'Current DB write queue depth',            type: 'gauge' },
};

/** Prometheus-safe name for registry keys (dots → underscores). */
function regMetricKey(key) {
  return String(key).replace(/[^a-zA-Z0-9]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '');
}

/**
 * Build /status JSON from the flat metrics snapshot returned by the daemon.
 * @param {Record<string, unknown>} m
 */
function buildStatus(m) {
  const uptime = (Date.now() - START_TIME) / 1000;
  const connected = Number(m.connected_browsers ?? 0);
  const attachFailures = Number(m.attach_failures ?? 0);
  const bodyRate = m.body_success_rate != null ? parseFloat(String(m.body_success_rate)) : 1;
  const dbErrors = Number(m.db_write_errors ?? 0);

  let status = 'healthy';
  if (connected === 0 && uptime > 30) status = 'error';
  else if (attachFailures > 0 || bodyRate < 0.8 || dbErrors > 0) status = 'degraded';

  const recentErrors = getRecentLogs({ level: 'error', limit: 20 }).map((e) => ({
    ts: e.ts,
    module: e.module,
    msg: e.msg,
    ...Object.fromEntries(Object.entries(e).filter(([k]) => !['ts', 'level', 'module', 'msg'].includes(k))),
  }));

  return {
    daemon: 'recall',
    version: '0.1.0',
    uptime_seconds: Math.round(uptime * 100) / 100,
    status,
    browsers: {
      connected,
      total_sessions: connected,
    },
    targets: {
      attached: Number(m.attached_targets ?? 0),
      failed: attachFailures,
    },
    network: {
      requests_captured: Number(m.network_requests ?? 0),
      responses_captured: Number(m.network_responses ?? 0),
      body_success_rate: m.body_success_rate != null ? `${(bodyRate * 100).toFixed(1)}%` : 'n/a',
      filtered: Number(m.filtered_requests ?? 0),
      errors: Number(m.network_errors ?? 0),
    },
    navigation: {
      page_visits: Number(m.page_visits ?? 0),
      full_navigations: Number(m.navigation_full ?? 0),
      spa_navigations: Number(m.navigation_spa ?? 0),
    },
    interactions: {
      total: Number(m.interactions ?? 0),
      clicks: Number(m.interaction_clicks ?? 0),
      fills: Number(m.interaction_fills ?? 0),
      keypresses: Number(m.interaction_keypresses ?? 0),
    },
    ax_snapshots: {
      total: Number(m.ax_snapshots ?? 0),
      debounced: Number(m.ax_debounce_skips ?? 0),
      deduplicated: Number(m.ax_deduplicated ?? 0),
      avg_node_count: Number(m.ax_avg_node_count ?? 0),
    },
    correlations: {
      total: Number(m.correlations ?? 0),
      interaction_to_request: Number(m.correlation_interaction_request ?? 0),
      request_to_state_change: Number(m.correlation_request_state ?? 0),
      direct_interaction_to_state: Number(m.correlation_interaction_state ?? 0),
    },
    cookies: {
      snapshots: Number(m.cookie_snapshots ?? 0),
      total_cookies_seen: Number(m.cookie_count_total ?? 0),
    },
    websockets: {
      sessions: Number(m.ws_sessions ?? 0),
      messages: Number(m.ws_messages ?? 0),
      messages_truncated: Number(m.ws_messages_truncated ?? 0),
    },
    db: {
      write_total: Number(m.db_write_total ?? 0),
      write_errors: dbErrors,
      write_queue_depth: Number(m.db_write_queue_depth ?? 0),
      avg_write_ms: Number(m.db_avg_write_ms ?? 0),
    },
    errors: {
      cdp_timeouts: Number(m.error_cdp_timeouts ?? 0),
      unhandled_exceptions: Number(m.error_unhandled_exception ?? 0),
      unhandled_rejections: Number(m.error_unhandled_rejection ?? 0),
    },
    recent_errors: recentErrors,
  };
}

/**
 * Start the health / metrics HTTP server.
 *
 * @param {{ port: number }} config  - health config block
 * @param {() => import('better-sqlite3').Database} getDb  - returns the live SQLite DB
 * @param {() => object} getMetrics  - callback that returns a metrics snapshot object
 * @returns {{ server: import('node:http').Server, close: () => Promise<void> }}
 */
export function startHealthServer(config, getDb = () => null, getMetrics = () => ({})) {
  const port = config?.port ?? 7331;

  const server = createServer((req, res) => {
    const url = new URL(req.url, `http://localhost:${port}`);

    if (req.method === 'GET' && url.pathname === '/health') {
      const uptimeSeconds = (Date.now() - START_TIME) / 1000;
      const memoryMb = process.memoryUsage().heapUsed / 1024 / 1024;
      let snap = {};
      try {
        snap = getMetrics() ?? {};
      } catch (err) {
        snap = { metrics_error: String(err?.message ?? err) };
      }
      const payload = JSON.stringify({
        status: 'ok',
        uptime_seconds: Math.round(uptimeSeconds * 100) / 100,
        memory_mb: Math.round(memoryMb * 100) / 100,
        timestamp: new Date().toISOString(),
        metrics: snap,
      });
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      });
      res.end(payload);
      return;
    }

    if (req.method === 'GET' && url.pathname === '/logs') {
      const level = url.searchParams.get('level') ?? undefined;
      const modulePfx = url.searchParams.get('module') ?? undefined;
      const limit = Math.min(500, Math.max(1, parseInt(url.searchParams.get('limit') ?? '100', 10) || 100));
      const logs = getRecentLogs({ level, module: modulePfx, limit });
      const payload = JSON.stringify({
        logs,
        count: logs.length,
        truncated: logs.length >= limit,
      });
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      });
      res.end(payload);
      return;
    }

    if (req.method === 'GET' && url.pathname === '/status') {
      let snap = {};
      try {
        snap = getMetrics() ?? {};
      } catch (err) {
        snap = { metrics_error: String(err?.message ?? err) };
      }
      const body = JSON.stringify(buildStatus(snap));
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      });
      res.end(body);
      return;
    }

    if (req.method === 'GET' && url.pathname === '/metrics') {
      let snap = {};
      try {
        snap = getMetrics() ?? {};
      } catch {
        snap = {};
      }
      const lines = [];

      for (const [key, value] of Object.entries(snap)) {
        if (value === null || value === undefined) continue;
        const descriptor = METRIC_DESCRIPTORS[key];
        if (descriptor) {
          lines.push(`# HELP recall_${key} ${descriptor.help}`);
          lines.push(`# TYPE recall_${key} ${descriptor.type}`);
        } else {
          lines.push(`# TYPE recall_${key} gauge`);
        }
        lines.push(`recall_${key} ${value}`);
      }

      // Registry metrics (daemon/metrics.js singleton)
      const reg = metrics.getAll();
      for (const [key, value] of Object.entries(reg)) {
        if (value === null || value === undefined || Number.isNaN(value)) continue;
        const safe = regMetricKey(key);
        lines.push(`# TYPE recall_reg_${safe} gauge`);
        lines.push(`recall_reg_${safe} ${value}`);
      }

      lines.push('# HELP recall_uptime_seconds Process uptime in seconds');
      lines.push('# TYPE recall_uptime_seconds gauge');
      lines.push(`recall_uptime_seconds ${(Date.now() - START_TIME) / 1000}`);

      const body = lines.join('\n') + '\n';
      res.writeHead(200, {
        'Content-Type': 'text/plain; version=0.0.4',
        'Content-Length': Buffer.byteLength(body),
      });
      res.end(body);
      return;
    }

    // ── Observability API ─────────────────────────────────────────────────────
    if (req.method === 'GET' && url.pathname === '/api/events') {
      const db = getDb();
      if (!db) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'db not ready' }));
        return;
      }

      const since   = url.searchParams.get('since') ?? null;   // ISO timestamp
      const limit   = Math.min(500, Math.max(1, parseInt(url.searchParams.get('limit') ?? '200', 10) || 200));
      const types   = (url.searchParams.get('types') ?? '').split(',').filter(Boolean);

      // Build unified timeline events from relevant tables
      const events = [];

      function addRows(rows) { events.push(...rows); }

      const whereTs = since ? `AND timestamp >= '${since.replace(/'/g, '')}'` : '';
      const wherePv = since ? `AND started_at >= '${since.replace(/'/g, '')}'` : '';
      const whereNr = since ? `AND started_at >= '${since.replace(/'/g, '')}'` : '';

      const allTypes = types.length === 0;

      if (allTypes || types.includes('navigation')) {
        const rows = db.prepare(`
          SELECT 'navigation' AS kind, id, started_at AS ts,
                 url, navigation_type, domain, title
          FROM page_visits
          WHERE 1=1 ${wherePv}
          ORDER BY started_at DESC LIMIT ?
        `).all(limit);
        addRows(rows);
      }

      if (allTypes || types.includes('network')) {
        const rows = db.prepare(`
          SELECT 'network' AS kind, nr.id, nr.started_at AS ts,
                 nr.url, nr.method, nr.status, nr.resource_type, nr.initiator_type,
                 resp.status_code, resp.mime_type, resp.duration_ms, resp.body_size_bytes,
                 resp.capture_success
          FROM network_requests nr
          LEFT JOIN network_responses resp ON resp.network_request_id = nr.id
          WHERE 1=1 ${whereNr}
          ORDER BY nr.started_at DESC LIMIT ?
        `).all(limit);
        addRows(rows);
      }

      if (allTypes || types.includes('interaction')) {
        const rows = db.prepare(`
          SELECT 'interaction' AS kind, id, timestamp AS ts,
                 type, element_role, element_tag, element_text, element_href,
                 field_label, field_type, key, x, y
          FROM interactions
          WHERE 1=1 ${whereTs}
          ORDER BY timestamp DESC LIMIT ?
        `).all(limit);
        addRows(rows);
      }

      if (allTypes || types.includes('ax_snapshot')) {
        const rows = db.prepare(`
          SELECT 'ax_snapshot' AS kind, id, captured_at AS ts,
                 trigger, node_count, snapshot_hash
          FROM ax_snapshots
          WHERE 1=1 ${since ? `AND captured_at >= '${since.replace(/'/g,'')}'` : ''}
          ORDER BY captured_at DESC LIMIT ?
        `).all(limit);
        addRows(rows);
      }

      if (allTypes || types.includes('cookie_snapshot')) {
        const rows = db.prepare(`
          SELECT 'cookie_snapshot' AS kind, id, captured_at AS ts,
                 trigger, cookie_count
          FROM cookie_snapshots
          WHERE 1=1 ${since ? `AND captured_at >= '${since.replace(/'/g,'')}'` : ''}
          ORDER BY captured_at DESC LIMIT ?
        `).all(limit);
        addRows(rows);
      }

      // Sort all merged events newest-first
      events.sort((a, b) => (b.ts ?? '').localeCompare(a.ts ?? ''));
      const sliced = events.slice(0, limit);

      const payload = JSON.stringify({ events: sliced, count: sliced.length });
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
        'Content-Length': Buffer.byteLength(payload),
      });
      res.end(payload);
      return;
    }

    // ── Single event detail ────────────────────────────────────────────────────
    const detailMatch = url.pathname.match(/^\/api\/event\/(network|interaction|navigation|ax_snapshot|cookie_snapshot)\/(\d+)$/);
    if (req.method === 'GET' && detailMatch) {
      const db = getDb();
      if (!db) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'db not ready' }));
        return;
      }
      const [, type, rawId] = detailMatch;
      const id = parseInt(rawId, 10);
      let detail = null;

      if (type === 'network') {
        const req2 = db.prepare('SELECT * FROM network_requests WHERE id = ?').get(id);
        if (req2) {
          const resp = db.prepare('SELECT * FROM network_responses WHERE network_request_id = ?').get(id);
          detail = { request: req2, response: resp ?? null };
        }
      } else if (type === 'interaction') {
        detail = db.prepare('SELECT * FROM interactions WHERE id = ?').get(id) ?? null;
      } else if (type === 'navigation') {
        detail = db.prepare('SELECT * FROM page_visits WHERE id = ?').get(id) ?? null;
      } else if (type === 'ax_snapshot') {
        detail = db.prepare('SELECT * FROM ax_snapshots WHERE id = ?').get(id) ?? null;
      } else if (type === 'cookie_snapshot') {
        const snap = db.prepare('SELECT * FROM cookie_snapshots WHERE id = ?').get(id);
        if (snap) {
          const cookies = db.prepare('SELECT * FROM cookies WHERE snapshot_id = ?').all(id);
          detail = { snapshot: snap, cookies };
        }
      }

      if (!detail) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'not found' }));
        return;
      }
      const payload = JSON.stringify(detail);
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
        'Content-Length': Buffer.byteLength(payload),
      });
      res.end(payload);
      return;
    }

    // ── Dashboard UI ──────────────────────────────────────────────────────────
    if (req.method === 'GET' && (url.pathname === '/ui' || url.pathname === '/ui/')) {
      const uiPath = join(__dirname, 'ui.html');
      if (existsSync(uiPath)) {
        const body = readFileSync(uiPath);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': body.length,
        });
        res.end(body);
      } else {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('UI not found');
      }
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });

  server.listen(port);

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`[recall:health] port ${port} already in use — health server disabled`);
    } else {
      console.error(`[recall:health] server error:`, err.message);
    }
  });

  function close() {
    return new Promise((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }

  return { server, close };
}
