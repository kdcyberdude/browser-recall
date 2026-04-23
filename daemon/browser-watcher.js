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
 * BrowserWatcher
 *
 * Watches for Chrome/Chromium-family browsers' DevToolsActivePort file to
 * appear, connects to the browser-level CDP WebSocket, and emits events as
 * connections come and go.
 *
 * Emits:
 *   'browser-connected'    — { browserName, wsUrl, ws, port, wsPath, userDataDir }
 *   'browser-disconnected' — { browserName, userDataDir, reason }
 *   'browser-error'        — { browserName, userDataDir, error }
 */
export class BrowserWatcher extends EventEmitter {
  /** @param {{ browsers?: Array<{ name: string, userDataDir: string, enabled: boolean }> }} config */
  constructor(config) {
    super();
    this.config = config;
    this.running = false;
    /** @type {Map<string, object>} key = browserName */
    this._states = new Map();
  }

  /** Begin watching all enabled browsers. */
  async start() {
    this.running = true;
    const browsers = (this.config?.browsers ?? []).filter((b) => b.enabled);
    for (const browser of browsers) {
      this._initState(browser);
      this._watchBrowser(browser.name);
    }
  }

  /** Clean shutdown — close all watchers, timers, and WebSocket connections. */
  async stop() {
    this.running = false;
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

  _initState(browser) {
    const userDataDir = expandHome(browser.userDataDir);
    const state = {
      name: browser.name,
      userDataDir,
      enabled: browser.enabled,
      status: 'disconnected',
      ws: null,
      port: null,
      wsPath: null,
      retryCount: 0,
      retryTimer: null,
      watcher: null,
      pollTimer: null,
    };
    this._states.set(browser.name, state);
    return state;
  }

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
      watcher.on('change', () => this._onPortFileChanged(browserName));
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
      const portFilePath = join(state.userDataDir, 'DevToolsActivePort');
      if (existsSync(portFilePath) && state.status === 'disconnected') {
        this._onPortFileChanged(browserName);
      }
    }, POLL_INTERVAL_MS);
    if (state.pollTimer.unref) state.pollTimer.unref();
  }

  async _onPortFileChanged(browserName) {
    const state = this._states.get(browserName);
    if (!state || !this.running) return;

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

    // If connected to a different URL (browser restarted), disconnect first
    if (state.ws) {
      this._closeWs(state, 'port-file-changed');
    }

    state.port = port;
    state.wsPath = wsPath;
    state.retryCount = 0;
    this._clearRetryTimer(state);
    this._connect(browserName, wsUrl);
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
    this._clearRetryTimer(state);
  }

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
        this._scheduleRetry(browserName);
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
      this._scheduleRetry(browserName);
    }
  }

  _scheduleRetry(browserName) {
    const state = this._states.get(browserName);
    if (!state || !this.running) return;

    const portFilePath = join(state.userDataDir, 'DevToolsActivePort');
    if (!existsSync(portFilePath)) {
      // Browser isn't running; wait for the file to reappear via watcher/poll
      state.status = 'disconnected';
      return;
    }

    state.retryCount += 1;
    const delay = Math.min(RETRY_BASE_MS * 2 ** (state.retryCount - 1), RETRY_MAX_MS);
    console.log(
      `[recall:browser-watcher] [${browserName}] retry #${state.retryCount} in ${delay}ms`
    );

    this._clearRetryTimer(state);
    state.retryTimer = setTimeout(async () => {
      if (!this.running) return;
      const parsed = await readDevToolsPort(portFilePath);
      if (!parsed) return;
      const wsUrl = `ws://127.0.0.1:${parsed.port}${parsed.wsPath}`;
      state.port = parsed.port;
      state.wsPath = parsed.wsPath;
      this._connect(browserName, wsUrl);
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
