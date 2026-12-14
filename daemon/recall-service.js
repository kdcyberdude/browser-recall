/**
 * daemon/recall-service.js
 *
 * The agent-facing recall layer: endpoint cards built from recall.db evidence, BM25 lookup, and replay inside the
 * live page over the daemon's own CDP session. Served to the model by the MCP endpoint (mcp/http.js) as the two
 * tools the agent was trained with, recall_lookup and recall_replay; tool output strings match the Python harness
 * (recall_agent/harness/tools.py ToolEnv) byte for byte.
 *
 * Harness-only control calls (not model tools):
 *   bind({ target_id?, sites?, stores?, write_store?, max_resp_get? })  bind an MCP session to a page target, a site-name -> origin
 *       map and the card stores it may read (eval: one store per episode; real use: 'default'); starts a recording
 *       window at the current end of network_requests.
 *   record({ note?, store? })  build cards from the window's evidence (since the last bind/record), write them to a
 *       store, start a new window.
 *   bind({ live: true }) makes the binding work like real use: every recall_lookup first records the page's traffic
 *       so far into write_store, and write_store is read too, so a request the agent just made in the browser is a card
 *       it can look up and replay in the same episode.
 */

import { buildCards, renderCard, cardText, bm25Lookup } from '../knowledge/cards.js';
import { readRecording } from '../knowledge/card-source.js';
import { CdpPage, replay } from './recall-replay.js';
import { pyRepr } from '../knowledge/pyfmt.js';

const str = (v) => (v === true ? 'True' : v === false ? 'False' : v === null || v === undefined ? 'None' : String(v));

export const RECALL_TOOL_DEFS = [
  {
    name: 'recall_lookup',
    description: 'Find up to 5 recorded endpoint cards on this site that match an intent. '
      + 'Each card shows method, URL pattern, params (name/source/type/example), CSRF handling, effect and success check.',
    inputSchema: { type: 'object', properties: { site: { type: 'string' }, intent: { type: 'string' } }, required: ['site', 'intent'], additionalProperties: false },
  },
  {
    name: 'recall_replay',
    description: 'Replay a recorded endpoint card with new params inside the live logged-in page '
      + '(CSRF token refreshed automatically). Returns status, trimmed response and whether the success check passed. '
      + 'A page response is its main text, one line per row, links as `text [/path]`, field values as [value].',
    inputSchema: { type: 'object', properties: { card_id: { type: 'string' }, params: { type: 'object' } }, required: ['card_id', 'params'], additionalProperties: false },
  },
];

export class RecallService {
  /**
   * @param {import('better-sqlite3').Database} db
   * @param {import('./target-session-manager.js').TargetSessionManager} tsm
   * @param {import('./network-inspector.js').NetworkInspector} [ni]
   */
  constructor(db, tsm, ni = null) {
    this.db = db; this.tsm = tsm; this.ni = ni;
    /** @type {Map<string, object>} MCP session id -> binding */
    this.bindings = new Map();
    this.stats = { lookups: 0, replays: 0, replay_failures: 0, records: 0 };
  }

  _b(sess) {
    if (!this.bindings.has(sess)) this.bindings.set(sess, { targetId: null, sites: {}, stores: ['default'], writeStore: 'default', mark: this._maxRequestId() });
    return this.bindings.get(sess);
  }

  _maxRequestId() {
    return this.db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM network_requests').get().m;
  }

  _targetSessionIds(targetId) {
    // the bound page plus pages it opened (popups / target=_blank)
    return this.db.prepare(`SELECT id FROM target_sessions WHERE target_id = ? OR parent_target_id = ?`).all(targetId, targetId).map((r) => r.id);
  }

  async bind(sess, { target_id = null, sites = null, stores = null, write_store = null, max_resp_get = null, live = null } = {}) {
    const b = this._b(sess);
    if (live !== null) b.live = !!live;
    if (max_resp_get) b.maxRespGet = max_resp_get;
    if (sites) b.sites = sites;
    if (stores) b.stores = stores;
    if (write_store) b.writeStore = write_store;
    if (b.live && !b.stores.includes(b.writeStore)) b.stores = [...b.stores, b.writeStore]; // own recordings last: they win
    if (target_id) {
      const s = await this.tsm.waitForPageSession(target_id, 5000);
      if (!s) return { ok: false, error: `target ${target_id} is not attached (is the browser recorded by this daemon?)` };
      b.targetId = target_id;
    }
    b.mark = this._maxRequestId();
    return { ok: true, target_id: b.targetId, stores: b.stores, write_store: b.writeStore, mark: b.mark, live: !!b.live,
      ...(b.live ? { live_version: "episode-v1" } : {}) };
  }

  async record(sess, { note = '', store = null } = {}) {
    const b = this._b(sess);
    if (!b.targetId) return { ok: false, error: 'record needs a bound target_id' };
    const page = this.tsm.getPageSession(b.targetId);
    if (page && this.ni) await this.ni.flush(page.sessionId, 15_000); // body fetches queue per browser: allow for load
    const upTo = this._maxRequestId();
    const rec = readRecording(this.db, { targetSessionIds: this._targetSessionIds(b.targetId), afterRequestId: b.mark, upToRequestId: upTo, sites: b.sites });
    let cookies = {};
    if (page) {
      try {
        const r = await page.send('Network.getAllCookies', {});
        cookies = Object.fromEntries((r.cookies || []).map((c) => [c.name, c.value]));
      } catch { /* page gone */ }
    }
    const cards = buildCards({ ...rec, cookies, note });
    const into = store || b.writeStore;
    this.addCards(into, cards, b.mark + 1, upTo);
    b.mark = upTo;
    this.stats.records += 1;
    return { ok: true, store: into, n_entries: rec.entries.length, n_pages: rec.pages.length, cards: cards.map((c) => c.id) };
  }

