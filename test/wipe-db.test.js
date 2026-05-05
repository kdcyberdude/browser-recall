import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';

const execFileAsync = promisify(execFile);
const script = resolve('scripts/wipe-db.js');

test('wipe-db recreates schema when the existing database is corrupt', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'recall-wipe-corrupt-'));
  const dbPath = join(dir, 'recall.db');
  writeFileSync(dbPath, 'not a sqlite database');

  const { stdout, stderr } = await execFileAsync(process.execPath, [script, '--yes'], {
    cwd: resolve('.'),
    env: { ...process.env, RECALL_DB_PATH: dbPath },
  });

  assert.match(stderr, /Database is corrupt/);
  assert.match(stderr, /Quarantined corrupt file:/);
  assert.match(stdout, /fresh empty schema was created/);
  assert.equal(existsSync(dbPath), true);
  assert.ok(readdirSync(dir).some((name) => name.startsWith('recall.db.corrupt-')));

  const db = new Database(dbPath, { readonly: true });
  try {
    const row = db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'browser_sessions'`)
      .get();
    assert.equal(row.name, 'browser_sessions');
  } finally {
    db.close();
  }
});
