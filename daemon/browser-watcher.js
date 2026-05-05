import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { watch } from 'chokidar';
import WebSocket from 'ws';

const RETRY_BASE_MS = 1000;
const RETRY_MAX_MS = 30_000;
const POLL_INTERVAL_MS = 3_000;

/**
 * After this many consecutive failures on a file-based (Mode 3) browser,
 * enter a cooldown period to stop hammering the browser with connection
 * attempts (each attempt can trigger an "Allow remote debugging?" popup).
 */
const MAX_FILE_MODE_RETRIES = 5;

/**
 * How long to pause retries after hitting MAX_FILE_MODE_RETRIES.
 * During this window neither the retry timer nor the poll timer will attempt
 * a new connection using the same URL.  A real file-change event (chokidar
 * 'change') will cancel the cooldown early.
 */
const COOLDOWN_MS = 45_000;

/**
 * Timeout for the HTTP /json/version pre-probe used in Mode 3 reconnects.
 * This is intentionally short — we just want to know if the browser's
 * DevTools HTTP server is up before opening a WebSocket (which can trigger
 * the "Allow remote debugging?" dialog).
 */
const HTTP_PROBE_TIMEOUT_MS = 3_000;

/**
 * Expand a leading `~` to the actual home directory.
 * @param {string} p
 * @returns {string}
 */
export function expandHome(p) {
  if (p === '~') return homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return homedir() + p.slice(1);
  return p;
}

/**
 * Parse the DevToolsActivePort file.
 * Line 1: port number
 * Line 2: WebSocket debugger URL path
 *
 * @param {string} filePath  full path to DevToolsActivePort
 * @returns {Promise<{ port: number, wsPath: string } | null>}
 */
async function readDevToolsPort(filePath) {
  try {
    const text = await readFile(filePath, 'utf8');
    const lines = text.trim().split('\n');
    const port = parseInt(lines[0].trim(), 10);
    const wsPath = (lines[1] ?? '').trim();
    if (!Number.isFinite(port) || port <= 0) return null;
    return { port, wsPath };
  } catch {
    return null;
  }
}

/**
 * Discover the browser-level WebSocket URL by querying the HTTP /json/version
 * endpoint on a port-based browser config.
 *
 * @param {number} port
 * @returns {Promise<string|null>}  browser WebSocket debugger URL, or null on failure
 */
async function discoverWsUrlFromPort(port) {
  const http = (await import('node:http')).default;
  return new Promise((resolve) => {
    const req = http.get(
      { hostname: '127.0.0.1', port, path: '/json/version', timeout: 5000 },
      (res) => {
        let body = '';
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => {
          try {
            const data = JSON.parse(body);
            resolve(data?.webSocketDebuggerUrl ?? null);
          } catch {
            resolve(null);
          }
        });
      }
    );
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
  });
}

/**
 * Probe whether the browser's DevTools HTTP server is accepting connections on
 * the given port.  Returns true if GET /json/version responds with any 2xx/3xx
 * status, false on any error or timeout.
 *
 * Used in Mode 3 reconnects after a sleep/wake cycle: we probe before opening
 * a WebSocket because each failed WS handshake to a live-but-unready Brave /
 * Chrome triggers an "Allow remote debugging?" dialog.  Probing with plain
 * HTTP is silent — the browser only shows the dialog when a WebSocket upgrade
 * is attempted.
 *
 * @param {number} port
 * @returns {Promise<boolean>}
 */
