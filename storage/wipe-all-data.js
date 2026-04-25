import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * Delete all captured data (network, responses, page visits, AX/DOM snapshots,
 * interactions, cookies, websockets, correlations, knowledge layer, metrics).
 * Does not drop tables or schema — only rows. Resets AUTOINCREMENT counters.
 *
 * Stop the recall daemon (or any other writer) before calling to avoid lock contention.
 *
 * @param {import('better-sqlite3').Database} db
 */
export function wipeAllData(db) {
  const sql = readFileSync(join(__dirname, 'wipe-all-data.sql'), 'utf8');
  db.exec(sql);
  const seq = db
    .prepare(`SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence'`)
    .get();
  if (seq) {
    db.exec('DELETE FROM sqlite_sequence');
  }
}
