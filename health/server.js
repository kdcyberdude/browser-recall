import { createServer } from 'node:http';

const START_TIME = Date.now();

/**
 * Prometheus metric descriptors — used for /metrics output.
 * Order matters: each entry becomes two lines (HELP + TYPE + value).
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

/**
 * Start the health / metrics HTTP server.
 *
 * @param {{ port: number }} config  - health config block
 * @param {() => object} getMetrics  - callback that returns a metrics snapshot object
 * @returns {{ server: import('node:http').Server, close: () => Promise<void> }}
 */
export function startHealthServer(config, getMetrics = () => ({})) {
  const port = config?.port ?? 7331;

  const server = createServer((req, res) => {
    const url = new URL(req.url, `http://localhost:${port}`);

    if (req.method === 'GET' && url.pathname === '/health') {
      const uptimeSeconds = (Date.now() - START_TIME) / 1000;
      const memoryMb = process.memoryUsage().heapUsed / 1024 / 1024;
      const payload = JSON.stringify({
        status: 'ok',
        uptime_seconds: Math.round(uptimeSeconds * 100) / 100,
        memory_mb: Math.round(memoryMb * 100) / 100,
        timestamp: new Date().toISOString(),
        metrics: getMetrics(),
      });
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      });
      res.end(payload);
      return;
    }

    if (req.method === 'GET' && url.pathname === '/metrics') {
      const metrics = getMetrics();
      const lines = [];

      for (const [key, value] of Object.entries(metrics)) {
        const descriptor = METRIC_DESCRIPTORS[key];
        if (descriptor) {
          lines.push(`# HELP recall_${key} ${descriptor.help}`);
          lines.push(`# TYPE recall_${key} ${descriptor.type}`);
        } else {
          lines.push(`# TYPE recall_${key} gauge`);
        }
        lines.push(`recall_${key} ${value}`);
      }

      // Always emit uptime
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

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });

  server.listen(port);

  function close() {
    return new Promise((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }

  return { server, close };
}
