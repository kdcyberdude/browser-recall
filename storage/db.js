import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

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
  if (_dbWriteQueueDepth > DB_WRITE_QUEUE_WARN_THRESHOLD) {
    console.warn(`[db] write queue depth ${_dbWriteQueueDepth} exceeds threshold ${DB_WRITE_QUEUE_WARN_THRESHOLD}`);
  }
  try {
    return fn();
  } finally {
    _dbWriteQueueDepth--;
  }
}

/** @returns {number} */
export function getDbWriteQueueDepth() {
  return _dbWriteQueueDepth;
}
