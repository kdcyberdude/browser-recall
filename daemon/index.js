import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

const require = createRequire(import.meta.url);
const defaultConfig = require('../config/defaults.json');

const __dirname = dirname(fileURLToPath(import.meta.url));

const config = {
  ...defaultConfig,
  storage: {
    ...defaultConfig.storage,
    dbPath: process.env.RECALL_DB_PATH ?? defaultConfig.storage.dbPath,
  },
  health: {
    ...defaultConfig.health,
    port: process.env.RECALL_HEALTH_PORT
      ? parseInt(process.env.RECALL_HEALTH_PORT, 10)
      : defaultConfig.health.port,
  },
};

// --- Storage ---
const { getDb, getDbWriteQueueDepth } = await import('../storage/db.js');
const db = getDb(config.storage.dbPath);

// --- Browser session tracking (in-memory, keyed by browserName) ---
const activeSessions = new Map(); // browserName -> { sessionId }

// --- DB writers ---
const { insertBrowserSession, updateBrowserSessionEnd } = await import(
  '../storage/writers/browser-sessions.js'
);

// --- Health server ---
const { startHealthServer } = await import('../health/server.js');
const { BrowserWatcher } = await import('./browser-watcher.js');

// Instantiate BrowserWatcher early so health server can read connectedCount
const browserWatcher = new BrowserWatcher(config);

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

// --- Daemon modules ---
const { TargetSessionManager } = await import('./target-session-manager.js');
const { TabRecorder } = await import('./tab-recorder.js');
const { NetworkInspector } = await import('./network-inspector.js');
const { AxSnapshotter } = await import('./ax-snapshotter.js');
const { InteractionLogger } = await import('./interaction-logger.js');
const { CookieHarvester } = await import('./cookie-harvester.js');
const { CorrelationEngine } = await import('./correlation-engine.js');
const { NavigationTracker } = await import('./navigation-tracker.js');

const targetSessionManager = new TargetSessionManager(config, db);
const tabRecorder = new TabRecorder(config, db);
const networkInspector = new NetworkInspector(config, db);
const axSnapshotter = new AxSnapshotter(config, db);
const interactionLogger = new InteractionLogger(config, db);
const cookieHarvester = new CookieHarvester(config, db);
const correlationEngine = new CorrelationEngine(config, db);
const navigationTracker = new NavigationTracker(config, db);

// Wire NavigationTracker into NetworkInspector for page_visit_id linking
networkInspector.setNavigationTracker(navigationTracker);

// Phase 6: wire CorrelationEngine into the three producers
networkInspector.setCorrelationEngine(correlationEngine);
axSnapshotter.setCorrelationEngine(correlationEngine);
interactionLogger.setCorrelationEngine(correlationEngine);

// Phase 7: wire CookieHarvester into NetworkInspector for Set-Cookie detection
networkInspector.setCookieHarvester(cookieHarvester);

// --- Wire up BrowserWatcher events ---

browserWatcher.on('browser-connected', ({ browserName, wsUrl, userDataDir, ws }) => {
  console.log(`[recall] browser-connected: ${browserName} @ ${wsUrl}`);
  try {
    const sessionId = insertBrowserSession(db, {
      browser_name: browserName,
      user_data_dir: userDataDir,
      started_at: new Date().toISOString(),
      websocket_url_hash: wsUrl,
    });
    activeSessions.set(browserName, { sessionId });
    console.log(`[recall] browser_session #${sessionId} opened for ${browserName}`);

    // Phase 2: attach target session manager
    targetSessionManager.attachToBrowser({ browserName, ws, browserSessionId: sessionId });

    // Phase 7: attach cookie harvester once TSM has the CDP client ready
    // TSM.attachToBrowser is async; by the time browser-connected fires the CdpClient is created
    setImmediate(() => {
      const cdpClient = targetSessionManager.getBrowserCdpClient(browserName);
      if (cdpClient) {
        cookieHarvester.attachToBrowser({ browserName, browserSessionId: sessionId, cdpClient });
      }
    });
  } catch (err) {
    console.error(`[recall] failed to record browser session:`, err);
  }
});

browserWatcher.on('browser-disconnected', ({ browserName, reason }) => {
  console.log(`[recall] browser-disconnected: ${browserName} (${reason})`);

  // Phase 2: detach target session manager before removing session record
  targetSessionManager.detachFromBrowser(browserName);

  // Phase 7: detach cookie harvester
  cookieHarvester.detachFromBrowser(browserName);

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

// Phase 3+5: wire NetworkInspector, NavigationTracker, AXSnapshotter, InteractionLogger
targetSessionManager.on('target-attached', ({ sessionId, browserName, browserSessionId, dbRowId, cdpSend }) => {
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
  // Phase 5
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
  networkInspector.detachFromSession(sessionId);
  navigationTracker.detachFromSession(sessionId);
  // Phase 5
  axSnapshotter.detachFromSession(sessionId);
  interactionLogger.detachFromSession(sessionId);
});

targetSessionManager.on('session-event', (evt) => {
  networkInspector.handleSessionEvent(evt);
  navigationTracker.handleSessionEvent(evt.sessionId, evt.method, evt.params);
  // Phase 5
  axSnapshotter.handleSessionEvent(evt.sessionId, evt.method, evt.params);
  interactionLogger.handleSessionEvent(evt.sessionId, evt.method, evt.params);
});

// --- Start ---
await browserWatcher.start();

console.log(`[recall] daemon started (Phase 1 — browser discovery & connection)`);
console.log(`[recall] db: ${config.storage.dbPath}`);
console.log(`[recall] health: http://localhost:${config.health.port}/health`);

// --- Graceful shutdown ---
async function shutdown(signal) {
  console.log(`\n[recall] received ${signal}, shutting down…`);
  try {
    // Stop browser watcher first to prevent new connections
    await browserWatcher.stop();
    // Stop health server
    await closeHealthServer();
    // Stop all daemon modules
    targetSessionManager.stop();
    networkInspector.stop();
    navigationTracker.stop();
    axSnapshotter.stop();
    interactionLogger.stop();
    correlationEngine.stop();
    cookieHarvester.stop();
    // Close DB last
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
