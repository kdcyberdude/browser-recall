/**
 * test/phase5-ax-interactions.test.js
 *
 * Phase 5 — Accessibility Tree Snapshots and Interaction Logging tests.
 */

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { AXSnapshotter, formatAxTree } from '../daemon/ax-snapshotter.js';
import { InteractionLogger } from '../daemon/interaction-logger.js';
import { createIsolatedDb } from '../storage/db.js';
import { insertBrowserSession } from '../storage/writers/browser-sessions.js';
import { insertTargetSession } from '../storage/writers/target-sessions.js';
import {
  insertAxSnapshot,
  getAxSnapshot,
  getLatestAxSnapshot,
} from '../storage/writers/ax-snapshots.js';
import {
  insertInteraction,
  getInteraction,
  getInteractionsByPageVisit,
} from '../storage/writers/interactions.js';
import { insertPageVisit } from '../storage/writers/page-visits.js';

// ── Helpers ───────────────────────────────────────────────────────────────────

const DEFAULT_CONFIG = {
  capture: {
    axSnapshotDebounceMs: 500,
    captureAx: true,
    captureInteractions: true,
    stripDynamicDebuggerPrelude: false,
  },
};

function makeDb() {
  const db = createIsolatedDb(':memory:');
  const browserSessionId = Number(
    insertBrowserSession(db, {
      browser_name: 'test-browser',
      started_at: new Date().toISOString(),
    })
  );
  const targetSessionDbId = Number(
    insertTargetSession(db, {
      browser_session_id: browserSessionId,
      target_id: 'test-target',
      target_type: 'page',
      attached_at: new Date().toISOString(),
    })
  );
  return { db, browserSessionId, targetSessionDbId };
}

async function waitFor(predicate, ms = 2000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise(r => setTimeout(r, 20));
  }
  throw new Error('waitFor timed out');
}

function makeCdpSend(nodes = []) {
  const calls = [];
  const cdpSend = async (method, _params) => {
    calls.push({ method, params: _params });
    if (method === 'Accessibility.getFullAXTree') return { nodes };
    if (method === 'Accessibility.enable') return {};
    if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'script-1' };
    return {};
  };
  return { cdpSend, calls };
}

function makeNavTracker(pageVisitId = null) {
  return { getActivePageVisitId: () => pageVisitId };
}

const SAMPLE_NODES = [
  { nodeId: '1', parentId: null, role: { value: 'RootWebArea' }, name: { value: 'Test Page' }, description: { value: '' }, childIds: ['2', '3', '5'] },
  { nodeId: '2', parentId: '1', role: { value: 'banner' }, name: { value: 'Site Header' }, description: { value: '' }, childIds: ['4'] },
  { nodeId: '3', parentId: '1', role: { value: 'main' }, name: { value: '' }, description: { value: '' }, childIds: [] },
  { nodeId: '4', parentId: '2', role: { value: 'button' }, name: { value: 'Login' }, description: { value: 'Opens login dialog' }, childIds: [] },
  { nodeId: '5', parentId: '1', role: { value: 'none' }, name: { value: '' }, description: { value: '' }, childIds: ['6'] },
  { nodeId: '6', parentId: '5', role: { value: 'link' }, name: { value: 'About' }, description: { value: '' }, childIds: [] },
];

// ─────────────────────────────────────────────────────────────────────────────
// 1. AXSnapshotter instantiation
// ─────────────────────────────────────────────────────────────────────────────

