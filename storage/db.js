import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { metrics, M } from '../daemon/metrics.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * Open (or create) the SQLite database at the given path.
 * Applies WAL mode and foreign-key enforcement.
 *
 * @param {string} [dbPath='./recall.db']
 * @returns {import('better-sqlite3').Database}
 */
function openDb(dbPath = './recall.db') {
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  return db;
}

/**
 * Run the full schema SQL against the given database instance.
 * Uses CREATE TABLE IF NOT EXISTS so it is safe to call on every startup.
 *
 * @param {import('better-sqlite3').Database} db
 */
export function runSchema(db) {
  const sql = readFileSync(join(__dirname, 'schema.sql'), 'utf8');
  db.exec(sql);
  migrateNetworkResponses(db);
}

/**
 * Add columns to network_responses on existing databases (CREATE TABLE IF NOT EXISTS
 * does not alter existing tables).
 *
 * @param {import('better-sqlite3').Database} db
 */
function migrateNetworkResponses(db) {
  const cols = db.prepare(`PRAGMA table_info(network_responses)`).all();
  const names = new Set(cols.map((/** @type {{ name: string }} */ c) => c.name));
  if (!names.has('content_hash')) {
    db.exec(`ALTER TABLE network_responses ADD COLUMN content_hash TEXT`);
  }
  if (!names.has('dedupe_of_response_id')) {
    db.exec(`ALTER TABLE network_responses ADD COLUMN dedupe_of_response_id INTEGER REFERENCES network_responses(id)`);
  }
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_network_responses_content_hash ON network_responses(content_hash)`,
  );
}

/** Singleton DB instance, lazily opened. */
let _db = null;

/**
 * Get (or create) the singleton database instance.
 *
 * @param {string} [dbPath]
 * @returns {import('better-sqlite3').Database}
 */
export function getDb(dbPath) {
  if (!_db) {
    _db = openDb(dbPath);
    runSchema(_db);
  }
  return _db;
}

/**
 * Close the singleton instance and reset it.
 * Useful in tests.
 */
export function closeDb() {
  if (_db) {
    _db.close();
    _db = null;
  }
}

/**
 * Create a fresh, isolated database (useful in tests — does NOT set singleton).
 *
 * @param {string} [dbPath=':memory:']
 * @returns {import('better-sqlite3').Database}
 */
export function createIsolatedDb(dbPath = ':memory:') {
  const db = openDb(dbPath);
  runSchema(db);
  return db;
}

export default getDb;

// ── Write-queue depth tracking ─────────────────────────────────────────────

let _dbWriteQueueDepth = 0;
const DB_WRITE_QUEUE_WARN_THRESHOLD = 100;

/**
 * Wrap a synchronous DB write function to track queue depth.
 * Logs a warning when the depth exceeds the threshold.
 *
 * @template T
 * @param {() => T} fn
 * @returns {T}
 */
export function trackWrite(fn) {
  _dbWriteQueueDepth++;
  metrics.gauge(M.DB_WRITE_QUEUE_DEPTH, _dbWriteQueueDepth);
  if (_dbWriteQueueDepth > DB_WRITE_QUEUE_WARN_THRESHOLD) {
    console.warn(`[db] write queue depth ${_dbWriteQueueDepth} exceeds threshold ${DB_WRITE_QUEUE_WARN_THRESHOLD}`);
  }
  const startMs = Date.now();
  try {
    const result = fn();
    const durationMs = Date.now() - startMs;
    metrics.increment(M.DB_WRITE_TOTAL);
    metrics.timing(M.DB_WRITE_DURATION, durationMs);
    return result;
  } catch (err) {
    metrics.increment(M.DB_WRITE_ERROR);
    throw err;
  } finally {
    _dbWriteQueueDepth--;
    metrics.gauge(M.DB_WRITE_QUEUE_DEPTH, _dbWriteQueueDepth);
  }
}

/** @returns {number} */
export function getDbWriteQueueDepth() {
  return _dbWriteQueueDepth;
}
