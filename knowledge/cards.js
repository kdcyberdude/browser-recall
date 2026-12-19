/**
 * knowledge/cards.js
 *
 * Endpoint cards: the compact, replayable description of one recorded request that the agent model sees through
 * the recall_lookup MCP tool. Port of recall_agent/harness/recorder.py (build_cards, render_card, BM25 lookup);
 * card ids, card text and lookup ranking are meant to be byte-identical to the Python version so that a model
 * trained on the Python harness transfers. Input is a list of recorded entries (see card-source.js, which reads
 * them from recall.db).
 *
 * entry: { site, method, url, kind ('xhr'|'fetch'|'document'), headers (lowercase names), body, status,
 *          location, resp_type, resp, referer }
 */

import { createHash } from 'node:crypto';
import {
  pyDumps, pyRepr, pyListRepr, pySorted, pySlice, htmlUnescape, unquote, parseQsl, urlsplit,
} from './pyfmt.js';

export const CSRF_RE = /csrf|xsrf|authenticity|form_key|^_token$/i;
/** Request-specific headers a write needs fresh per call (optimistic concurrency, idempotency). */
export const PRECOND_RE = /^(if-match|if-none-match|if-unmodified-since|(x-)?idempotency-key)$/i;
const VERSION_NAME_RE = /version|etag|revision|^data-rev$|lock/i;
export const ID_RE = /^(\d+|(?=.*\d)[0-9a-f]{8,}|[0-9a-f-]{36})$/i;
export const MAX_CARD_CHARS = 1200;
const ID_NAME_RE = /(^|[_\-.])ids?$/i;
const CAMEL_ID_RE = /[a-z]Ids?$/;
const GRAPHQL_KEYS = new Set(['operationName', 'query', 'extensions']);
const W = '[\\p{L}\\p{N}_]';

export function pyType(v) {
  if (typeof v === 'boolean') return 'bool';
  if (typeof v === 'number' && Number.isInteger(v)) return 'int';
  if (typeof v === 'string' && /^-?\d+$/.test(v)) return 'int';
  if (typeof v === 'number') return 'float';
  if (typeof v === 'string' && /^-?\d+\.\d+$/.test(v)) return 'float';
  if (Array.isArray(v)) return 'array';
  if (v !== null && typeof v === 'object') return 'object';
  return 'str';
}

function parseMultipart(body) {
  const out = {};
  for (const m of body.matchAll(/name="([^"]+)"\r?\n\r?\n([\s\S]*?)\r?\n--/g)) out[m[1]] = m[2];
  return out;
}

function singular(seg) {
  seg = seg.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'item';
  return seg.endsWith('s') && seg.length > 3 ? seg.slice(0, -1) : seg;
}

/** Template a related path (redirect, referring page); see recorder.py _templ. */
function templ(path, byVal, byPos = new Map()) {
  return path.split('/').map((s, i) => {
    if (byPos.has(i) && byPos.get(i)[0] === s) return `{${byPos.get(i)[1]}}`;
    if (byVal[s] !== undefined) return `{${byVal[s]}}`;
    if (ID_RE.test(s)) return '{id}';
    return s;
  }).join('/');
}

function isIdName(k) {
  return ID_NAME_RE.test(k) || CAMEL_ID_RE.test(k);
}

export function sval(v) {
  return typeof v === 'string' ? v : pyDumps(v, { sortKeys: true });
}

export function patternRe(p) {
  const parts = p.split(/\{[^}]+\}/);
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\\/-]/g, '\\$&');
  return new RegExp('^' + parts.map(esc).join('[^/]+') + '$');
}

// ── HTML controls scan (recorder.py _Controls) ──────────────────────────────