describe('AXSnapshotter: instantiation', () => {
  it('creates without error', () => {
    const { db } = makeDb();
    const snapper = new AXSnapshotter(DEFAULT_CONFIG, db);
    assert.ok(snapper);
    assert.equal(snapper.snapshotCount, 0);
    assert.equal(snapper.debounceSkipCount, 0);
    snapper.stop();
    db.close();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. AX tree formatting
// ─────────────────────────────────────────────────────────────────────────────

describe('AXSnapshotter: formatAxTree', () => {
  it('formats nodes with correct hierarchy and role[name] - description', () => {
    const text = formatAxTree(SAMPLE_NODES);
    assert.ok(text.includes('RootWebArea[Test Page]'), 'root node missing');
    assert.ok(text.includes('banner[Site Header]'), 'banner missing');
    assert.ok(text.includes('button[Login] - Opens login dialog'), 'button with desc missing');
    assert.ok(text.includes('main'), 'main missing');
  });

  it('suppresses none role but renders its children', () => {
    const text = formatAxTree(SAMPLE_NODES);
    assert.ok(!text.includes('none['), 'none role should be suppressed');
    assert.ok(text.includes('link[About]'), 'child of none node should appear');
  });

  it('returns empty string for empty/null input', () => {
    assert.equal(formatAxTree([]), '');
    assert.equal(formatAxTree(null), '');
    assert.equal(formatAxTree(undefined), '');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. Snapshot on Page.loadEventFired
// ─────────────────────────────────────────────────────────────────────────────

describe('AXSnapshotter: snapshot on Page.loadEventFired', () => {
  let db, targetSessionDbId, snapper, cdpSend;

  beforeEach(() => {
    ({ db, targetSessionDbId } = makeDb());
    snapper = new AXSnapshotter(DEFAULT_CONFIG, db);
    ({ cdpSend } = makeCdpSend(SAMPLE_NODES));
    snapper.attachToSession({
      sessionId: 'sess-1',
      browserSessionId: 1,
      targetSessionDbId,
      cdpSend,
      navigationTracker: makeNavTracker(null),
    });
  });

  afterEach(() => { snapper.stop(); db.close(); });

  it('inserts a snapshot row when Page.loadEventFired is received', async () => {
    snapper.handleSessionEvent('sess-1', 'Page.loadEventFired', {});
    await waitFor(() => snapper.snapshotCount === 1);

    assert.equal(snapper.snapshotCount, 1);
    const row = db.prepare('SELECT * FROM ax_snapshots ORDER BY id DESC LIMIT 1').get();
    assert.ok(row, 'snapshot row should exist');
    assert.equal(row.trigger, 'load');
    assert.ok(row.tree_text, 'tree_text should be populated');
    assert.ok(row.snapshot_hash, 'snapshot_hash should be populated');
    assert.equal(row.node_count, SAMPLE_NODES.length);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. Snapshot on SPA navigation
// ─────────────────────────────────────────────────────────────────────────────

describe('AXSnapshotter: snapshot on Page.navigatedWithinDocument', () => {
  let db, targetSessionDbId, snapper, cdpSend;

  beforeEach(() => {
    ({ db, targetSessionDbId } = makeDb());
    snapper = new AXSnapshotter(DEFAULT_CONFIG, db);
    ({ cdpSend } = makeCdpSend(SAMPLE_NODES));
    snapper.attachToSession({
      sessionId: 'sess-1',
      browserSessionId: 1,
      targetSessionDbId,
      cdpSend,
      navigationTracker: makeNavTracker(null),
    });
  });

  afterEach(() => { snapper.stop(); db.close(); });

  it('inserts a snapshot with trigger=spa on navigatedWithinDocument', async () => {
    snapper.handleSessionEvent('sess-1', 'Page.navigatedWithinDocument', { url: 'https://example.com/spa' });
    await waitFor(() => snapper.snapshotCount === 1);

    const row = db.prepare('SELECT * FROM ax_snapshots ORDER BY id DESC LIMIT 1').get();
    assert.ok(row);
    assert.equal(row.trigger, 'spa');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 5. Debounce — two events within debounce window skip second
// ─────────────────────────────────────────────────────────────────────────────

describe('AXSnapshotter: debounce', () => {
  let db, targetSessionDbId, snapper, cdpSend;

  beforeEach(() => {
    ({ db, targetSessionDbId } = makeDb());
    // Use a very long debounce so we can test skip reliably
    const config = { capture: { axSnapshotDebounceMs: 60000 } };
    snapper = new AXSnapshotter(config, db);
    ({ cdpSend } = makeCdpSend(SAMPLE_NODES));
    snapper.attachToSession({
      sessionId: 'sess-1',
      browserSessionId: 1,
      targetSessionDbId,
      cdpSend,
      navigationTracker: makeNavTracker(null),
    });
  });

  afterEach(() => { snapper.stop(); db.close(); });

  it('second immediate event within debounce window is skipped', async () => {
    // First event triggers a snapshot
    snapper.handleSessionEvent('sess-1', 'Page.loadEventFired', {});
    await waitFor(() => snapper.snapshotCount === 1);

    // Second event immediately after should be debounced
    snapper.handleSessionEvent('sess-1', 'Page.loadEventFired', {});
    // Give it a moment to process
    await new Promise(r => setTimeout(r, 50));

    assert.equal(snapper.snapshotCount, 1, 'only one snapshot should be taken');
    assert.equal(snapper.debounceSkipCount, 1, 'debounce skip count should be 1');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 6. Snapshot deduplication by hash
// ─────────────────────────────────────────────────────────────────────────────

describe('AXSnapshotter: deduplication', () => {
  let db, targetSessionDbId, snapper, cdpSend;

  beforeEach(() => {
    ({ db, targetSessionDbId } = makeDb());
    // Very short debounce so we can fire two snapshots quickly
    const config = { capture: { axSnapshotDebounceMs: 0 } };
    snapper = new AXSnapshotter(config, db);
    ({ cdpSend } = makeCdpSend(SAMPLE_NODES));
    snapper.attachToSession({
      sessionId: 'sess-1',
      browserSessionId: 1,
      targetSessionDbId,
      cdpSend,
      navigationTracker: makeNavTracker(null),
    });
  });

  afterEach(() => { snapper.stop(); db.close(); });

  it('identical tree not stored twice (hash deduplication)', async () => {
    await snapper.takeSnapshot('sess-1', 'manual');
    const id2 = await snapper.takeSnapshot('sess-1', 'manual');

    // Second takeSnapshot should return null (duplicate)
    assert.equal(id2, null, 'duplicate snapshot should not be inserted');

    const rows = db.prepare('SELECT * FROM ax_snapshots').all();
    assert.equal(rows.length, 1, 'only one row should exist');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 7. Manual snapshot
// ─────────────────────────────────────────────────────────────────────────────

describe('AXSnapshotter: manual snapshot', () => {
  let db, targetSessionDbId, snapper, cdpSend;

  beforeEach(() => {
    ({ db, targetSessionDbId } = makeDb());
    snapper = new AXSnapshotter(DEFAULT_CONFIG, db);
    ({ cdpSend } = makeCdpSend(SAMPLE_NODES));
    snapper.attachToSession({
      sessionId: 'sess-1',
      browserSessionId: 1,
      targetSessionDbId,
      cdpSend,
      navigationTracker: makeNavTracker(null),
    });
  });

  afterEach(() => { snapper.stop(); db.close(); });

  it('takeSnapshot inserts a row and returns its id', async () => {
    const rowId = await snapper.takeSnapshot('sess-1', 'manual');
    assert.ok(rowId != null, 'should return a row id');
    assert.equal(typeof rowId, 'number');

    const row = db.prepare('SELECT * FROM ax_snapshots WHERE id = ?').get(rowId);
    assert.ok(row, 'row should exist');
    assert.equal(row.trigger, 'manual');
    assert.equal(snapper.snapshotCount, 1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 8. InteractionLogger instantiation
// ─────────────────────────────────────────────────────────────────────────────

describe('InteractionLogger: instantiation', () => {
  it('creates without error', () => {
    const { db } = makeDb();
    const logger = new InteractionLogger(DEFAULT_CONFIG, db);
    assert.ok(logger);
    assert.equal(logger.interactionCount, 0);
    logger.stop();
    db.close();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 9. Click interaction from Runtime.consoleAPICalled
// ─────────────────────────────────────────────────────────────────────────────

describe('InteractionLogger: click interaction', () => {
  let db, targetSessionDbId, logger;

  beforeEach(() => {
    ({ db, targetSessionDbId } = makeDb());
    logger = new InteractionLogger(DEFAULT_CONFIG, db);
    const { cdpSend } = makeCdpSend();
    logger.attachToSession({
      sessionId: 'sess-1',
      browserSessionId: 1,
      targetSessionDbId,
      cdpSend,
      navigationTracker: makeNavTracker(null),
    });
  });

  afterEach(() => { logger.stop(); db.close(); });

  it('persists a click row on __RECALL__ console message', () => {
    const data = {
      type: 'click',
      timestamp: Date.now(),
      role: 'button',
      name: 'Submit',
      text: 'Submit Form',
      tag: 'button',
      href: null,
      path: 'form>button',
      x: 100,
      y: 200,
    };

    logger.handleSessionEvent('sess-1', 'Runtime.consoleAPICalled', {
      type: 'log',
      args: [{ value: '__RECALL__' + JSON.stringify(data) }],
    });

    assert.equal(logger.interactionCount, 1);
    const row = db.prepare('SELECT * FROM interactions ORDER BY id DESC LIMIT 1').get();
    assert.ok(row);
    assert.equal(row.type, 'click');
    assert.equal(row.element_role, 'button');
    assert.equal(row.element_name, 'Submit');
    assert.equal(row.element_tag, 'button');
    assert.equal(row.element_path, 'form>button');
    assert.equal(row.x, 100);
    assert.equal(row.y, 200);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 10. Fill interaction
// ─────────────────────────────────────────────────────────────────────────────

describe('InteractionLogger: fill interaction', () => {
  let db, targetSessionDbId, logger;

  beforeEach(() => {
    ({ db, targetSessionDbId } = makeDb());
    logger = new InteractionLogger(DEFAULT_CONFIG, db);
    const { cdpSend } = makeCdpSend();
    logger.attachToSession({
      sessionId: 'sess-1',
      browserSessionId: 1,
      targetSessionDbId,
      cdpSend,
      navigationTracker: makeNavTracker(null),
    });
  });

  afterEach(() => { logger.stop(); db.close(); });

  it('persists a fill row with label and value', () => {
    const data = {
      type: 'fill',
      timestamp: Date.now(),
      role: 'textbox',
      name: 'Email',
      tag: 'input',
      fieldType: 'email',
      value: 'user@example.com',
      label: 'Email address',
    };

    logger.handleSessionEvent('sess-1', 'Runtime.consoleAPICalled', {
      type: 'log',
      args: [{ value: '__RECALL__' + JSON.stringify(data) }],
    });

    assert.equal(logger.interactionCount, 1);
    const row = db.prepare('SELECT * FROM interactions ORDER BY id DESC LIMIT 1').get();
    assert.ok(row);
    assert.equal(row.type, 'fill');
    assert.equal(row.element_role, 'textbox');
    assert.equal(row.field_type, 'email');
    assert.equal(row.field_value, 'user@example.com');
    assert.equal(row.field_label, 'Email address');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 11. Keypress interaction
// ─────────────────────────────────────────────────────────────────────────────

describe('InteractionLogger: keypress interaction', () => {
  let db, targetSessionDbId, logger;

  beforeEach(() => {
    ({ db, targetSessionDbId } = makeDb());
    logger = new InteractionLogger(DEFAULT_CONFIG, db);
    const { cdpSend } = makeCdpSend();
    logger.attachToSession({
      sessionId: 'sess-1',
      browserSessionId: 1,
      targetSessionDbId,
      cdpSend,
      navigationTracker: makeNavTracker(null),
    });
  });

  afterEach(() => { logger.stop(); db.close(); });

  it('persists a keypress row with key and modifiers', () => {
    const data = {
      type: 'keypress',
      timestamp: Date.now(),
      key: 'Enter',
      modifiers: { ctrl: false, shift: false, alt: false, meta: false },
    };

    logger.handleSessionEvent('sess-1', 'Runtime.consoleAPICalled', {
      type: 'log',
      args: [{ value: '__RECALL__' + JSON.stringify(data) }],
    });

    assert.equal(logger.interactionCount, 1);
    const row = db.prepare('SELECT * FROM interactions ORDER BY id DESC LIMIT 1').get();
    assert.ok(row);
    assert.equal(row.type, 'keypress');
    assert.equal(row.key, 'Enter');
    assert.ok(row.modifiers, 'modifiers should be stored as JSON string');
    const mods = JSON.parse(row.modifiers);
    assert.equal(mods.ctrl, false);
    assert.equal(mods.shift, false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 12. Non-__RECALL__ console messages are ignored
// ─────────────────────────────────────────────────────────────────────────────

describe('InteractionLogger: non-recall messages ignored', () => {
  let db, targetSessionDbId, logger;

  beforeEach(() => {
    ({ db, targetSessionDbId } = makeDb());
    logger = new InteractionLogger(DEFAULT_CONFIG, db);
    const { cdpSend } = makeCdpSend();
    logger.attachToSession({
      sessionId: 'sess-1',
      browserSessionId: 1,
      targetSessionDbId,
      cdpSend,
      navigationTracker: makeNavTracker(null),
    });
  });

  afterEach(() => { logger.stop(); db.close(); });

  it('ignores plain console.log messages without __RECALL__ prefix', () => {
    logger.handleSessionEvent('sess-1', 'Runtime.consoleAPICalled', {
      type: 'log',
      args: [{ value: 'Hello from page' }],
    });

    logger.handleSessionEvent('sess-1', 'Runtime.consoleAPICalled', {
      type: 'error',
      args: [{ value: '__RECALL__{"type":"click"}' }],
    });

    assert.equal(logger.interactionCount, 0, 'no interactions should be stored');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 13. Password redaction
// ─────────────────────────────────────────────────────────────────────────────

describe('InteractionLogger: password redaction', () => {
  let db, targetSessionDbId, logger;

  beforeEach(() => {
    ({ db, targetSessionDbId } = makeDb());
    logger = new InteractionLogger(DEFAULT_CONFIG, db);
    const { cdpSend } = makeCdpSend();
    logger.attachToSession({
      sessionId: 'sess-1',
      browserSessionId: 1,
      targetSessionDbId,
      cdpSend,
      navigationTracker: makeNavTracker(null),
    });
  });

  afterEach(() => { logger.stop(); db.close(); });

  it('fill event with fieldType=password stores [REDACTED] not actual value', () => {
    const data = {
      type: 'fill',
      timestamp: Date.now(),
      role: 'textbox',
      name: 'Password',
      tag: 'input',
      fieldType: 'password',
      value: '[REDACTED]',
      label: 'Password',
    };

    logger.handleSessionEvent('sess-1', 'Runtime.consoleAPICalled', {
      type: 'log',
      args: [{ value: '__RECALL__' + JSON.stringify(data) }],
    });

    const row = db.prepare('SELECT * FROM interactions ORDER BY id DESC LIMIT 1').get();
    assert.ok(row);
    assert.equal(row.field_value, '[REDACTED]', 'password value should be redacted');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 14. Interaction linked to page_visit_id
// ─────────────────────────────────────────────────────────────────────────────

describe('InteractionLogger: interaction linked to page_visit', () => {
  let db, targetSessionDbId, browserSessionId, logger;

  beforeEach(() => {
    ({ db, targetSessionDbId, browserSessionId } = makeDb());
    logger = new InteractionLogger(DEFAULT_CONFIG, db);
    const { cdpSend } = makeCdpSend();

    // Create a real page_visit row so FK constraint is satisfied
    const pvId = Number(insertPageVisit(db, {
      browser_session_id: browserSessionId,
      target_session_id: targetSessionDbId,
      url: 'https://example.com',
      domain: 'example.com',
      navigation_type: 'full',
      started_at: new Date().toISOString(),
    }));

    logger.attachToSession({
      sessionId: 'sess-1',
      browserSessionId,
      targetSessionDbId,
      cdpSend,
      navigationTracker: makeNavTracker(pvId),
    });
  });

  afterEach(() => { logger.stop(); db.close(); });

  it('interaction row has page_visit_id set from navigationTracker', () => {
    const pvId = db.prepare('SELECT id FROM page_visits ORDER BY id DESC LIMIT 1').get()?.id;
    assert.ok(pvId, 'page_visit row should exist');

    const data = {
      type: 'click',
      timestamp: Date.now(),
      role: 'link',
      name: 'Home',
      tag: 'a',
      href: 'https://example.com',
      path: 'nav>a',
      x: 50, y: 30,
    };

    logger.handleSessionEvent('sess-1', 'Runtime.consoleAPICalled', {
      type: 'log',
      args: [{ value: '__RECALL__' + JSON.stringify(data) }],
    });

    const row = db.prepare('SELECT * FROM interactions ORDER BY id DESC LIMIT 1').get();
    assert.ok(row);
    assert.equal(row.page_visit_id, pvId, 'page_visit_id should be set from navigation tracker');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 15. AX snapshot triggered after click interaction
// ─────────────────────────────────────────────────────────────────────────────

describe('InteractionLogger: AX snapshot triggered after click', () => {
  let db, targetSessionDbId, logger, snapper;

  beforeEach(() => {
    ({ db, targetSessionDbId } = makeDb());
    snapper = new AXSnapshotter(DEFAULT_CONFIG, db);
    logger = new InteractionLogger(DEFAULT_CONFIG, db);

    const { cdpSend } = makeCdpSend(SAMPLE_NODES);

    snapper.attachToSession({
      sessionId: 'sess-1',
      browserSessionId: 1,
      targetSessionDbId,
      cdpSend,
      navigationTracker: makeNavTracker(null),
    });

    logger.attachToSession({
      sessionId: 'sess-1',
      browserSessionId: 1,
      targetSessionDbId,
      cdpSend,
      navigationTracker: makeNavTracker(null),
      axSnapshotter: snapper,
    });
  });

  afterEach(() => { snapper.stop(); logger.stop(); db.close(); });

  it('click event causes axSnapshotter.scheduleDebouncedSnapshot to be called', async () => {
    let scheduleCalled = false;
    const origSchedule = snapper.scheduleDebouncedSnapshot.bind(snapper);
    snapper.scheduleDebouncedSnapshot = (sessionId, trigger) => {
      scheduleCalled = true;
      origSchedule(sessionId, trigger);
    };

    const data = {
      type: 'click',
      timestamp: Date.now(),
      role: 'button',
      name: 'Go',
      tag: 'button',
      href: null,
      path: 'div>button',
      x: 10, y: 20,
    };

    logger.handleSessionEvent('sess-1', 'Runtime.consoleAPICalled', {
      type: 'log',
      args: [{ value: '__RECALL__' + JSON.stringify(data) }],
    });

    assert.ok(scheduleCalled, 'scheduleDebouncedSnapshot should have been called after click');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 16. ax-snapshots writer unit tests
// ─────────────────────────────────────────────────────────────────────────────

describe('ax-snapshots writer: insertAxSnapshot, getAxSnapshot, getLatestAxSnapshot', () => {
  let db, targetSessionDbId;

  beforeEach(() => {
    ({ db, targetSessionDbId } = makeDb());
  });

  afterEach(() => { db.close(); });

  it('insertAxSnapshot returns a valid row id', () => {
    const id = insertAxSnapshot(db, {
      target_session_id: targetSessionDbId,
      captured_at: new Date().toISOString(),
      trigger: 'load',
      tree_text: 'button[OK]\n',
      node_count: 1,
      snapshot_hash: 'abc123',
    });
    assert.ok(id != null);
    assert.equal(typeof Number(id), 'number');
  });

  it('getAxSnapshot retrieves the inserted row', () => {
    const id = Number(insertAxSnapshot(db, {
      target_session_id: targetSessionDbId,
      captured_at: new Date().toISOString(),
      trigger: 'manual',
      tree_text: 'RootWebArea[Test]\n',
      node_count: 5,
      snapshot_hash: 'deadbeef',
    }));

    const row = getAxSnapshot(db, id);
    assert.ok(row, 'row should exist');
    assert.equal(row.trigger, 'manual');
    assert.equal(row.snapshot_hash, 'deadbeef');
    assert.equal(row.node_count, 5);
  });

  it('getLatestAxSnapshot returns the most recent snapshot for a target', () => {
    insertAxSnapshot(db, {
      target_session_id: targetSessionDbId,
      captured_at: '2024-01-01T00:00:00.000Z',
      trigger: 'load',
      tree_text: 'old',
      node_count: 1,
      snapshot_hash: 'hash1',
    });

    insertAxSnapshot(db, {
      target_session_id: targetSessionDbId,
      captured_at: '2024-01-02T00:00:00.000Z',
      trigger: 'spa',
      tree_text: 'new',
      node_count: 2,
      snapshot_hash: 'hash2',
    });

    const latest = getLatestAxSnapshot(db, targetSessionDbId);
    assert.ok(latest);
    assert.equal(latest.snapshot_hash, 'hash2', 'should return the most recent snapshot');
    assert.equal(latest.trigger, 'spa');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 17. interactions writer unit tests
// ─────────────────────────────────────────────────────────────────────────────

describe('interactions writer: insertInteraction, getInteraction, getInteractionsByPageVisit', () => {
  let db, targetSessionDbId, browserSessionId;

  beforeEach(() => {
    ({ db, targetSessionDbId, browserSessionId } = makeDb());
  });

  afterEach(() => { db.close(); });

  it('insertInteraction returns a valid row id', () => {
    const id = insertInteraction(db, {
      target_session_id: targetSessionDbId,
      type: 'click',
      timestamp: new Date().toISOString(),
      element_role: 'button',
      element_name: 'OK',
    });
    assert.ok(id != null);
  });

  it('getInteraction retrieves the inserted row', () => {
    const id = Number(insertInteraction(db, {
      target_session_id: targetSessionDbId,
      type: 'fill',
      timestamp: new Date().toISOString(),
      element_role: 'textbox',
      field_label: 'Username',
      field_value: 'alice',
      field_type: 'text',
    }));

    const row = getInteraction(db, id);
    assert.ok(row);
    assert.equal(row.type, 'fill');
    assert.equal(row.field_label, 'Username');
    assert.equal(row.field_value, 'alice');
  });

  it('getInteractionsByPageVisit returns all interactions for a page visit', () => {
    // Need a real page_visit row for the FK
    // insertPageVisit is imported at top-level below
    const pvId = Number(insertPageVisit(db, {
      browser_session_id: browserSessionId,
      target_session_id: targetSessionDbId,
      url: 'https://example.com',
      domain: 'example.com',
      navigation_type: 'full',
      started_at: new Date().toISOString(),
    }));

    insertInteraction(db, {
      page_visit_id: pvId,
      target_session_id: targetSessionDbId,
      type: 'click',
      timestamp: new Date().toISOString(),
      element_role: 'button',
    });

    insertInteraction(db, {
      page_visit_id: pvId,
      target_session_id: targetSessionDbId,
      type: 'keypress',
      timestamp: new Date().toISOString(),
      key: 'Enter',
    });

    // Insert an interaction with null page_visit_id (different visit) — should not appear
    insertInteraction(db, {
      page_visit_id: null,
      target_session_id: targetSessionDbId,
      type: 'click',
      timestamp: new Date().toISOString(),
    });

    const rows = getInteractionsByPageVisit(db, pvId);
    assert.equal(rows.length, 2, 'should return only interactions for the given page visit');
    assert.ok(rows.find(r => r.type === 'click'));
    assert.ok(rows.find(r => r.type === 'keypress'));
  });
});
