#!/usr/bin/env node
/**
 * Wipe all rows from the recall SQLite database (same data the daemon records).
 *
 * Usage:
 *   node scripts/wipe-db.js --yes
 *   RECALL_WIPE_CONFIRM=1 node scripts/wipe-db.js
 *
 * Optional:
 *   RECALL_DB_PATH=./path/to/recall.db
 *   RECALL_CONFIG_PATH=./config/custom.json   (merged with defaults for storage.dbPath)
 *
 * Stop the recall daemon before running to avoid concurrent writes.
 */

import { createRequire } from 'node:module';
import { existsSync, readFileSync, renameSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import Database from 'better-sqlite3';

const require = createRequire(import.meta.url);
const defaultConfig = require('../config/defaults.json');

const __dirname = dirname(fileURLToPath(import.meta.url));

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

const confirmed =
  process.argv.includes('--yes') ||
  process.argv.includes('-y') ||
  process.env.RECALL_WIPE_CONFIRM === '1';

if (!confirmed) {
  console.error(`This deletes all recall data (network logs, responses, visits, AX/DOM, interactions, cookies, websockets, knowledge tables, metrics).

Stop the recall daemon first, then run:

  node scripts/wipe-db.js --yes

Or: RECALL_WIPE_CONFIRM=1 node scripts/wipe-db.js
`);
  process.exit(1);
}

const base = loadBaseConfig();
const dbPath = process.env.RECALL_DB_PATH ?? base.storage.dbPath;

if (!existsSync(dbPath)) {
  console.error(`Database file not found: ${dbPath}`);
  process.exit(1);
}

const { runSchema } = await import('../storage/db.js');
const { wipeAllData } = await import('../storage/wipe-all-data.js');

function applyPragmas(db) {
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 30000');
}

function isCorruptDatabaseError(err) {
  return (
    err?.code === 'SQLITE_CORRUPT' ||
    err?.code === 'SQLITE_CORRUPT_VTAB' ||
    err?.code === 'SQLITE_NOTADB' ||
    /database disk image is malformed|file is not a database/i.test(err?.message ?? '')
  );
}

function quarantineDatabaseFiles(path) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const moved = [];
  for (const file of [path, `${path}-wal`, `${path}-shm`]) {
    if (!existsSync(file)) continue;
    const target = `${file}.corrupt-${stamp}`;
    renameSync(file, target);
    moved.push(target);
  }
  return moved;
}

function openDb(path) {
  const db = new Database(path);
  applyPragmas(db);
  return db;
}

function rebuildEmptyDatabase(path) {
  const db = openDb(path);
  try {
    runSchema(db);
  } finally {
    db.close();
  }
}

function wipeDatabase(path) {
  const db = openDb(path);
  try {
    runSchema(db);
    console.log(`Wiping all rows in ${path} …`);
    wipeAllData(db);
    db.exec('VACUUM;');
  } finally {
    db.close();
  }
}

try {
  wipeDatabase(dbPath);
  console.log('Done. Database is empty (schema preserved). Restart the daemon to record again.');
} catch (err) {
  if (!isCorruptDatabaseError(err)) {
    throw err;
  }

  console.warn(`Database is corrupt (${err.code ?? err.message}). Recreating an empty database.`);
  const moved = quarantineDatabaseFiles(dbPath);
  for (const file of moved) {
    console.warn(`Quarantined corrupt file: ${file}`);
  }
  rebuildEmptyDatabase(dbPath);
  console.log('Done. Corrupt database was quarantined and a fresh empty schema was created.');
}
