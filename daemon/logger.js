/**
 * daemon/logger.js
 *
 * Structured logger with:
 *  - Log-level filtering
 *  - JSON output to stderr (machine-readable)
 *  - Human-readable line format to stderr
 *  - In-memory ring buffer of last N entries (for /logs endpoint)
 *  - child() for sub-module loggers
 */

export const LOG_LEVELS = { debug: 0, info: 1, warn: 2, error: 3 };
const LEVEL_NAMES = ['debug', 'info', 'warn', 'error'];

// ── Ring buffer ───────────────────────────────────────────────────────────────

let _maxBufferSize = 500;
const _buffer = [];

function _addToBuffer(entry) {
  _buffer.push(entry);
  if (_buffer.length > _maxBufferSize) {
    _buffer.shift();
  }
}

/**
 * Retrieve recent log entries from the in-memory ring buffer.
 *
 * @param {object} [opts]
 * @param {'debug'|'info'|'warn'|'error'} [opts.level]  minimum level filter
 * @param {string}  [opts.module]                        module prefix filter
 * @param {number}  [opts.limit=100]                     max entries to return
 * @returns {object[]}
 */
export function getRecentLogs({ level, module: modulePfx, limit = 100 } = {}) {
  const minLevel = level != null ? (LOG_LEVELS[level] ?? 0) : 0;
  const cap = Math.min(limit, _maxBufferSize);

  let entries = _buffer;

  if (minLevel > 0) {
    entries = entries.filter((e) => (LOG_LEVELS[e.level] ?? 0) >= minLevel);
  }

  if (modulePfx) {
    entries = entries.filter((e) => e.module && e.module.startsWith(modulePfx));
  }

  // Return the last `cap` entries (most recent)
  if (entries.length > cap) {
    entries = entries.slice(entries.length - cap);
  }

  return entries;
}

/**
 * Resize the ring buffer.  Only called by configuration at startup.
 * @param {number} size
 */
export function setMaxLogBufferSize(size) {
  _maxBufferSize = Math.max(1, Math.floor(size));
}

// ── Logger class ──────────────────────────────────────────────────────────────

export class Logger {
  /**
   * @param {string} module   dotted module path, e.g. 'recall:browser-watcher'
   * @param {object} [config] optional config with { level }
   */
  constructor(module, config = {}) {
    this.module = module;
    this._level = LOG_LEVELS[config?.level ?? config?.observability?.logLevel ?? 'info'] ?? 1;
  }

  /** Update the minimum log level (e.g. from loaded config). */
  setLevel(level) {
    this._level = LOG_LEVELS[level] ?? 1;
  }

  /**
   * Create a child logger with a sub-module name.
   * @param {string} subModule
   * @returns {Logger}
   */
  child(subModule) {
    const child = new Logger(`${this.module}:${subModule}`);
    child._level = this._level;
    return child;
  }

  debug(msg, meta = {}) { this._emit(0, msg, meta); }
  info(msg, meta = {})  { this._emit(1, msg, meta); }
  warn(msg, meta = {})  { this._emit(2, msg, meta); }
  error(msg, meta = {}) { this._emit(3, msg, meta); }

  _emit(levelNum, msg, meta) {
    if (levelNum < this._level) return;

    const ts = new Date().toISOString();
    const levelName = LEVEL_NAMES[levelNum] ?? 'info';

    const entry = { ts, level: levelName, module: this.module, msg, ...meta };
    _addToBuffer(entry);

    // Human-readable: [ts] [LEVEL] [module] msg {meta}
    const metaStr = Object.keys(meta).length > 0
      ? ' ' + JSON.stringify(meta)
      : '';
    process.stderr.write(
      `[${ts}] [${levelName.toUpperCase().padEnd(5)}] [${this.module}] ${msg}${metaStr}\n`
    );
  }
}

// ── Singleton ─────────────────────────────────────────────────────────────────

export const log = new Logger('recall', { level: 'info' });
