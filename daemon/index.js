import { createRequire } from 'node:module';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { spawn } from 'node:child_process';

const require = createRequire(import.meta.url);
const defaultConfig = require('../config/defaults.json');

const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * Merge optional JSON file from RECALL_CONFIG_PATH (integration tests, alternate installs).
 * @returns {object}
 */
function loadBaseConfig() {
  const path = process.env.RECALL_CONFIG_PATH;
  if (!path || !existsSync(path)) {
    return { ...defaultConfig };
  }
  const file = JSON.parse(readFileSync(path, 'utf8'));
  const obs = defaultConfig.observability ?? {};
  return {
    ...defaultConfig,
    browsers: file.browsers ?? defaultConfig.browsers,
    storage: { ...defaultConfig.storage, ...file.storage },
    health: { ...defaultConfig.health, ...file.health },
    capture: { ...defaultConfig.capture, ...file.capture },
    knowledge: { ...defaultConfig.knowledge, ...file.knowledge },
    mcp: { ...defaultConfig.mcp, ...file.mcp },
    observability: { ...obs, ...file.observability },
  };
}

const baseConfig = loadBaseConfig();
const { resolveBisectCaptureMode, isFullCapture } = await import('./bisect-capture.js');
const bisectCapture = resolveBisectCaptureMode(baseConfig);

const { setMaxLogBufferSize } = await import('./logger.js');
if (baseConfig.observability?.maxLogBufferSize != null) {
  setMaxLogBufferSize(baseConfig.observability.maxLogBufferSize);
}

const envCaptureIncognito =
  process.env.RECALL_CAPTURE_INCOGNITO === '1' ||
  process.env.RECALL_CAPTURE_INCOGNITO === 'true';

const config = {
  ...baseConfig,
  capture: {
    ...baseConfig.capture,
    bisectCapture,
    captureIncognito: envCaptureIncognito ? true : baseConfig.capture.captureIncognito === true,
  },
  storage: {
    ...baseConfig.storage,
    dbPath: process.env.RECALL_DB_PATH ?? baseConfig.storage.dbPath,
  },
  health: {
    ...baseConfig.health,
    port: process.env.RECALL_HEALTH_PORT
      ? parseInt(process.env.RECALL_HEALTH_PORT, 10)
      : baseConfig.health.port,
  },
};

if (!isFullCapture(bisectCapture)) {
  const extra =
    bisectCapture === 'domains-only'
      ? ' (Page/Network/Runtime.enable on targets; no capture modules)'
      : ' (no CDP domain enables; no capture modules)';
  console.log(
    `[recall] bisectCapture=${bisectCapture}${extra} — set RECALL_BISECT_CAPTURE=full for normal operation`
  );
}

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

const { server, close: closeHealthServer } = startHealthServer(config.health, () => db, () => {
  try {
    return {
      connected_browsers: browserWatcher.connectedCount,
      attached_targets: targetSessionManager.attachedTargetCount,
      attach_failures: targetSessionManager.attachFailureCount,
      network_requests: networkInspector.requestCount,
      network_responses: networkInspector.responseCount,
      body_success_rate: networkInspector.requestCount > 0
        ? (networkInspector.bodySuccessCount / networkInspector.requestCount).toFixed(3)
        : null,
      filtered_requests: networkInspector.filteredCount,
      network_identical_deduped: networkInspector.identicalNetworkDedupeSkipped,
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
    };
  } catch (err) {
    return { metrics_callback_error: String(err?.message ?? err) };
  }
});
server.once('listening', () => {
  const addr = server.address();
  console.log(`[recall] health server listening on http://localhost:${addr.port}`);
});

// --- Daemon modules ---
const { TargetSessionManager } = await import('./target-session-manager.js');
const { TabRecorder } = await import('./tab-recorder.js');
const { NetworkInspector } = await import('./network-inspector.js');
const { AXSnapshotter: AxSnapshotter } = await import('./ax-snapshotter.js');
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

const { KnowledgeExtractor } = await import('../knowledge/extractor.js');
const knowledgeExtractor = new KnowledgeExtractor(config, db);
if (isFullCapture(bisectCapture)) {
  knowledgeExtractor.start();
}

// Wire NavigationTracker into NetworkInspector for page_visit_id linking
networkInspector.setNavigationTracker(navigationTracker);

// Phase 6: wire CorrelationEngine into the three producers
networkInspector.setCorrelationEngine(correlationEngine);
axSnapshotter.setCorrelationEngine(correlationEngine);
interactionLogger.setCorrelationEngine(correlationEngine);

// Phase 7: wire CookieHarvester into NetworkInspector for Set-Cookie detection
networkInspector.setCookieHarvester(cookieHarvester);

// Knowledge layer: distill network responses + correlations into structured knowledge
if (isFullCapture(bisectCapture)) {
  networkInspector.on('response-captured', (evt) => {
    knowledgeExtractor.onNetworkResponse({
      networkRequestId:  evt.networkRequestId,
      networkResponseId: evt.networkResponseId,
    });
  });
  correlationEngine.on('correlation', (evt) => {
    knowledgeExtractor.onCorrelation(evt);
  });
}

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

  // Phase 2: detach target session manager before removing session record
  targetSessionManager.detachFromBrowser(browserName);

  // Phase 7: detach cookie harvester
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