  addCards(store, cards, firstId = null, lastId = null) {
    const del = this.db.prepare('DELETE FROM recall_cards WHERE store = ? AND id = ?');
    const ins = this.db.prepare(`INSERT INTO recall_cards (store, id, site, card, text, created, first_request_id, last_request_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    const now = Date.now() / 1000;
    this.db.transaction(() => {
      for (const c of cards) {
        del.run(store, c.id);
        ins.run(store, c.id, c.site, JSON.stringify(c), cardText(c), now, firstId, lastId);
      }
    })();
  }

  /**
   * Cards visible to a binding: its stores in the order given (a later store wins for the same card id, like adding
   * them to one store in that order), within a store in write order; a replaced card moves to the end (the harness
   * RecallStore's INSERT OR REPLACE). Store order, not write time, decides: stores recorded concurrently stay
   * deterministic.
   */
  _rows(b, site = null) {
    const ph = b.stores.map(() => '?').join(',');
    const rows = this.db.prepare(`SELECT rowid_seq, store, id, site, card, text FROM recall_cards WHERE store IN (${ph})
      ${site !== null ? 'AND site = ?' : ''} ORDER BY rowid_seq`).all(...b.stores, ...(site !== null ? [site] : []));
    const rank = new Map(b.stores.map((s, i) => [s, i]));
    rows.sort((x, y) => rank.get(x.store) - rank.get(y.store) || x.rowid_seq - y.rowid_seq);
    const latest = new Map();
    for (const r of rows) { latest.delete(r.id); latest.set(r.id, r); }
    return [...latest.values()].map((r) => ({ card: JSON.parse(r.card), text: r.text, site: r.site }));
  }

  cards(sess, { site = null } = {}) {
    return this._rows(this._b(sess), site).map((r) => ({ card: r.card, text: renderCard(r.card) }));
  }

  lookup(sess, { site, intent = '' }) {
    const b = this._b(sess);
    this.stats.lookups += 1;
    const cards = bm25Lookup(this._rows(b, site), intent);
    if (cards.length) return cards.map(renderCard).join('\n\n');
    const known = [...new Set(this._rows(b).map((r) => r.site))].sort();
    return `no cards recorded for site ${pyRepr(String(site))}` + (known.length ? `; sites with cards: ${known.join(', ')}` : '');
  }

  _page(b, origin) {
    if (b.targetId) {
      const s = this.tsm.getPageSession(b.targetId);
      return s ? new CdpPage(s) : null;
    }
    // unbound (real use): the most recent page on the card's origin, else the most recent page
    const pages = this.tsm.listPageSessions();
    const pick = [...pages].reverse().find((p) => origin && (p.url || '').startsWith(origin)) ?? pages[pages.length - 1];
    const s = pick ? this.tsm.getPageSession(pick.targetId) : null;
    return s ? new CdpPage(s) : null;
  }

  async replay(sess, { card_id, params }) {
    const b = this._b(sess);
    this.stats.replays += 1;
    const row = this._rows(b).find((r) => r.card.id === card_id);
    if (!row) { this.stats.replay_failures += 1; return `error: unknown card_id ${pyRepr(String(card_id))}`; }
    const card = row.card;
    if (typeof params === 'string') params = JSON.parse(params);
    const keep = new Set(this._rows(b, card.site).flatMap((r) => r.card.params.map((p) => p.name)));
    const origin = b.sites[card.site] ?? null;
    const page = this._page(b, origin ?? card.origin);
    if (!page) { this.stats.replay_failures += 1; return 'error: no live page to replay in (no recorded browser tab)'; }
    const r = await replay(page, card, params || {}, origin, keep, b.maxRespGet);
    if (!r.ok) this.stats.replay_failures += 1;
    if (r.error) return `error: ${r.error}`;
    const pre = r.precond ? Object.entries(r.precond).map(([h, v]) => `  ${h}: ${v}`).join('') : '';
    return `status: ${str(r.status)}  check_passed: ${r.ok === null ? 'unverified' : str(r.ok)}  final_url: ${r.url}  csrf_refreshed: ${str(r.csrf_refreshed)}${pre}\n`
      + `response: ${r.response}`;
  }

  /** MCP tools/call entry for the model-facing tools. */
  async callTool(sess, name, args) {
    try {
      if (name === 'recall_lookup') {
        if (args.site === undefined) return "error: missing argument 'site'";
        const b = this._b(sess);
        // Index observed traffic before searching it. A query must not label the requests it retrieves.
        if (b.live && b.targetId) await this.record(sess);
        return this.lookup(sess, args);
      }
      if (name === 'recall_replay') {
        if (args.card_id === undefined) return "error: missing argument 'card_id'";
        return await this.replay(sess, args);
      }
    } catch (e) {
      return `error: ${e.name || 'Error'}: ${String(e.message || '').split('\n')[0].slice(0, 300)}`;
    }
    return null;
  }
}