const TAG_RE = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<![^>]*>|<\?[^>]*>|<(\/?)([a-zA-Z][^\s\/>]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
const ATTR_RE = /([^\s"'>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;

function parseAttrs(s) {
  const a = {};
  for (const m of s.matchAll(ATTR_RE)) {
    const k = m[1].toLowerCase();
    if (k in a) continue;
    const v = m[2] ?? m[3] ?? m[4];
    a[k] = v === undefined ? null : htmlUnescape(v);
  }
  return a;
}

/** One HTML page: forms (action, method, fields, options), prefilled values, entity link paths. */
export function scanControls(html) {
  const c = { forms: [], values: new Set(), hrefs: new Set(), hrefList: [] };
  let form = null, select = null, opt = null, ta = null, chrome = 0;
  const set = (name, v) => {
    if (v) c.values.add(v);
    if (form && name && !(name in form.fields)) form.fields[name] = v;
  };
  const closeOpt = () => {
    const v = opt.value !== null ? opt.value : opt.text.trim();
    if (select.first === null) select.first = v;
    select.opts.push(v);
    if (opt.selected && select.sel === null) select.sel = v;
    opt = null;
  };
  const data = (d) => {
    if (opt) opt.text += d;
    if (ta) ta.text += d;
  };
  let pos = 0;
  TAG_RE.lastIndex = 0;
  for (;;) {
    const m = TAG_RE.exec(html);
    const end = m ? m.index : html.length;
    if (end > pos) data(htmlUnescape(html.slice(pos, end)));
    if (!m) break;
    pos = TAG_RE.lastIndex;
    if (m[2] === undefined) continue; // comment / doctype
    const tag = m[2].toLowerCase();
    if (m[1]) { // end tag
      if (tag === 'header' || tag === 'nav') chrome = Math.max(0, chrome - 1);
      else if (tag === 'option' && opt) closeOpt();
      else if (tag === 'select' && select) {
        if (opt) closeOpt();
        const s = select; select = null;
        set(s.name, s.sel !== null ? s.sel : (s.first || ''));
        if (form && s.name && !(s.name in form.options)) form.options[s.name] = s.opts.filter((o) => o !== '');
      } else if (tag === 'textarea' && ta) {
        const t = ta; ta = null;
        set(t.name, t.text);
      } else if (tag === 'form') form = null;
      continue;
    }
    const a = parseAttrs(m[3] || '');
    if (tag === 'script' || tag === 'style') { // CDATA content: skip to the end tag
      const close = html.toLowerCase().indexOf(`</${tag}`, pos);
      pos = close < 0 ? html.length : close;
      TAG_RE.lastIndex = pos;
      continue;
    }
    if (tag === 'header' || tag === 'nav') chrome += 1;
    else if (tag === 'a' && a.href && !chrome) {
      const p = urlsplit(a.href).path;
      if (p.startsWith('/')) {
        const segs = p.split('/').map(unquote);
        const key = JSON.stringify(segs);
        if (!c.hrefs.has(key)) { c.hrefs.add(key); c.hrefList.push(segs); }
      }
    } else if (tag === 'form') {
      form = { action: a.action ?? null, method: (a.method || 'get').toLowerCase(), fields: {}, options: {} };
      c.forms.push(form);
    } else if (tag === 'input') {
      const t = (a.type || 'text').toLowerCase();
      if (['submit', 'button', 'image', 'file', 'reset'].includes(t) || ((t === 'checkbox' || t === 'radio') && !('checked' in a))) continue;
      set(a.name, a.value || ((t === 'checkbox' || t === 'radio') ? 'on' : ''));
    } else if (tag === 'select') {
      select = { name: a.name ?? null, first: null, sel: null, opts: [] };
    } else if (tag === 'option' && select) {
      if (opt) closeOpt();
      opt = { value: a.value ?? null, text: '', selected: 'selected' in a };
    } else if (tag === 'textarea') {
      ta = { name: a.name ?? null, text: '' };
    }
  }
  return c;
}

// ── notices (replay.py notices / notice) ────────────────────────────────────

const NOTICE_RE = /<(div|p|span|section|output|aside)\b([^>]*)>([\s\S]*?)<\/\1>/gi;
const ERR_CLASS = /class=["'][^"']*(?<![\w-])(err|error|danger)(?![\w-])/i;
export const HIDDEN_ATTR = /(^|\s)(hidden|aria-hidden=["']true["'])(?=[\s=>\/]|$)|style=["'][^"']*(display\s*:\s*none|visibility\s*:\s*hidden)|class=["'][^"']*(?<![\w-])hidden(?![\w-])/i;

/** Status/error messages an HTML page shows outside <main>: [[text, isError]] (source-only reading). */
export function notices(body) {
  const m = /<main\b/i.exec(body);
  const head = m ? body.slice(0, m.index) + body.slice(body.toLowerCase().lastIndexOf('</main>')) : '';
  const out = [];
  for (const t of head.matchAll(NOTICE_RE)) {
    const attrs = t[2];
    if (!/role=["'](status|alert)["']|id=["']flash["']|class=["'][^"']*\bflash\b/i.test(attrs) || HIDDEN_ATTR.test(attrs)) continue;
    const text = htmlUnescape(t[3].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
    if (text) out.push([pySlice(text, 300), /role=["']alert["']/i.test(attrs) || ERR_CLASS.test(attrs)]);
  }
  return out;
}

export function notice(body) {
  const n = notices(body);
  return n.length ? n[0] : ['', false];
}

// ── build_cards ─────────────────────────────────────────────────────────────

function parseEntry(e) {
  const u = urlsplit(e.url);
  const ctype = e.headers['content-type'] || '';
  let body = {}, bodyType = '';
  if (e.body) {
    if (ctype.includes('json')) {
      bodyType = 'json';
      try { body = JSON.parse(e.body); } catch { body = {}; }
      if (body === null || typeof body !== 'object' || Array.isArray(body)) body = {};
    } else if (ctype.includes('multipart')) {
      bodyType = 'form'; body = parseMultipart(e.body);
    } else {
      bodyType = 'form';
      body = {};
      for (const [k, v] of parseQsl(e.body)) body[k] = v; // dict(): last value wins, first position kept
    }
  }
  let op = null;
  if (bodyType === 'json') {
    for (const k of ['operationName', 'method']) {
      if (typeof body[k] === 'string' && body[k]) { op = body[k]; break; }
    }
  }
  return { e, u, segs: u.path.split('/').map(unquote), query: parseQsl(u.query), body, bodyType, op };
}

function csrfSource(pages, field, value, cookies) {
  if (value) {
    const found = [];
    for (const html of [...pages].reverse()) {
      let from = 0;
      for (;;) {
        const i = html.indexOf(value, from);
        if (i < 0) break;
        from = i + value.length;
        const tag = html.slice(html.lastIndexOf('<', i), html.indexOf('>', i) + 1);
        const m = /name="([^"]+)"/.exec(tag);
        if (m && (tag.startsWith('<meta') || tag.startsWith('<input'))) {
          const el = tag.slice(1, tag.indexOf(' '));
          found.push([m[1] === field ? 0 : el === 'meta' ? 1 : 2, `${el}[name="${m[1]}"]`]);
        }
      }
    }
    if (found.length) {
      found.sort((a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
      return found[0][1];
    }
    for (const [k, v] of Object.entries(cookies)) if (v === value) return `cookie:${k}`;
  }
  return `input[name="${field}"]`;
}

/** Escape for a RegExp (also valid with the `u` flag, which rejects `\-`). */
export function escRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\\/]/g, '\\$&');
}

/** A recorded success message with this request's param values as {name} slots. */
function noticeTemplate(msg, params) {
  const vals = params.map((p) => [sval(p.example), p.name]).filter(([v]) => v.trim())
    .map((x, i) => [...x, i]).sort((a, b) => b[0].length - a[0].length || a[2] - b[2]);
  for (const [v, name] of vals) {
    msg = msg.replace(new RegExp(`(?<!${W})${escRe(v)}(?!${W})`, 'gu'), () => `{${name}}`);
  }
  return msg;
}

/** `If-Match: "3"` / `W/"3"` -> ['3', '"{}"'] (core value, format; format null when the header is the bare value). */
function validatorCore(v) {
  const core = v.replace(/^W\//, '').replace(/^"(.*)"$/, '$1');
  return [core, core && core !== v ? v.replace(core, '{}') : null];
}

/**
 * Where a precondition header's recorded value came from (card.precond entry): a page attribute holding the record's
 * version (data-version on the referring page first), the ETag / Last-Modified of a GET, a version field of a GET's
 * JSON, a fresh key per call (Idempotency-Key), the literal `*`, or unknown (from: null). Paths are templated with
 * the request's path params so replay can read the same record's current value.
 */
function precondSource(h, v, { pages, pageUrls, validators, gets, referer, tpl }) {
  const out = { header: h, example: v };
  if (/idempotency-key$/.test(h)) return { ...out, from: 'new' };
  if (v.trim() === '*') return { ...out, from: 'literal' };
  const [core, fmt] = validatorCore(v.trim());
  if (!core) return { ...out, from: null };
  for (const x of [...validators].reverse()) {
    const hit = h === 'if-unmodified-since' ? x.last_modified === v : x.etag && validatorCore(x.etag)[0] === core;
    if (hit) return { ...out, from: h === 'if-unmodified-since' ? 'last-modified' : 'etag', path: tpl(urlsplit(x.url).path) };
  }
  if (h === 'if-unmodified-since') return { ...out, from: null };
  const order = pages.map((html, i) => [html, urlsplit(pageUrls[i] || '').path]).filter(([html]) => html).reverse();
  order.sort((a, b) => (b[1] === referer) - (a[1] === referer)); // the referring page first, then the latest
  for (const [html, path] of order) {
    if (!path) continue;
    for (const m of html.matchAll(/<([a-zA-Z][\w-]*)\b((?:[^>"']|"[^"]*"|'[^']*')*)>/g)) {
      const a = parseAttrs(m[2]);
      const attr = Object.keys(a).find((k) => VERSION_NAME_RE.test(k) && a[k] !== null && validatorCore(a[k].trim())[0] === core);
      if (!attr) continue;
      const sel = (a.id && /^[A-Za-z][\w-]*$/.test(a.id) ? '#' + a.id : m[1].toLowerCase()) + `[${attr}]`;
      return { ...out, from: 'page', path: tpl(path), sel, attr, ...(fmt ? { fmt } : {}) };
    }
  }
  for (const g of [...gets].reverse()) {
    let rj;
    try { rj = JSON.parse(g.e.resp); } catch { continue; }
    if (!rj || typeof rj !== 'object' || Array.isArray(rj)) continue;
    const key = Object.keys(rj).find((k) => VERSION_NAME_RE.test(k) && ['string', 'number'].includes(typeof rj[k]) && String(rj[k]) === core);
    if (key) return { ...out, from: 'json', path: tpl(g.u.path), key, ...(fmt ? { fmt } : {}) };
  }
  return { ...out, from: null };
}

/**
 * Turn recorded entries into endpoint cards (slot-less inference, as in real use; recorder.py build_cards with
 * slot_hints=False).
 * @param {{ entries: object[], pages: string[], pageUrls?: string[], landings: Map<string, [string, string]>,
 *           cookies: object, note?: string }} rec
 * @returns {object[]}
 */
export function buildCards({ entries, pages, pageUrls = [], landings, cookies = {}, note = '', validators = [] }) {
  const byVal = Object.create(null); // slot hints off (real use has no task slots)
  const scans = pages.filter(Boolean).map(scanControls);
  // a filter page echoing its own query (?milestone=v2.1 selecting v2.1) is not a prefilled value
  const prefilled = new Set(pages.flatMap((h, i) => {
    if (!h) return [];
    const own = new Set(parseQsl(urlsplit(pageUrls[i] || '').query).map(([, v]) => v));
    return [...scanControls(h).values].filter((v) => !own.has(v));
  }));
  const hrefs = scans.flatMap((s) => s.hrefList);
  const forms = scans.flatMap((s) => s.forms);
  const parsed = entries.map(parseEntry);

  const literal = (x, i) => { const s = x.segs[i]; return !!s && !(s in byVal) && !ID_RE.test(s); };
  const shape = (x, i) => JSON.stringify([x.e.method,
    x.segs.map((s, j) => (j === i ? '*' : ID_RE.test(s) ? '{id}' : s)),
    pySorted(x.query.map(([k]) => k)), pySorted(Object.keys(x.body)), x.op]);
  const candidate = (x, i) => literal(x, i) && !(i + 1 < x.segs.length && ID_RE.test(x.segs[i + 1]));
  const verbLike = (x, i) => i === x.segs.length - 1 && /^[a-z]+$/.test(x.segs[i]);

  const seen = new Map();
  for (const x of parsed) {
    for (let i = 0; i < x.segs.length; i++) {
      if (candidate(x, i)) {
        const k = shape(x, i);
        if (!seen.has(k)) seen.set(k, new Set());
        seen.get(k).add(x.segs[i]);
      }
    }
  }
  const slug = (x, i) => {
    const s = x.segs[i], segs = x.segs;
    if (!candidate(x, i)) return false;
    if ((seen.get(shape(x, i))?.size ?? 0) >= (verbLike(x, i) ? 3 : 2)) return true;
    if (s.length < 3 || !note) return false;
    if (i > 1 && segs[i - 1] && new RegExp(`(?<![\\w-])${escRe(segs[i - 1] + '/' + s)}(?![\\w-])`, 'i').test(note)) return true;
    if (verbLike(x, i) || !new RegExp(`(?<![\\w-])${escRe(s)}(?![\\w-])`, 'i').test(note)) return false;
    const pre = segs.slice(0, i);
    return hrefs.some((h) => h.length > i && pre.every((p, j) => h[j] === p) && h[i] && h[i] !== s);
  };

  const cards = new Map();
  const values = new Map();
  for (const x of parsed) {
    const { e, u } = x;
    const params = [], segsOut = [], used = new Set(), byPos = new Map();
    let prev = 'item';
    x.segs.forEach((seg, i) => {
      let name;
      if (seg && seg in byVal) name = byVal[seg];
      else if (seg && ID_RE.test(seg)) name = `${singular(prev)}_id`;
      else if (seg && slug(x, i)) name = `${singular(prev)}_slug`;
      else { segsOut.push(seg); prev = seg || prev; return; }
      const base = name; let n = 2;
      while (used.has(name)) { name = `${base}_${n}`; n += 1; }
      used.add(name);
      params.push({ name, source: 'path', type: pyType(seg), example: seg, required: true });
      segsOut.push(`{${name}}`);
      byPos.set(i, [seg, name]);
    });
    const pattern = segsOut.join('/') || '/';
    let csrf = null;
    for (const [k, v] of x.query) params.push({ name: k, source: 'query', type: pyType(v), example: v, required: v in byVal });
    for (const [k, v] of Object.entries(x.body)) {
      if (CSRF_RE.test(k)) { csrf = { in: 'body', field: k, from: csrfSource(pages, k, String(v), cookies) }; continue; }
      params.push({ name: k, source: x.bodyType, type: pyType(v), example: v, required: String(v) in byVal });
    }
    for (const [h, v] of Object.entries(e.headers)) {
      if (CSRF_RE.test(h) && csrf === null) csrf = { in: 'header', field: h, from: csrfSource(pages, h, v, cookies) };
    }
    const valsBy = Object.assign(Object.create(null), Object.fromEntries([...byPos.values()]), byVal);
    const precond = [];
    if (e.method !== 'GET' && e.method !== 'HEAD') { // on a GET these are the browser's own cache revalidation
      const gets = parsed.filter((g) => g.e.method === 'GET' && g.e.resp);
      const tpl = (p) => templ(p, valsBy, byPos);
      for (const [h, v] of Object.entries(e.headers)) {
        if (PRECOND_RE.test(h)) precond.push(precondSource(h, v, { pages, pageUrls, validators, gets, referer: urlsplit(e.referer || '').path, tpl }));
      }
    }
    const success = { status: e.status };
    if (e.location) {
      success.redirect = templ(urlsplit(e.location).path, valsBy, byPos);
      const [kind, msg] = landings.get(`${e.method} ${e.url}`) ?? ['', ''];
      if (kind === 'ok') success.notice = noticeTemplate(msg, params);
    }
    if ((e.resp_type || '').includes('json')) {
      try {
        const rj = JSON.parse(e.resp);
        if (rj && typeof rj === 'object' && !Array.isArray(rj)) {
          success.json = Object.fromEntries(Object.entries(rj).filter(([, v]) => typeof v === 'boolean'));
          success.keys = Object.keys(rj).slice(0, 8);
        }
      } catch { /* not JSON */ }
    }
    const ref = urlsplit(e.referer || '').path;
    const kind = e.kind === 'document' && e.method !== 'GET' ? 'form POST' : (e.kind === 'document' ? 'page GET' : e.kind);
    let effect = `${kind} from page ${ref ? templ(ref, valsBy, byPos) : '?'}`;
    if (note) effect += `; recorded for: "${pySlice(note, 160)}"`;
    const key = `${e.method} ${pattern} ${pyListRepr(pySorted(params.map((p) => p.name)))}` + (x.op ? ` op=${x.op}` : '');
    const cid = e.site + '-' + createHash('sha1').update(key, 'utf8').digest('hex').slice(0, 6);
    if (!values.has(cid)) values.set(cid, new Map());
    const vmap = values.get(cid);
    for (const p of params) {
      if (!vmap.has(p.name)) vmap.set(p.name, new Set());
      vmap.get(p.name).add(sval(p.example));
    }
    cards.set(cid, { // like a Python dict, re-setting a key keeps its first position (latest value wins)
      id: cid, site: e.site, method: e.method, url_pattern: pattern, origin: `${u.scheme}://${u.netloc}`,
      body_type: x.bodyType, params, csrf, effect, success, page: ref, ...(precond.length ? { precond } : {}),
    });
  }
  for (const c of cards.values()) mark(c, values.get(c.id), prefilled, forms);
  return [...cards.values()];
}

/** Set required / default / options on query and body params (recorder.py _mark). */
function mark(c, values, prefilled, forms) {
  const names = Object.fromEntries(c.params.map((p) => [p.name, p.example]));
  const q = names.query;
  const graphql = c.body_type === 'json' && ('operationName' in names || (
    typeof q === 'string' && /^\s*(query|mutation|subscription|fragment)\b|^\s*\{/.test(q)));
  const rpc = c.body_type === 'json' && 'jsonrpc' in names;
  const protocol = new Set([...(graphql ? GRAPHQL_KEYS : []), ...(rpc ? ['jsonrpc', 'method', 'id'] : [])]);
  const entityFreeForm = c.body_type === 'form' && !['GET', 'HEAD'].includes(c.method) && !c.url_pattern.includes('{');
  const pre = patternRe(c.url_pattern);
  for (const f of forms) {
    const a = f.action || '';
    if (c.body_type !== 'form' || f.method !== c.method.toLowerCase() || !a || !pre.test(urlsplit(a).path)) continue;
    for (const p of c.params) {
      const opts = f.options[p.name];
      if (p.source === 'form' && opts && opts.length && !('options' in p) && !opts.some((o) => ID_RE.test(o))) p.options = opts;
    }
  }
  const defaults = {};
  if (entityFreeForm) {
    for (const f of forms) {
      const a = f.action || '';
      if (f.method === 'post' && a && urlsplit(a).path === c.url_pattern) {
        for (const [k, v] of Object.entries(f.fields)) if (!(k in defaults)) defaults[k] = v;
      }
    }
  }
  for (const p of c.params) {
    if (p.source === 'path' || p.required) continue;
    const seen = values?.get(p.name) ?? new Set();
    const ex = sval(p.example);
    if (protocol.has(p.name)) p.default = p.example;
    else if (graphql && p.name === 'variables') p.required = true;
    else if (isIdName(p.name) && ex !== '') p.required = true;
    else if (seen.size > 1 && ![...seen].every((v) => prefilled.has(v))) p.required = true;
    else if (seen.size <= 1 && defaults[p.name] === ex) p.default = p.example;
  }
}

// ── rendering and lookup ────────────────────────────────────────────────────

export function renderCard(c) {
  const ps = c.params.map((p) => {
    const ex = typeof p.example !== 'string' ? pyDumps(p.example) : pyRepr(pySlice(p.example, 40));
    const oneOf = p.options ? ',one of ' + p.options.slice(0, 40).join('|') + (p.options.length > 40 ? '|…' : '') : '';
    return `${p.name}(${p.source},${p.type}${p.required ? ',req' : ''}${p.slot ? ',slot=' + p.slot : ''}${oneOf},e.g. ${ex})`;
  });
  const lines = [`card ${c.id}: ${c.method} ${c.url_pattern}` + (c.body_type ? ` (${c.body_type} body)` : ''),
    'params: ' + (ps.length ? ps.join('; ') : 'none')];
  if (c.csrf) lines.push(`csrf: ${c.csrf.in} ${c.csrf.field} <- ${c.csrf.from} (auto-refreshed on replay)`);
  for (const x of c.precond || []) lines.push(precondLine(x));
  lines.push(`effect: ${c.effect}`);
  lines.push('check: ' + pyDumps(c.success, { compact: true }));
  const s = lines.join('\n');
  const cps = Array.from(s);
  return cps.length <= MAX_CARD_CHARS ? s : cps.slice(0, MAX_CARD_CHARS - 1).join('') + '…';
}

/** If-Match -> "If-Match" (header names are recorded lowercase). */
export function headerName(h) {
  return h.split('-').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join('-');
}

function precondLine(x) {
  const h = headerName(x.header);
  const what = x.header === 'if-unmodified-since' ? "the record's last-modified time" : "the record's current version";
  const pass = `params["${h}"]`;
  let src;
  if (x.from === 'new') return `precondition: header ${h} = a new unique key per call (generated on replay)`;
  if (x.from === 'literal') return `precondition: header ${h} = ${pyRepr(x.example)} (sent as recorded)`;
  if (x.from === 'page') src = `page ${x.path} ${x.sel}`;
  else if (x.from === 'etag') src = `ETag of GET ${x.path}`;
  else if (x.from === 'last-modified') src = `Last-Modified of GET ${x.path}`;
  else if (x.from === 'json') src = `"${x.key}" of GET ${x.path}`;
  else return `precondition: header ${h} = ${what} (source not recorded: read it and pass ${pass}; e.g. ${pyRepr(x.example)})`;
  return `precondition: header ${h} = ${what} <- ${src} (read fresh on replay unless you pass ${pass})`;
}

export function tokens(s) {
  return (s.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().match(/[a-z0-9]+/g) || []).filter((t) => t.length > 1);
}

export function cardText(c) {
  return [c.method, c.url_pattern.replaceAll('/', ' ').replaceAll('_', ' '), c.effect.replaceAll('_', ' '),
    c.params.map((p) => `${p.name} ${p.slot ?? ''} ${p.type === 'str' ? p.example : ''}`.replaceAll('_', ' ')).join(' '),
  ].join(' ');
}

/**
 * BM25 top-k over cards (recorder.py RecallStore.lookup). `rows` in store order: [{ card, text }].
 */
export function bm25Lookup(rows, intent, k = 5) {
  if (!rows.length) return [];
  const toks = rows.map((r) => tokens(r.text));
  const q = new Set(tokens(intent));
  const n = rows.length;
  const avgdl = toks.reduce((a, t) => a + t.length, 0) / n || 1;
  const df = new Map();
  for (const t of toks) for (const w of new Set(t)) df.set(w, (df.get(w) ?? 0) + 1);
  const scored = rows.map((r, i) => {
    const tf = new Map();
    for (const w of toks[i]) tf.set(w, (tf.get(w) ?? 0) + 1);
    let s = 0;
    for (const w of q) {
      if (!tf.has(w)) continue;
      const d = df.get(w), f = tf.get(w);
      s += Math.log(1 + (n - d + 0.5) / (d + 0.5)) * f * 2.2 / (f + 1.2 * (0.25 + 0.75 * toks[i].length / avgdl));
    }
    return [s, r.card];
  });
  scored.sort((a, b) => b[0] - a[0]);
  return scored.slice(0, k).map(([, c]) => c);
}