// Phase 3+5: wire NetworkInspector, NavigationTracker, AXSnapshotter, InteractionLogger
targetSessionManager.on('target-attached', ({ sessionId, targetType, browserName, browserSessionId, dbRowId, cdpSend }) => {
  if (!isFullCapture(bisectCapture)) return;

  // Network capture works on all target types (page, iframe, service_worker).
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

  // Page domain (AX snapshots, interaction injection) is only available on
  // page and iframe targets — not on service_worker or worker targets.
  const isPageLike = targetType === 'page' || targetType === 'iframe';
  if (isPageLike) {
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
  }
});

targetSessionManager.on('target-detached', ({ sessionId }) => {
  if (!isFullCapture(bisectCapture)) return;
  networkInspector.detachFromSession(sessionId);
  navigationTracker.detachFromSession(sessionId);
  // Phase 5
  axSnapshotter.detachFromSession(sessionId);
  interactionLogger.detachFromSession(sessionId);
});

targetSessionManager.on('session-event', (evt) => {
  if (!isFullCapture(bisectCapture)) return;
  networkInspector.handleSessionEvent(evt);
  navigationTracker.handleSessionEvent(evt.sessionId, evt.method, evt.params);
  // Phase 5
  axSnapshotter.handleSessionEvent(evt.sessionId, evt.method, evt.params);
  interactionLogger.handleSessionEvent(evt.sessionId, evt.method, evt.params);
});

// --- Recall layer: agent-facing cards + replay, served over MCP HTTP in-process (needs the live CDP sessions) ---
const { RecallService } = await import('./recall-service.js');
const { startMcpHttpServer } = await import('../mcp/http.js');
const recallService = new RecallService(db, targetSessionManager, networkInspector);
let mcpHttpServer = null;
const mcpHttpPort = process.env.RECALL_MCP_PORT ? parseInt(process.env.RECALL_MCP_PORT, 10) : config.mcp?.httpPort;
if (config.mcp?.enabled !== false && mcpHttpPort) {
  mcpHttpServer = startMcpHttpServer({ port: mcpHttpPort }, db, recallService);
  mcpHttpServer.once('listening', () => console.log(`[recall] MCP HTTP listening on http://127.0.0.1:${mcpHttpServer.address().port}/mcp`));
}

// --- MCP child process ---
// The MCP server speaks JSON-RPC over stdio and must run as a separate process
// so its stdin/stdout remain clean for the MCP client (Cursor, Claude Desktop, etc.).
// We spawn it here so `npm start` is the only command needed.
let mcpChild = null;
if (config.mcp?.enabled !== false && config.mcp?.stdioChild !== false) {
  const mcpEntry = resolve(__dirname, '../mcp/index.js');
  const mcpEnv = { ...process.env };
  if (config.storage.dbPath) mcpEnv.RECALL_DB_PATH = config.storage.dbPath;
  if (process.env.RECALL_CONFIG_PATH) mcpEnv.RECALL_CONFIG_PATH = process.env.RECALL_CONFIG_PATH;

  mcpChild = spawn(process.execPath, [mcpEntry], {
    env: mcpEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  mcpChild.stderr.on('data', (chunk) => {
    process.stderr.write(`[recall:mcp] ${chunk}`);
  });

  mcpChild.on('exit', (code, signal) => {
    if (code !== 0 && code !== null) {
      console.error(`[recall] MCP process exited unexpectedly (code=${code}, signal=${signal})`);
    }
    mcpChild = null;
  });

  console.log(`[recall] MCP server started (pid ${mcpChild.pid}) — connect via stdio`);
}

// --- Start ---
await browserWatcher.start();

console.log(`[recall] daemon started (Phase 1 — browser discovery & connection)`);
console.log(`[recall] db: ${config.storage.dbPath}`);
console.log(`[recall] health: http://localhost:${config.health.port}/health`);

// --- Graceful shutdown ---
async function shutdown(signal) {
  console.log(`\n[recall] received ${signal}, shutting down…`);

  // Hard deadline: always exit within 5 seconds regardless of what hangs.
  // Do NOT unref — this must fire even if in-flight promises drain the loop.
  setTimeout(() => {
    console.error('[recall] shutdown timed out — forcing exit');
    process.exit(1);
  }, 5_000);

  try {
    // Stop browser watcher first to prevent new connections
    await browserWatcher.stop();
    // Stop health server
    await closeHealthServer();
    if (mcpHttpServer) mcpHttpServer.close();
    // Stop all daemon modules (TSM.stop calls cdp.destroy which cancels all
    // in-flight CDP pending timers — do this before networkInspector.stop so
    // body-fetch chains have no live cdpSend to call).
    targetSessionManager.stop();
    networkInspector.stop();
    navigationTracker.stop();
    axSnapshotter.stop();
    interactionLogger.stop();
    correlationEngine.stop();
    cookieHarvester.stop();
    if (isFullCapture(bisectCapture)) {
      knowledgeExtractor.stop();
    }
    // Terminate the MCP child process
    if (mcpChild) {
      mcpChild.kill('SIGTERM');
    }
    // Close DB last
    db.close();
    console.log('[recall] clean shutdown complete');
  } catch (err) {
    console.error('[recall] error during shutdown:', err);
  }
  process.exit(0);
}

let _shuttingDown = false;
function handleSignal(signal) {
  if (_shuttingDown) {
    console.log(`\n[recall] forced exit (second ${signal})`);
    process.exit(1);
  }
  _shuttingDown = true;
  shutdown(signal);
}

process.on('SIGINT', () => handleSignal('SIGINT'));
process.on('SIGTERM', () => handleSignal('SIGTERM'));

process.on('uncaughtException', (err) => {
  console.error('[recall] uncaughtException:', err);
});

process.on('unhandledRejection', (reason) => {
  console.error('[recall] unhandledRejection:', reason);
});
