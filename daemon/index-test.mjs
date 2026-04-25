/**
 * Test entry point for the daemon.
 * Reads config from RECALL_TEST_CONFIG env var (JSON string) or /tmp/recall-test-config.json.
 * Falls back to defaults.json + env var overrides.
 */
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import { readFileSync, existsSync } from 'node:fs';

const require = createRequire(import.meta.url);
const defaultConfig = require('../config/defaults.json');

const __dirname = dirname(fileURLToPath(import.meta.url));

// Load test config override if provided
let overrideConfig = {};
const configFilePath = process.env.RECALL_TEST_CONFIG ?? '/tmp/recall-test-config.json';
if (configFilePath && existsSync(configFilePath)) {
  try {
    overrideConfig = JSON.parse(readFileSync(configFilePath, 'utf8'));
    console.log('[recall-test] loaded config from', configFilePath);
  } catch (err) {
    console.error('[recall-test] failed to parse config file:', err.message);
  }
}

const { resolveBisectCaptureMode, isFullCapture } = await import('./bisect-capture.js');

const _mergedCapture = {
  ...defaultConfig.capture,
  ...(overrideConfig.capture ?? {}),
};
const bisectCapture = resolveBisectCaptureMode({
  ...defaultConfig,
  ...overrideConfig,
  capture: _mergedCapture,
});

const config = {
  ...defaultConfig,
  ...overrideConfig,
  storage: {
    ...defaultConfig.storage,
    ...(overrideConfig.storage ?? {}),
    dbPath: process.env.RECALL_DB_PATH ?? overrideConfig.storage?.dbPath ?? defaultConfig.storage.dbPath,
  },
  health: {
    ...defaultConfig.health,
    ...(overrideConfig.health ?? {}),
    port: process.env.RECALL_HEALTH_PORT
      ? parseInt(process.env.RECALL_HEALTH_PORT, 10)
      : (overrideConfig.health?.port ?? defaultConfig.health.port),
  },
  capture: {
    ..._mergedCapture,
    bisectCapture,
  },
  browsers: overrideConfig.browsers ?? defaultConfig.browsers,
};

// Make config available as a global for debugging
console.log('[recall-test] config.browsers:', JSON.stringify(config.browsers));
console.log('[recall-test] db:', config.storage.dbPath);
console.log('[recall-test] health port:', config.health.port);

// --- Storage ---
const { getDb, getDbWriteQueueDepth } = await import('../storage/db.js');
const db = getDb(config.storage.dbPath);

// --- Browser session tracking (in-memory, keyed by browserName) ---
const activeSessions = new Map();

// --- DB writers ---
const { insertBrowserSession, updateBrowserSessionEnd } = await import(
  '../storage/writers/browser-sessions.js'
);

// --- Health server ---
const { startHealthServer } = await import('../health/server.js');
const { BrowserWatcher } = await import('./browser-watcher.js');

const browserWatcher = new BrowserWatcher(config);

// --- Daemon modules ---
const { TargetSessionManager } = await import('./target-session-manager.js');
const { NetworkInspector } = await import('./network-inspector.js');
const { AXSnapshotter: AxSnapshotter } = await import('./ax-snapshotter.js');
const { InteractionLogger } = await import('./interaction-logger.js');
const { CookieHarvester } = await import('./cookie-harvester.js');
const { CorrelationEngine } = await import('./correlation-engine.js');
const { NavigationTracker } = await import('./navigation-tracker.js');

const targetSessionManager = new TargetSessionManager(config, db);
const tabRecorder = null; // not used yet
const networkInspector = new NetworkInspector(config, db);
const axSnapshotter = new AxSnapshotter(config, db);
const interactionLogger = new InteractionLogger(config, db);
const cookieHarvester = new CookieHarvester(config, db);
const correlationEngine = new CorrelationEngine(config, db);
const navigationTracker = new NavigationTracker(config, db);

networkInspector.setNavigationTracker(navigationTracker);
networkInspector.setCorrelationEngine(correlationEngine);
axSnapshotter.setCorrelationEngine(correlationEngine);
interactionLogger.setCorrelationEngine(correlationEngine);
networkInspector.setCookieHarvester(cookieHarvester);

const { server, close: closeHealthServer } = startHealthServer(
  config.health,
  () => ({
    connected_browsers: browserWatcher.connectedCount,
    attached_targets: targetSessionManager.attachedTargetCount,
    attach_failures: targetSessionManager.attachFailureCount,
    network_requests: networkInspector.requestCount,
    network_responses: networkInspector.responseCount,
    body_success_rate: networkInspector.requestCount > 0
      ? (networkInspector.bodySuccessCount / networkInspector.requestCount).toFixed(3)
      : null,
    filtered_requests: networkInspector.filteredCount,
    js_fallback_requests: networkInspector.jsFallbackRequestCount,
    ws_sessions: networkInspector.wsSessionCount,
    ws_messages: networkInspector.wsMessageCount,
    page_visits: navigationTracker.pageVisitCount,
    ax_snapshots: axSnapshotter.snapshotCount,
    ax_debounce_skips: axSnapshotter.debounceSkipCount,
    interactions: interactionLogger.interactionCount,
    correlations: correlationEngine.correlationCount,
    cookie_snapshots: cookieHarvester.snapshotCount,
    db_write_queue_depth: getDbWriteQueueDepth(),
  })
);
server.once('listening', () => {
  const addr = server.address();
  console.log(`[recall] health server listening on http://localhost:${addr.port}`);
});

