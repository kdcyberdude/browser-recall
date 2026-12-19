/**
 * Recall cards (knowledge/cards.js), the recall store/service and the capture fixes they depend on.
 *
 * The golden test feeds the Python harness recorder's recorded input (test/fixtures/cards-golden.json, made by
 * halo/recall_bridge/gen_golden.py) to the JS port and expects byte-identical cards and card text.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { EventEmitter } from 'node:events';

import { buildCards, renderCard, bm25Lookup, cardText, scanControls, notice } from '../knowledge/cards.js';
import { pyDumps, pyRepr } from '../knowledge/pyfmt.js';
import { shouldCapture, NetworkInspector } from '../daemon/network-inspector.js';
import { readRecording } from '../knowledge/card-source.js';
import { RecallService } from '../daemon/recall-service.js';
import { createIsolatedDb } from '../storage/db.js';

const FIXTURE = new URL('./fixtures/cards-golden.json', import.meta.url);

describe('cards.js golden parity with the Python recorder', { skip: !existsSync(FIXTURE) && 'no fixture' }, () => {
  const runs = existsSync(FIXTURE) ? JSON.parse(readFileSync(FIXTURE, 'utf8')) : [];
  for (const run of runs) {
    it(`${run.template}: same cards and card text`, () => {
      const cards = buildCards({ entries: run.entries, pages: run.pages, pageUrls: run.page_urls, landings: new Map(run.landings), cookies: run.cookies, note: run.note });
      assert.deepEqual(cards.map((c) => c.id), run.cards.map((c) => c.id));
      assert.deepEqual(JSON.parse(JSON.stringify(cards)), run.cards);
      assert.deepEqual(cards.map(renderCard), run.texts);
    });
  }
});

describe('cards.js units', () => {
  it('pyDumps / pyRepr match Python formatting', () => {
    assert.equal(pyDumps({ b: [1, 'é'], a: true }, { sortKeys: true }), '{"a": true, "b": [1, "\\u00e9"]}');
    assert.equal(pyDumps({ status: 302, redirect: '/x' }, { compact: true }), '{"status":302,"redirect":"/x"}');
    assert.equal(pyRepr("it's"), '"it\'s"');
    assert.equal(pyRepr('a\nb'), "'a\\nb'");
  });

  it('builds a form POST card with CSRF source, select options, redirect and success notice', () => {
    const page = `<html><body><header><nav><a href="/">Home</a></nav></header><main>
      <form method="post" action="/admin/coupons"><input type="hidden" name="_csrf" value="tok123">
      <input name="code" value=""><select name="kind"><option value="percent">%</option><option value="fixed">$</option></select>
      <button>Create</button></form></main></body></html>`;
    const url = 'http://127.0.0.1:8100/admin/coupons';
    const entries = [{
      site: 'shop', method: 'POST', url, kind: 'document', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: '_csrf=tok123&code=SAVE10&kind=percent', status: 303, location: '/admin/coupons/17', resp_type: 'text/html',
      resp: '', referer: 'http://127.0.0.1:8100/admin/coupons/new',
    }];
    const landings = new Map([[`POST ${url}`, ['ok', 'Coupon SAVE10 created']]]);
    const [c] = buildCards({ entries, pages: [page], landings, cookies: {}, note: 'create coupon SAVE10' });
    assert.equal(c.url_pattern, '/admin/coupons');
    assert.deepEqual(c.csrf, { in: 'body', field: '_csrf', from: 'input[name="_csrf"]' });
    assert.deepEqual(c.params.find((p) => p.name === 'kind').options, ['percent', 'fixed']);
    assert.deepEqual(c.success, { status: 303, redirect: '/admin/coupons/{id}', notice: 'Coupon {code} created' });
    const text = renderCard(c);
    assert.match(text, /^card shop-[0-9a-f]{6}: POST \/admin\/coupons \(form body\)/);
    assert.match(text, /csrf: body _csrf <- input\[name="_csrf"\] \(auto-refreshed on replay\)/);
  });

  it('BM25 lookup ranks the matching card first', () => {
    const mk = (id, pattern, effect) => ({ id, site: 's', method: 'POST', url_pattern: pattern, params: [], effect, success: {}, body_type: '' });
    const cards = [mk('a', '/forums/{forum_id}/subscribe', 'fetch'), mk('b', '/posts/{post_id}/vote', 'fetch')];
    const rows = cards.map((card) => ({ card, text: cardText(card) }));
    assert.equal(bm25Lookup(rows, 'upvote the post vote')[0].id, 'b');
  });

  it('scanControls and notice read forms and flash banners', () => {
    const c = scanControls('<form action="/a" method="post"><textarea name="t">hi</textarea><input type="checkbox" name="x"></form>');
    assert.deepEqual(c.forms[0].fields, { t: 'hi' });
    assert.deepEqual(notice('<div role="status" class="flash ok">Saved</div><main></main>'), ['Saved', false]);
  });
});

describe('capture fixes', () => {
  it('tracker patterns match tokens, not substrings', () => {
    assert.equal(shouldCapture('Document', 'http://127.0.0.1:8102/forum/f/chess'), true);
    assert.equal(shouldCapture('Fetch', 'https://shop.example/shopping/collections/orders/1/tracking-info'), true);
    assert.equal(shouldCapture('Fetch', 'https://www.google-analytics.com/g/collect?v=2'), false);
    assert.equal(shouldCapture('Fetch', 'https://example.com/rum'), false);
  });

  it('persists the POST hop of a redirect (PRG) with its 3xx and Location', async () => {
    const db = createIsolatedDb();
    db.prepare(`INSERT INTO browser_sessions (id, browser_name, started_at) VALUES (1, 'b', 'x')`).run();
    db.prepare(`INSERT INTO target_sessions (id, browser_session_id, target_id, target_type, attached_at) VALUES (1, 1, 'T', 'page', 'x')`).run();
    const ni = new NetworkInspector({ capture: { dedupeApiMs: 0, dedupeDocMs: 0 } }, db);
    const send = async (m) => (m === 'Network.getResponseBody' ? { body: '<div role="status">Done</div><main></main>' } : {});
    ni.attachToSession({ sessionId: 'S', browserSessionId: 1, targetSessionDbId: 1, cdpSend: send });
    const ev = (method, params) => ni.handleSessionEvent({ sessionId: 'S', method, params });
    ev('Network.requestWillBeSent', { requestId: 'r1', type: 'Document', timestamp: 2e9, request: { url: 'http://h/items', method: 'POST', headers: {}, postData: 'a=1' } });
    ev('Network.requestWillBeSent', { requestId: 'r1', type: 'Document', timestamp: 2e9, request: { url: 'http://h/items/5', method: 'GET', headers: {} },
      redirectResponse: { status: 302, headers: { Location: '/items/5' }, mimeType: 'text/html' } });
    ev('Network.responseReceived', { requestId: 'r1', response: { status: 200, headers: { 'content-type': 'text/html' }, mimeType: 'text/html' } });
    ev('Network.loadingFinished', { requestId: 'r1', timestamp: 2e9 });
    await ni.flush('S');
    const rows = db.prepare(`SELECT nr.method, nr.request_body, resp.status_code FROM network_requests nr JOIN network_responses resp ON resp.network_request_id = nr.id ORDER BY nr.id`).all();
    assert.deepEqual(rows, [{ method: 'POST', request_body: 'a=1', status_code: 302 }, { method: 'GET', request_body: null, status_code: 200 }]);
    const rec = readRecording(db, { targetSessionIds: [1] });
    assert.equal(rec.entries[0].location, '/items/5');
    assert.deepEqual(rec.landings.get('POST http://h/items'), ['ok', 'Done']);
  });
});

describe('RecallService', () => {
  it('stores cards per store, latest wins, and renders lookup / unknown-card outputs like the harness', async () => {
    const db = createIsolatedDb();
    const svc = new RecallService(db, new EventEmitter());
    const card = { id: 'shop-abc123', site: 'shop', method: 'GET', url_pattern: '/orders', origin: 'http://h', body_type: '', params: [], csrf: null, effect: 'page GET from page ?', success: { status: 200 }, page: '' };
    svc.addCards('ep1', [card]);
    svc.addCards('ep1', [{ ...card, effect: 'page GET from page /' }]);
    await svc.bind('s1', { stores: ['ep1'] });
    assert.match(svc.lookup('s1', { site: 'shop', intent: 'orders' }), /effect: page GET from page \/$/m);
    assert.equal(svc.lookup('s1', { site: 'forum', intent: 'x' }), "no cards recorded for site 'forum'; sites with cards: shop");
    assert.equal(await svc.replay('s1', { card_id: 'nope', params: {} }), "error: unknown card_id 'nope'");
    svc.addCards('lib', [{ ...card, effect: 'page GET from page /lib' }]);  // written last, but listed first below
    await svc.bind('s3', { stores: ['lib', 'ep1'] });
    assert.match(svc.lookup('s3', { site: 'shop', intent: 'orders' }), /effect: page GET from page \/$/m);
    await svc.bind('s4', { stores: ['ep1', 'lib'] });
    assert.match(svc.lookup('s4', { site: 'shop', intent: 'orders' }), /effect: page GET from page \/lib$/m);
    await svc.bind('s2', { stores: ['other'] });
    assert.equal(svc.lookup('s2', { site: 'shop', intent: 'orders' }), "no cards recorded for site 'shop'");
  });
});

describe('replay success check (replay.py ack_pattern / signal_ok)', () => {
  it('needs the recorded message: fixed words in order, slots = values sent, names and quoted titles variable', async () => {
    const { signalOk } = await import('../daemon/recall-replay.js');
    assert.ok(!signalOk('Product saved', ['Product was not saved']));
    assert.ok(!signalOk('Product {name} saved', ['Product was not saved'], { name: 'Lamp' }));
    assert.ok(signalOk('Product {name} saved', ['Product  lamp saved'], { name: 'Lamp' }));
    assert.ok(signalOk('Order #{order_id} was canceled', ['Order #1646 was canceled'], { order_id: 1646 }));
    assert.ok(signalOk('Conversation “30% off” moved to Trash', ['Conversation “Hello” moved to Trash']));
    assert.ok(!signalOk('Conversation “30% off” moved to Trash', ['Conversation could not be moved to Trash']));
    assert.ok(signalOk('You are now connected with Ann Lee', ['You are now connected with Mary Ann Smith']));
    assert.ok(signalOk('Added {qty} x Blue Mug to your cart', ['Added 3 x Red Lamp to your cart']));
    assert.ok(signalOk('Subscribed to f/gardening', ['Subscribed to f/cooking']));
    assert.ok(!signalOk('Saved', []) && signalOk('ok', ['anything']));
    assert.ok(signalOk('Verified: Add a recovery phone number', ['Verified: Confirm your new email address']));
    assert.ok(!signalOk('Verified: Add a recovery phone number', ['Not verified: wrong code']));
    assert.ok(!signalOk('Verified: Add a recovery phone number', ['Verified:']));
    assert.ok(!signalOk('Coupon created: {code}', ['Coupon created: OTHER'], { code: 'SAVE10' }));
  });
});

describe('durable response bodies', () => {
  it('enables Network with durable messages (bodies survive navigation), plain enable as fallback or when off', async () => {
    const { TargetSessionManager } = await import('../daemon/target-session-manager.js');
    const calls = [];
    const cdp = (fail) => ({ send: async (m, p) => { calls.push(p); if (fail && p.enableDurableMessages) throw new Error('unknown'); return {}; } });
    await new TargetSessionManager({ capture: {} }, null)._enableNetwork(cdp(false), 'S');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].enableDurableMessages, true);
    assert.ok(calls[0].maxTotalBufferSize > 0);
    calls.length = 0;
    await new TargetSessionManager({ capture: {} }, null)._enableNetwork(cdp(true), 'S');
    assert.deepEqual(calls.slice(1), [{}]);
    calls.length = 0;
    await new TargetSessionManager({ capture: { durableBodyBufferBytes: 0 } }, null)._enableNetwork(cdp(false), 'S');
    assert.deepEqual(calls, [{}]);
  });
});

describe('regex escaping', () => {
  it('escapes values with "-" or "." for unicode-flag patterns (a notice slot from a post title)', async () => {
    const { escRe } = await import('../knowledge/cards.js');
    const v = 'Beginner question about long-term results. Curious? (yes) [1] {2} a/b \\ $ ^ * + |';
    assert.ok(new RegExp(`^${escRe(v)}$`, 'u').test(v));
    assert.ok(new RegExp(`^${escRe(v)}$`).test(v));
  });
});

describe('precondition headers (If-Match / Idempotency-Key)', () => {
  const O = 'http://h';
  const page = (v) => `<html><body><main><h1>Ann</h1><div id="actions" data-version="${v}"><button>Book</button></div></main></body></html>`;
  const write = (headers) => ({
    site: 'net', method: 'POST', url: `${O}/api/hiring/applications/632/interview`, kind: 'fetch',
    headers: { 'content-type': 'application/json', ...headers }, body: '{"slot_id": 12}', status: 200, location: '',
    resp_type: 'application/json', resp: '{"ok": true, "message": "Interview booked", "version": 4}',
    referer: `${O}/hiring/applications/632`,
  });
  const rec = (headers) => ({ entries: [write(headers)], pages: [page(3)], pageUrls: [`${O}/hiring/applications/632`], landings: new Map() });

  it('a card records If-Match as a precondition read from the page attribute; no header -> no precond key', () => {
    const [c] = buildCards(rec({ 'if-match': '3' }));
    assert.deepEqual(c.precond, [{ header: 'if-match', example: '3', from: 'page', path: '/hiring/applications/{application_id}', sel: '#actions[data-version]', attr: 'data-version' }]);
    assert.match(renderCard(c), /^precondition: header If-Match = the record's current version <- page \/hiring\/applications\/\{application_id\} #actions\[data-version\] \(read fresh on replay unless you pass params\["If-Match"\]\)$/m);
    const [plain] = buildCards(rec({}));
    assert.equal('precond' in plain, false);
    assert.equal(plain.id, c.id); // same endpoint, same card id
    assert.doesNotMatch(renderCard(plain), /precondition/);
  });

  it('ETag of a GET, Idempotency-Key, unknown source; GET revalidation headers ignored', () => {
    const r = rec({ 'if-match': 'W/"abc9"', 'idempotency-key': 'k1' });
    r.validators = [{ url: `${O}/api/applications/632`, etag: 'W/"abc9"', last_modified: '' }];
    const [c] = buildCards(r);
    assert.deepEqual(c.precond.map((x) => [x.header, x.from, x.path]), [['if-match', 'etag', '/api/applications/{application_id}'], ['idempotency-key', 'new', undefined]]);
    assert.match(renderCard(c), /If-Match = the record's current version <- ETag of GET \/api\/applications\/\{application_id\}/);
    assert.match(renderCard(c), /Idempotency-Key = a new unique key per call \(generated on replay\)/);
    const [u] = buildCards({ ...rec({ 'if-match': '77' }), pages: [] });
    assert.match(renderCard(u), /If-Match = the record's current version \(source not recorded: read it and pass params\["If-Match"\]; e\.g\. '77'\)/);
    const get = { ...write({ 'if-none-match': '"x"' }), method: 'GET', url: `${O}/api/x?q=1`, body: '' };
    assert.equal('precond' in buildCards({ entries: [get], pages: [], landings: new Map() })[0], false);
  });

  /** A server with record versions: the write needs If-Match = the current version (428 without, 412 when stale). */
  class VersionedPage {
    constructor() { this.version = { 632: 7, 640: 2 }; this.sent = []; }
    async url() { return O + '/hiring'; }
    async goto() {}
    async evaluate(fn, arg) {
      const { FETCH_JS: F } = await import('../daemon/replay-page-js.js');
      const { VALIDATOR_JS: V } = await import('../daemon/recall-replay.js');
      if (fn === V) {
        const id = arg.url.split('/').pop();
        if (!(id in this.version)) return { status: 404, value: null };
        assert.equal(arg.sel, '#actions[data-version]');
        return { status: 200, value: String(this.version[id]) };
      }
      if (fn === F) {
        this.sent.push(arg.headers);
        const id = arg.url.split('/').at(-2);
        const h = arg.headers['If-Match'];
        const j = (status, o) => ({ status, redirected: false, url: arg.url, ctype: 'application/json', text: JSON.stringify(o), len: 0 });
        if (h === undefined) return j(428, { ok: false, error: 'If-Match header with the current version is required' });
        if (h !== String(this.version[id])) return j(412, { ok: false, error: 'Version conflict' });
        this.version[id] += 1;
        return j(200, { ok: true, message: 'Interview booked', version: this.version[id] });
      }
      throw new Error('no render');
    }
  }

  it('replay reads the current version fresh (stale recorded 3 -> 7) and gets 200; a passed value is used as is', async () => {
    const { replay } = await import('../daemon/recall-replay.js');
    const [c] = buildCards(rec({ 'if-match': '3' }));
    const pg = new VersionedPage();
    let r = await replay(pg, c, { application_id: 632, slot_id: 12 });
    assert.equal(r.status, 200);
    assert.equal(r.ok, true);
    assert.deepEqual(r.precond, { 'If-Match': '7' });
    r = await replay(pg, c, { application_id: 632, slot_id: 13 }); // the version moved on: read again
    assert.equal(r.status, 200);
    assert.equal(pg.sent[1]['If-Match'], '8');
    r = await replay(pg, c, { application_id: 640, slot_id: 14, 'If-Match': '1' }); // caller's (stale) value: no override
    assert.equal(r.status, 412);
    r = await replay(pg, c, { application_id: 640, slot_id: 14, if_match: 2 });
    assert.equal(r.status, 200);
  });

  it('replay errors clearly (no request sent) when the version cannot be read or its source is unknown', async () => {
    const { replay } = await import('../daemon/recall-replay.js');
    const pg = new VersionedPage();
    const [c] = buildCards(rec({ 'if-match': '3' }));
    let r = await replay(pg, c, { application_id: 999, slot_id: 12 });
    assert.equal(r.status, null);
    assert.match(r.error, /could not read the current If-Match value \(GET \/hiring\/applications\/999 returned 404\); pass params\["If-Match"\] .*\(no request sent\)/);
    const [u] = buildCards({ ...rec({ 'if-match': '3' }), pages: [] });
    r = await replay(pg, u, { application_id: 632, slot_id: 12 });
    assert.match(r.error, /needs header If-Match .* source was not recorded; pass params\["If-Match"\]/);
    assert.equal(pg.sent.length, 0);
    r = await replay(pg, u, { application_id: 632, slot_id: 12, 'If-Match': '7' });
    assert.equal(r.status, 200);
  });
});