async function probeHttpDevTools(port) {
  const http = (await import('node:http')).default;
  return new Promise((resolve) => {
    const req = http.get(
      { hostname: '127.0.0.1', port, path: '/json/version', timeout: HTTP_PROBE_TIMEOUT_MS },
      (res) => {
        res.resume(); // drain to free socket
        resolve(res.statusCode >= 200 && res.statusCode < 400);
      }
    );
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

/**
 * BrowserWatcher
 *
 * Watches for Chrome/Chromium-family browsers' DevToolsActivePort file to
 * appear, connects to the browser-level CDP WebSocket, and emits events as
 * connections come and go.
 *
 * Three discovery modes (checked in order per browser config entry):
 *   1. wsUrl      — connect directly to the given WebSocket URL (no file watching)
 *   2. port       — query GET /json/version on 127.0.0.1:{port} to get the WS URL
 *   3. userDataDir (default) — watch for DevToolsActivePort file as before
 *
 * Emits:
 *   'browser-connected'    — { browserName, wsUrl, ws, port, wsPath, userDataDir }
 *   'browser-disconnected' — { browserName, userDataDir, reason }
 *   'browser-error'        — { browserName, userDataDir, error }
 */
export class BrowserWatcher extends EventEmitter {
  /**
   * @param {{
   *   browsers?: Array<{
   *     name: string,
   *     enabled: boolean,
   *     wsUrl?: string,
   *     port?: number,
   *     userDataDir?: string,
   *   }>
   * }} config
   */
  constructor(config) {
    super();
    this.config = config;
    this.running = false;
    /** @type {Map<string, object>} key = browserName */
    this._states = new Map();
    this._sleepWatcherTimer = null;
    this._lastHeartbeat = 0;
    this._wakeDebounceTimer = null;
  }

  /** Begin watching all enabled browsers. */
  async start() {
    this.running = true;
    const browsers = (this.config?.browsers ?? []).filter((b) => b.enabled);
    for (const browser of browsers) {
      this._initState(browser);
      if (browser.wsUrl) {
        // Mode 1: direct WebSocket URL — connect immediately, no file watching
        this._connectDirect(browser.name, browser.wsUrl);
      } else if (browser.port != null && !browser.userDataDir) {
        // Mode 2: port-only — discover WS URL via /json/version then connect
        this._watchBrowserByPort(browser.name);
      } else {
        // Mode 3: classic DevToolsActivePort file watching
        this._watchBrowser(browser.name);
      }
    }
    this._startSleepWatcher();
  }

  /** Clean shutdown — close all watchers, timers, and WebSocket connections. */
  async stop() {
    this.running = false;
    if (this._sleepWatcherTimer) {
      clearInterval(this._sleepWatcherTimer);
      this._sleepWatcherTimer = null;
    }
    if (this._wakeDebounceTimer) {
      clearTimeout(this._wakeDebounceTimer);
      this._wakeDebounceTimer = null;
    }
    for (const [name, state] of this._states) {
      this._clearRetryTimer(state);
      this._clearPollTimer(state);
      if (state.watcher) {
        await state.watcher.close().catch(() => {});
        state.watcher = null;
      }
      this._closeWs(state, 'shutdown');
    }
    this._states.clear();
  }

  // ── Private ─────────────────────────────────────────────────────────────

  /**
   * Detect macOS (or any OS) sleep/wake cycles via timer-drift.
   *
   * When the system sleeps, all JS timers freeze.  When it wakes, they all
   * fire at once — significantly later than their scheduled time.  We run a
   * heartbeat every HEARTBEAT_MS and compare the actual elapsed time against
   * the expected interval.  A gap larger than SLEEP_THRESHOLD_MS means the
   * system was almost certainly sleeping in between.
   *
   * On detected wake we:
   *   1. Log how long the system was dormant.
   *   2. Reset any cooldown/backoff state so browsers can reconnect normally.
   *   3. Schedule a single debounced reconnect attempt per browser (instead of
   *      letting the poll timer + chokidar both fire simultaneously).
   */
  _startSleepWatcher() {
    const HEARTBEAT_MS = 10_000;
    const SLEEP_THRESHOLD_MS = 15_000; // gap > 25 s total ⟹ system was asleep

    this._lastHeartbeat = Date.now();

    this._sleepWatcherTimer = setInterval(() => {
      const now = Date.now();
      const elapsed = now - this._lastHeartbeat;
      this._lastHeartbeat = now;

      if (elapsed > HEARTBEAT_MS + SLEEP_THRESHOLD_MS) {
        this._onWakeFromSleep(elapsed);
      }
    }, HEARTBEAT_MS);

    // unref so this timer alone never prevents clean exit
    if (this._sleepWatcherTimer.unref) this._sleepWatcherTimer.unref();
  }

  /**
   * Called when a sleep/wake cycle is detected.
   *
   * Strategy: clear all cooldown/backoff state so the existing poll timers
   * can pick up normally, then schedule a single debounced attempt per
   * disconnected browser (to avoid the poll timer AND chokidar both firing
   * simultaneously and opening multiple WS connections / dialogs).
   *
   * @param {number} dormantMs  approximate sleep duration in milliseconds
   */
  _onWakeFromSleep(dormantMs) {
    const dormantSec = Math.round(dormantMs / 1000);

    // 1. Reset backoff/cooldown for every disconnected browser so the poll
    //    timers are no longer blocked.
    let resetCount = 0;
    for (const state of this._states.values()) {
      if (state.status !== 'connected') {
        state.pausedUntil = 0;
        state.cooldownCount = 0;
        state.retryCount = 0;
        this._clearRetryTimer(state);
        resetCount++;
      }
    }

    // Only log when there is something meaningful to report (a disconnected
    // browser that needs reconnecting), to keep the log quiet during normal
    // sleep/wake cycles where all browsers are already connected.
    if (resetCount > 0) {
      console.log(`[recall:browser-watcher] wake from sleep detected (~${dormantSec}s dormant) — resetting reconnect state`);
    }

    // 2. Debounce: if a reconnect is already pending from a prior wake event,
    //    leave it in place — it will fire shortly and attempt reconnection.
    //    Only schedule a new attempt when there is no timer already running.
    //    This prevents rapid consecutive wake detections (e.g. timer backlog
    //    after a long sleep) from perpetually cancelling and deferring the
    //    reconnect attempt.
    if (this._wakeDebounceTimer) return;
    this._wakeDebounceTimer = setTimeout(() => {
      this._wakeDebounceTimer = null;
      if (!this.running) return;

      for (const [browserName, state] of this._states) {
        if (state.status === 'connected') continue;

        if (state.configWsUrl) {
          // Mode 1
          this._connectDirect(browserName, state.configWsUrl);
        } else if (state.configPort != null && !state.userDataDir) {
          // Mode 2
          this._watchBrowserByPort(browserName);
        } else if (state.userDataDir) {
          // Mode 3 — _onPortFileChanged handles the HTTP probe guard
          this._onPortFileChanged(browserName);
        }
      }
    }, 4_000); // 4 s gives the browser's DevTools HTTP server time to come up
    if (this._wakeDebounceTimer.unref) this._wakeDebounceTimer.unref();
  }

  _initState(browser) {
    const userDataDir = browser.userDataDir ? expandHome(browser.userDataDir) : null;
    const state = {
      name: browser.name,
      userDataDir,
      // Store wsUrl / port for retry use in non-file modes
      configWsUrl: browser.wsUrl ?? null,
      configPort: browser.port ?? null,
      enabled: browser.enabled,
      status: 'disconnected',
      ws: null,
      port: null,
      wsPath: null,
      retryCount: 0,
      retryTimer: null,
      watcher: null,
      pollTimer: null,
      // Timestamp (ms) until which the poll timer should not attempt a new
      // connection.  Set after MAX_FILE_MODE_RETRIES to avoid repeated
      // "Allow remote debugging?" popups.  Cleared when the port file changes
      // or when a sleep/wake cycle is detected.
      pausedUntil: 0,
      // Guard against concurrent _onPortFileChanged invocations (chokidar +
      // poll timer can fire nearly simultaneously on wake from sleep).
      _portFileReadInFlight: false,
    };
    this._states.set(browser.name, state);
    return state;
  }

  // ── Mode 1: direct wsUrl ─────────────────────────────────────────────────

  /**
   * Connect directly to a known WebSocket URL (no file watching).
   * Retries with exponential back-off on disconnect/error.
   *
   * @param {string} browserName
   * @param {string} wsUrl
   */
  _connectDirect(browserName, wsUrl) {
    const state = this._states.get(browserName);
    if (!state || !this.running) return;
    state.retryCount = 0;
    this._clearRetryTimer(state);
    this._connect(browserName, wsUrl);
  }

  // ── Mode 2: port-based discovery ─────────────────────────────────────────

  /**
   * Discover the WS URL via /json/version then connect.
   * Uses poll timer to retry until the browser is available.
   *
   * @param {string} browserName
   */
  _watchBrowserByPort(browserName) {
    const state = this._states.get(browserName);
    if (!state || !this.running) return;

    const tryConnect = async () => {
      if (!this.running || state.status === 'connected' || state.status === 'connecting') return;
      const wsUrl = await discoverWsUrlFromPort(state.configPort);
      if (wsUrl) {
        state.retryCount = 0;
        this._clearRetryTimer(state);
        this._connect(browserName, wsUrl);
      }
    };

    // Try immediately
    tryConnect();

    // Poll until connected
    this._clearPollTimer(state);
    state.pollTimer = setInterval(() => {
      if (!this.running) return;
      if (state.status === 'disconnected' || state.status === 'error') {
        tryConnect();
      }
    }, POLL_INTERVAL_MS);
    if (state.pollTimer.unref) state.pollTimer.unref();
  }

  // ── Mode 3: DevToolsActivePort file watching ──────────────────────────────

  _watchBrowser(browserName) {
    const state = this._states.get(browserName);
    if (!state || !this.running) return;

    const portFilePath = join(state.userDataDir, 'DevToolsActivePort');

    // ── Filesystem watcher (chokidar) ──
    try {
      const watcher = watch(portFilePath, {
        persistent: false,
        ignoreInitial: false,
        usePolling: false,
        awaitWriteFinish: { stabilityThreshold: 100, pollInterval: 50 },
      });

      watcher.on('add', () => this._onPortFileChanged(browserName));
      watcher.on('change', async () => {
        const s = this._states.get(browserName);
        if (!s || !this.running) return;
        // Only cancel the cooldown if the DevTools URL actually changed.
        // Brave/Chrome rewrites DevToolsActivePort on wake-from-sleep — often
        // with the exact same port and path.  Clearing pausedUntil on a same-URL
        // change blows away the exponential cooldown and causes an infinite
        // retry loop that never escapes, producing hundreds of "Allow remote
        // debugging?" dialogs overnight.
        const parsed = await readDevToolsPort(portFilePath);
        if (parsed) {
          const urlChanged = s.port !== parsed.port || s.wsPath !== parsed.wsPath;
          if (urlChanged) {
            s.pausedUntil = 0;
            s.cooldownCount = 0;
          }
        }
        this._onPortFileChanged(browserName);
      });
      watcher.on('unlink', () => this._onPortFileRemoved(browserName));
      watcher.on('error', (err) => {
        // chokidar errors on non-existent dirs are expected; ignore them
        if (err?.code !== 'ENOENT') {
          this.emit('browser-error', { browserName, userDataDir: state.userDataDir, error: err });
        }
      });

      state.watcher = watcher;
    } catch (err) {
      // If chokidar fails to set up, fall through to poll-only mode
      this.emit('browser-error', { browserName, userDataDir: state.userDataDir, error: err });
    }

    // ── Polling fallback — fires every POLL_INTERVAL_MS ──
    this._startPoll(browserName);

    // ── If file already exists, attempt immediate connection ──
    if (existsSync(portFilePath)) {
      this._onPortFileChanged(browserName);
    }
  }

  _startPoll(browserName) {
    const state = this._states.get(browserName);
    if (!state) return;
    this._clearPollTimer(state);
    state.pollTimer = setInterval(() => {
      if (!this.running) return;
      if (state.status !== 'disconnected') return;
      if (Date.now() < state.pausedUntil) return; // in cooldown — don't retry same URL
      const portFilePath = join(state.userDataDir, 'DevToolsActivePort');
      if (existsSync(portFilePath)) {
        this._onPortFileChanged(browserName);
      }
    }, POLL_INTERVAL_MS);
    if (state.pollTimer.unref) state.pollTimer.unref();
  }

  async _onPortFileChanged(browserName) {
    const state = this._states.get(browserName);
    if (!state || !this.running) return;

    // Prevent concurrent invocations (chokidar + poll timer can both fire on
    // wake from sleep before either has had a chance to change state.status).
    if (state._portFileReadInFlight) return;
    state._portFileReadInFlight = true;

    try {
      const portFilePath = join(state.userDataDir, 'DevToolsActivePort');
      const parsed = await readDevToolsPort(portFilePath);
      if (!parsed) return;

      const { port, wsPath } = parsed;
      const wsUrl = `ws://127.0.0.1:${port}${wsPath}`;

      // If already connecting/connected to the same URL, do nothing
      if (
        (state.status === 'connected' || state.status === 'connecting') &&
        state.port === port &&
        state.wsPath === wsPath
      ) {
        return;
      }

      // If the URL is unchanged AND we are still in a cooldown window, skip.
      // This prevents the poll from bypassing the pause we set after too many
      // consecutive failures.
      if (state.port === port && state.wsPath === wsPath && Date.now() < state.pausedUntil) {
        return;
      }

      // URL changed (browser restarted / new session) — cancel any active cooldown
      if (state.port !== port || state.wsPath !== wsPath) {
        state.pausedUntil = 0;
        state.cooldownCount = 0;
      }

      // For same-URL reconnects (browser woke from sleep, poll fired, or chokidar
      // change with identical content), probe HTTP before opening a WebSocket.
      // The WS upgrade is what triggers Brave/Chrome's "Allow remote debugging?"
      // dialog — the HTTP probe hits /json/version which is silent.
      // Skip the probe for a genuinely new URL (browser just restarted and is ready).
      const isReconnect = state.port === port && state.wsPath === wsPath && state.port != null;
      if (isReconnect) {
        const httpReady = await probeHttpDevTools(port);
        if (!httpReady) {
          // Browser's DevTools HTTP server not up yet — leave status disconnected
          // so the poll timer retries after POLL_INTERVAL_MS without opening a WS.
          state.status = 'disconnected';
          return;
        }
      }

      // If connected to a different URL (browser restarted), disconnect first
      if (state.ws) {
        this._closeWs(state, 'port-file-changed');
      }

      state.port = port;
      state.wsPath = wsPath;
      state.retryCount = 0;
      this._clearRetryTimer(state);
      this._connect(browserName, wsUrl);
    } finally {
      state._portFileReadInFlight = false;
    }
  }

  _onPortFileRemoved(browserName) {
    const state = this._states.get(browserName);
    if (!state) return;
    if (state.ws) {
      this._closeWs(state, 'port-file-removed');
    }
    state.port = null;
    state.wsPath = null;
    state.status = 'disconnected';
    state.pausedUntil = 0;
    this._clearRetryTimer(state);
  }

  // ── Shared connection logic ────────────────────────────────────────────────

  _connect(browserName, wsUrl) {
    const state = this._states.get(browserName);
    if (!state || !this.running) return;

    state.status = 'connecting';
    console.log(`[recall:browser-watcher] [${browserName}] connecting to ${wsUrl}`);

    let ws;
    try {
      ws = new WebSocket(wsUrl, {
        // Do NOT set an Origin header — browsers reject remote-debugging
        // connections that have an unexpected Origin.
        origin: undefined,
        headers: {},
        handshakeTimeout: 10_000,
      });
    } catch (err) {
      this._onConnectError(browserName, wsUrl, err);
      return;
    }

    state.ws = ws;

    ws.once('open', () => {
      if (!this.running || state.ws !== ws) {
        ws.terminate();
        return;
      }
      state.status = 'connected';
      state.retryCount = 0;
      state.pausedUntil = 0;
      state.cooldownCount = 0;
      console.log(`[recall:browser-watcher] [${browserName}] connected to ${wsUrl}`);
      this.emit('browser-connected', {
        browserName,
        wsUrl,
        ws,
        port: state.port,
        wsPath: state.wsPath,
        userDataDir: state.userDataDir,
      });
    });

    ws.once('close', (code, reason) => {
      if (state.ws !== ws) return;
      state.ws = null;
      const wasConnected = state.status === 'connected';
      state.status = 'disconnected';
      const reasonStr = reason?.toString() || `code=${code}`;
      console.log(`[recall:browser-watcher] [${browserName}] disconnected (${reasonStr})`);
      if (wasConnected) {
        this.emit('browser-disconnected', {
          browserName,
          userDataDir: state.userDataDir,
          reason: reasonStr,
        });
      }
      if (this.running) {
        this._scheduleRetry(browserName, wsUrl);
      }
    });

    ws.once('error', (err) => {
      if (state.ws !== ws) return;
      this._onConnectError(browserName, wsUrl, err);
    });
  }

  _onConnectError(browserName, wsUrl, err) {
    const state = this._states.get(browserName);
    if (!state) return;
    state.status = 'error';
    state.ws = null;
    console.error(`[recall:browser-watcher] [${browserName}] error: ${err.message}`);
    this.emit('browser-error', { browserName, userDataDir: state.userDataDir, error: err });
    if (this.running) {
      this._scheduleRetry(browserName, wsUrl);
    }
  }

  /**
   * Schedule a reconnect attempt with exponential back-off.
   *
   * Mode 3 (file-based) behaviour to avoid spurious "Allow remote debugging"
   * popups in Brave/Chrome:
   *   • First, always re-read the DevToolsActivePort file synchronously.
   *   • If the file now contains a *different* URL (browser woke from sleep and
   *     issued a new debugger session ID), connect to the new URL immediately
   *     with no back-off — zero retries on the stale URL, zero extra popups.
   *   • If the file is gone, reset and wait for it to reappear.
   *   • If the file still has the same URL, use exponential back-off up to
   *     MAX_FILE_MODE_RETRIES, then reset to 'disconnected' so the poll timer
   *     picks up the next file change.
   *
   * @param {string} browserName
   * @param {string|null} wsUrl  last attempted URL
   */
  _scheduleRetry(browserName, wsUrl = null) {
    const state = this._states.get(browserName);
    if (!state || !this.running) return;

    const isFileMode = state.configWsUrl == null && state.configPort == null;

    if (isFileMode) {
      // Async check: read the port file right now to see if the URL changed.
      // We do this before scheduling any timer so we don't retry a stale URL.
      this._clearRetryTimer(state);
      state.retryTimer = setTimeout(async () => {
        if (!this.running) return;

        const portFilePath = join(state.userDataDir, 'DevToolsActivePort');
        const parsed = await readDevToolsPort(portFilePath);

        if (!parsed) {
          // File gone — browser shut down; wait for it to reappear
          state.status = 'disconnected';
          state.retryCount = 0;
          state.port = null;
          state.wsPath = null;
          return;
        }

        const freshUrl = `ws://127.0.0.1:${parsed.port}${parsed.wsPath}`;

        if (freshUrl !== wsUrl) {
          // URL changed — browser restarted or woke from sleep with a new
          // debugger session ID.  Connect immediately; no popup retry needed.
          console.log(
            `[recall:browser-watcher] [${browserName}] DevToolsActivePort changed — connecting to fresh URL`
          );
          state.port = parsed.port;
          state.wsPath = parsed.wsPath;
          state.retryCount = 0;
          state.pausedUntil = 0;
          state.cooldownCount = 0;
          this._connect(browserName, freshUrl);
          return;
        }

        // Same URL — browser is still running but temporarily unreachable.
        // Before opening a WebSocket (which can trigger "Allow remote debugging?"
        // in Brave/Chrome), probe the HTTP DevTools endpoint first.  If the
        // browser isn't answering HTTP yet (e.g. mid-wake from sleep), bail out
        // silently and let the poll timer retry after POLL_INTERVAL_MS — no WS
        // attempt, no dialog.
        const httpReady = await probeHttpDevTools(parsed.port);
        if (!httpReady) {
          // Browser not accepting connections yet — reset without incrementing
          // retryCount so we don't burn through MAX_FILE_MODE_RETRIES while it
          // is still waking up.
          state.status = 'disconnected';
          console.log(
            `[recall:browser-watcher] [${browserName}] HTTP probe failed — waiting for browser to wake`
          );
          return;
        }

        // HTTP is up — safe to open a WebSocket now.
        // Use capped exponential back-off to avoid flooding it with requests.
        if (state.retryCount >= MAX_FILE_MODE_RETRIES) {
          console.log(
            `[recall:browser-watcher] [${browserName}] ${MAX_FILE_MODE_RETRIES} consecutive failures — ` +
            `pausing until DevToolsActivePort refreshes`
          );
          state.status = 'disconnected';
          // Exponential cooldown: 45s, 90s, 180s … capped at 10 minutes.
          // Each cooldown cycle increments a separate cooldown counter so the
          // pause grows if the browser stays unreachable across multiple cycles.
          state.cooldownCount = (state.cooldownCount ?? 0) + 1;
          const cooldownMs = Math.min(COOLDOWN_MS * 2 ** (state.cooldownCount - 1), 600_000);
          state.retryCount = 0;
          // Keep port/wsPath so _onPortFileChanged can detect when the URL
          // actually changes.  The poll is blocked by pausedUntil.
          state.pausedUntil = Date.now() + cooldownMs;
          return;
        }

        state.retryCount += 1;
        const delay = Math.min(RETRY_BASE_MS * 2 ** (state.retryCount - 1), RETRY_MAX_MS);
        console.log(
          `[recall:browser-watcher] [${browserName}] retry #${state.retryCount} in ${delay}ms`
        );
        state.retryTimer = setTimeout(() => {
          if (!this.running) return;
          state.port = parsed.port;
          state.wsPath = parsed.wsPath;
          this._connect(browserName, freshUrl);
        }, delay);
        if (state.retryTimer.unref) state.retryTimer.unref();
      }, 200); // small initial delay to let the port file settle after a wake
      if (state.retryTimer.unref) state.retryTimer.unref();
      return;
    }

    // ── Modes 1 & 2: always retry with exponential back-off ──────────────────
    state.retryCount += 1;
    const delay = Math.min(RETRY_BASE_MS * 2 ** (state.retryCount - 1), RETRY_MAX_MS);
    console.log(
      `[recall:browser-watcher] [${browserName}] retry #${state.retryCount} in ${delay}ms`
    );

    this._clearRetryTimer(state);
    state.retryTimer = setTimeout(async () => {
      if (!this.running) return;

      if (state.configWsUrl) {
        // Mode 1: reconnect to the fixed URL
        this._connect(browserName, state.configWsUrl);
      } else {
        // Mode 2: re-discover via /json/version
        const discovered = await discoverWsUrlFromPort(state.configPort);
        if (discovered) {
          this._connect(browserName, discovered);
        } else {
          state.status = 'disconnected';
        }
      }
    }, delay);
    if (state.retryTimer.unref) state.retryTimer.unref();
  }

  _closeWs(state, reason) {
    if (!state.ws) return;
    const ws = state.ws;
    state.ws = null;
    state.status = 'disconnected';
    try {
      ws.terminate();
    } catch {}
  }

  _clearRetryTimer(state) {
    if (state.retryTimer) {
      clearTimeout(state.retryTimer);
      state.retryTimer = null;
    }
  }

  _clearPollTimer(state) {
    if (state.pollTimer) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
  }

  /**
   * Return the count of currently-connected browsers.
   * @returns {number}
   */
  get connectedCount() {
    let n = 0;
    for (const state of this._states.values()) {
      if (state.status === 'connected') n++;
    }
    return n;
  }
}