browserWatcher.on('browser-connected', ({ browserName, wsUrl, userDataDir, ws }) => {
  console.log(`[recall] browser-connected: ${browserName} @ ${wsUrl}`);
  try {
    const sessionId = insertBrowserSession(db, {
      browser_name: browserName,
      user_data_dir: userDataDir ?? '',
      started_at: new Date().toISOString(),
      websocket_url_hash: wsUrl,
    });
    activeSessions.set(browserName, { sessionId });
    console.log(`[recall] browser_session #${sessionId} opened for ${browserName}`);

    targetSessionManager.attachToBrowser({ browserName, ws, browserSessionId: sessionId });

    if (isFullCapture(bisectCapture)) {
      setImmediate(() => {
        const cdpClient = targetSessionManager.getBrowserCdpClient(browserName);
        if (cdpClient) {
          cookieHarvester.attachToBrowser({ browserName, browserSessionId: sessionId, cdpClient });
        }
      });
    }
  } catch (err) {
    console.error(`[recall] failed to record browser session:`, err);
  }
});

browserWatcher.on('browser-disconnected', ({ browserName, reason }) => {
  console.log(`[recall] browser-disconnected: ${browserName} (${reason})`);
  targetSessionManager.detachFromBrowser(browserName);
  if (isFullCapture(bisectCapture)) {
    cookieHarvester.detachFromBrowser(browserName);
  }
  const entry = activeSessions.get(browserName);
  if (entry) {
    try {
      updateBrowserSessionEnd(db, entry.sessionId, new Date().toISOString());
      console.log(`[recall] browser_session #${entry.sessionId} closed for ${browserName}`);
    } catch (err) {
      console.error(`[recall] failed to update browser session:`, err);
    }
    activeSessions.delete(browserName);
  }
});

browserWatcher.on('browser-error', ({ browserName, error }) => {
  console.error(`[recall] browser-error: ${browserName} — ${error?.message ?? error}`);
});

targetSessionManager.on('target-attached', ({ sessionId, browserName, browserSessionId, dbRowId, cdpSend }) => {
  if (!isFullCapture(bisectCapture)) return;
  networkInspector.attachToSession({
    sessionId,
    browserSessionId,
    targetSessionDbId: dbRowId,
    cdpSend,
    browserName,
  });
  navigationTracker.attachToSession({
    sessionId,
    browserSessionId,
    targetSessionDbId: dbRowId,
    cdpSend,
  });
  axSnapshotter.attachToSession({
    sessionId,
    browserSessionId,
    targetSessionDbId: dbRowId,
    cdpSend,
    navigationTracker,
  });
  interactionLogger.attachToSession({
    sessionId,
    browserSessionId,
    targetSessionDbId: dbRowId,
    cdpSend,
    navigationTracker,
    axSnapshotter,
  });
});

targetSessionManager.on('target-detached', ({ sessionId }) => {
  if (!isFullCapture(bisectCapture)) return;
  networkInspector.detachFromSession(sessionId);
  navigationTracker.detachFromSession(sessionId);
  axSnapshotter.detachFromSession(sessionId);
  interactionLogger.detachFromSession(sessionId);
});

targetSessionManager.on('session-event', (evt) => {
  if (!isFullCapture(bisectCapture)) return;
  networkInspector.handleSessionEvent(evt);
  navigationTracker.handleSessionEvent(evt.sessionId, evt.method, evt.params);
  axSnapshotter.handleSessionEvent(evt.sessionId, evt.method, evt.params);
  interactionLogger.handleSessionEvent(evt.sessionId, evt.method, evt.params);
});

await browserWatcher.start();
console.log(`[recall] daemon started`);

async function shutdown(signal) {
  console.log(`\n[recall] received ${signal}, shutting down…`);
  try {
    await browserWatcher.stop();
    await closeHealthServer();
    targetSessionManager.stop();
    networkInspector.stop();
    navigationTracker.stop();
    axSnapshotter.stop();
    interactionLogger.stop();
    correlationEngine.stop();
    cookieHarvester.stop();
    db.close();
    console.log('[recall] clean shutdown complete');
  } catch (err) {
    console.error('[recall] error during shutdown:', err);
  }
  process.exit(0);
}

process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));

process.on('uncaughtException', (err) => {
  console.error('[recall] uncaughtException:', err);
});
process.on('unhandledRejection', (reason) => {
  console.error('[recall] unhandledRejection:', reason);
});
