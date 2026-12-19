/**
 * daemon/recall-replay.js
 *
 * Replay an endpoint card inside a live page over CDP (the page's own cookies, Origin and Referer) with a freshly
 * read CSRF token, and report what a sighted user would see. Port of recall_agent/harness/replay.py; the in-page
 * JS is shared byte-for-byte (replay-page-js.js). `page` is any object with url(), goto(url) and
 * evaluate(fnSource, arg) (see CdpPage).
 */

import { randomUUID } from 'node:crypto';
import { TOKEN_JS, FORM_JS, FETCH_JS, RENDER_JS, CSP } from './replay-page-js.js';
import { notices, patternRe, HIDDEN_ATTR, headerName } from '../knowledge/cards.js';
import { htmlUnescape, quoteAll, urlencode, urlsplit, pyDumps, pyRepr, pyListRepr, pySorted } from '../knowledge/pyfmt.js';

export const MAX_RESP = 800;
export const MAX_RESP_GET = 3000; // recall_agent harness config max_resp_get default
const MAX_BODY = 1_000_000;

/** A CDP page session as the page interface replay needs. */
export class CdpPage {
  /** @param {{ send: Function }} session  TargetSessionManager.getPageSession() result */
  constructor(session) { this.s = session; }

  async evaluate(fnSource, arg) {
    const r = await this.s.send('Runtime.evaluate', {
      expression: `(${fnSource})(${JSON.stringify(arg)})`, awaitPromise: true, returnByValue: true,
    }, 30_000);
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error(d.exception?.description?.split('\n')[0] ?? d.text ?? 'evaluate failed');
    }
    return r.result?.value;
  }

  async url() {
    try { return await this.evaluate('() => location.href', null); } catch { return ''; }
  }

  async goto(url) {
    await this.s.send('Page.navigate', { url }, 15_000);
    const end = Date.now() + 15_000;
    while (Date.now() < end) {
      try {
        const st = await this.evaluate('() => [location.href, document.readyState]', null);
        if (st && st[0] !== 'about:blank' && st[1] === 'complete') return;
      } catch { /* context destroyed mid-navigation */ }
      await new Promise((r) => setTimeout(r, 50));
    }
  }
}

function csp(html) {
  const m = /<head\b[^>]*>/i.exec(html);
  return m ? html.slice(0, m.index + m[0].length) + CSP + html.slice(m.index + m[0].length) : CSP + html;
}

async function render(page, html, links) {
  try { return await page.evaluate(RENDER_JS, [csp(html), links]); } catch { return null; }
}

// ── success-message check (replay.py ack_pattern / signal_ok) ──────────────

const ACK_TOKEN = /\{([^{}]*)\}|“[^”]*”|"[^"]*"|[^\s{“"]+|\S/g;
const NAME_RUN = '\\S+(?:\\s+\\S+)*?';
const reEscape = (s) => s.replace(/[\\^$.*+?()[\]{}|\/]/g, '\\$&');

/**
 * A recorded success message as a pattern for the whole shown message (replay.py ack_pattern): plain words fixed in
 * order (the first even when capitalised); a {param} slot is the value sent (any text if none); a quoted title is any
 * quoted text; a run of names / numbers / other tokens is any run of words; the text after a label ("Verified: …")
 * is any text when it holds no slot.
 */
export function ackPattern(recorded, values = null) {
  const parts = []; let first = true;
  for (const m of recorded.matchAll(ACK_TOKEN)) {
    const t = m[0]; const slot = m[1];
    if (slot !== undefined) {
      let v = values ? values[slot] : undefined;
      v = typeof v === 'string' ? v : (v === null || v === undefined || typeof v === 'object') ? null : pyDumps(v);
      parts.push(v && v.trim() ? v.trim().split(/\s+/).map(reEscape).join('\\s*') : '.+?');
    } else if ((t[0] === '“' || t[0] === '"') && t.length > 1) {
      const c = t[t.length - 1];
      parts.push(reEscape(t[0]) + '[^' + reEscape(c) + ']*' + reEscape(c));
    } else {
      const w = t.replace(/^[.,:;!?()[\]#]+|[.,:;!?()[\]#]+$/g, '');
      const fixed = !w || (/^[A-Za-z][A-Za-z'-]*$/.test(w) && (first || w[0] === w[0].toLowerCase()));
      if (fixed) parts.push(reEscape(t));
      else if (parts[parts.length - 1] !== NAME_RUN) parts.push(NAME_RUN);
      const rest = recorded.slice(m.index + t.length);
      if (t.endsWith(':') && /^\s/.test(rest) && rest.trim() && !/\{[^{}]*\}/.test(rest)) {
        parts.push('.+'); // "Verified: <what was verified>": the text after a label is the request's object
        break;
      }
    }
    first = false;
  }
  return parts.join('\\s*');
}

export function signalOk(recorded, shown, values = null) {
  if (recorded === 'ok') return shown.length > 0;
  const re = new RegExp('^(?:' + ackPattern(recorded, values) + ')$', 'i');
  return shown.some((t) => re.test(t.split(/\s+/).filter(Boolean).join(' ')));
}

// ── source-only text fallback (replay.py _text) ─────────────────────────────

const SKIP_INPUT = /type=["']?(hidden|submit|button|image|reset|file|checkbox|radio)\b/i;

function field(_m, attrs) {
  if (SKIP_INPUT.test(attrs)) return ' ';
  if (/type=["']?password\b/i.test(attrs)) return /\bvalue=["']?[^"'\s>]/.test(attrs) ? ' [••••] ' : ' ';
  const v = /\bvalue=(?:"([^"]*)"|'([^']*)'|([^\s>]+))/.exec(attrs);
  const val = v ? (v[1] ?? v[2] ?? v[3] ?? '') : '';
  return val.trim() ? ` [${val}] ` : ' ';
}

function selectText(_m, inner) {
  const opts = [...inner.matchAll(/<option\b([^>]*)>([\s\S]*?)(?=<option\b|<\/select>|$)/gi)];
  const pick = opts.find((o) => /\bselected\b/i.test(o[1])) ?? opts[0];
  return pick && pick[2].trim() ? ` [${pick[2].replace(/<[^>]+>/g, '').trim()}] ` : ' ';
}

function dropHidden(body) {
  const out = []; let pos = 0;
  for (const m of body.matchAll(/<(\w+)\b([^>]*)>/g)) {
    if (m.index < pos || !HIDDEN_ATTR.test(m[2])) continue;
    const end = body.toLowerCase().indexOf(`</${m[1].toLowerCase()}>`, m.index + m[0].length);
    out.push(body.slice(pos, m.index));
    pos = end < 0 ? body.length : end + m[1].length + 3;
  }
  return out.join('') + body.slice(pos);
}

export function sourceText(body, ctype, links = false) {
  if (ctype.includes('html')) {
    const m = /<main[\s\S]*?<\/main>/i.exec(body);
    body = m ? m[0] : body;
    body = body.replace(/<(script|style|template|noscript)\b[\s\S]*?<\/\1>/gi, ' ');
    body = dropHidden(body);
    if (links) {
      body = body.replace(/<a\b[^>]*?href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (_x, href, t) => (href.startsWith('/') ? `${t} [${href}]` : t));
    }
    body = body.replace(/\s+/g, ' ');
    body = body.replace(/<select\b[^>]*>([\s\S]*?)<\/select>/gi, selectText);
    body = body.replace(/<input\b([^>]*)>/gi, field);
    body = body.replace(/<\/t[dh]>/gi, ' | ');
    body = body.replace(/<br\s*\/?>|<\/(li|tr|p|h[1-6]|div|dt|dd|ul|ol|table|form|section|article|pre|blockquote|label)>/gi, '\n');
    body = htmlUnescape(body.replace(/<[^>]+>/g, ' ')).replaceAll(' ', ' ');
    body = body.replace(/[ \t\r\f\v]+/g, ' ');
    body = body.replace(/(\s*\|)*\s*\n\s*/g, '\n').trim();
  } else {
    body = body.replace(/\s+/g, ' ').trim();
  }
  return body;
}

const ID_KEY = /(^|[_\-.])ids?$|[a-z]Ids?$/;

function jsonText(body, keep) {
  const flat = body.replace(/\s+/g, ' ').trim();
  let j;
  try { j = JSON.parse(body); } catch { return flat; }
  if (!j || typeof j !== 'object' || Array.isArray(j)) return flat;
  const drop = Object.keys(j).filter((k) => ID_KEY.test(k) && !keep.has(k));
  if (!drop.length) return flat;
  return pyDumps(Object.fromEntries(Object.entries(j).filter(([k]) => !drop.includes(k))), { ensureAscii: false });
}

function clip(text, limit, isGet, lost = 0) {
  const cps = Array.from(text);
  if (cps.length <= limit && !lost) return text;
  let cut = cps.slice(0, limit);
  if (cps.length > limit && cut.slice(Math.floor(limit / 2)).includes('\n')) cut = cut.slice(0, cut.lastIndexOf('\n'));
  const more = cps.length - cut.length;
  const how = isGet ? 'add page=N or filter params to this GET replay, or browser_open the page and read it with browser_snapshot part=N'
    : 'browser_open the page to read the rest';
  return cut.join('') + `\n… [response cut: ${more} more chars of text${lost ? ' (and more of the raw response)' : ''} not shown; ${how}]`;
}

function coerce(v, typ, bodyType) {
  if (bodyType !== 'json' || typeof v !== 'string') return v;
  try {
    if (typ === 'int') { if (!/^\s*[-+]?\d+\s*$/.test(v)) throw new Error(); return parseInt(v, 10); }
    if (typ === 'float') { const f = Number(v); if (v.trim() === '' || Number.isNaN(f)) throw new Error(); return f; }
    if (typ === 'bool') return ['1', 'true', 'yes'].includes(v.toLowerCase());
    if (typ === 'object' || typ === 'array') return JSON.parse(v);
    return v;
  } catch { return v; }
}

// A precondition header's current value, read fresh in the page (its cookies): a response header of a GET, a field of
// a GET's JSON, or an attribute of an element on a page.
export const VALIDATOR_JS = `async ({url, from, sel, attr, key}) => {
  const r = await fetch(url, {credentials: 'same-origin', cache: 'no-store'});
  if (!r.ok) return {status: r.status, value: null};
  if (from === 'etag' || from === 'last-modified') return {status: r.status, value: r.headers.get(from)};
  const t = await r.text();
  if (from === 'json') {
    try { const v = JSON.parse(t)[key]; return {status: r.status, value: v === undefined || v === null ? null : String(v)}; }
    catch (e) { return {status: r.status, value: null}; }
  }
  const el = new DOMParser().parseFromString(t, 'text/html').querySelector(sel);
  return {status: r.status, value: el ? el.getAttribute(attr) : null};
}`;

/** The headers card.precond asks for: passed by the caller, else read fresh / generated. -> { headers } | { error } */
async function precondHeaders(page, card, origin, pathVals, passed) {
  const headers = {};
  for (const x of card.precond || []) {
    const h = headerName(x.header);
    let v = passed[x.header];
    const fmt = (s) => (x.fmt && !/^(W\/)?"/.test(s) ? x.fmt.replace('{}', s) : s);
    if (v !== undefined) { headers[h] = fmt(v); continue; }
    if (x.from === 'new') { headers[h] = randomUUID(); continue; }
    if (x.from === 'literal') { headers[h] = x.example; continue; }
    const ask = `pass params["${h}"] with the record's current value from a fresh read`;
    if (!x.from) return { error: `this write needs header ${h} (the record's current version) and its source was not recorded; ${ask} (no request sent)` };
    const path = x.path.replace(/\{([^}]+)\}/g, (m, n) => (n in pathVals ? quoteAll(String(pathVals[n])) : m));
    if (path.includes('{')) return { error: `cannot read ${h} for this record (${x.path}); ${ask} (no request sent)` };
    let r = null;
    try { r = await page.evaluate(VALIDATOR_JS, { url: origin + path, from: x.from, sel: x.sel, attr: x.attr, key: x.key }); } catch { /* below */ }
    if (!r || !r.value) {
      const why = !r ? 'read failed' : r.status >= 400 ? `GET ${path} returned ${r.status}` : `no ${x.sel ?? x.key ?? x.from} on ${path}`;
      return { error: `could not read the current ${h} value (${why}); ${ask} (no request sent)` };
    }
    headers[h] = fmt(r.value);
  }
  return { headers };
}

async function token(page, card) {
  try { return await page.evaluate(TOKEN_JS, [card.csrf.from, card.csrf.field]); } catch { return null; }
}

/**
 * @returns {Promise<{status, ok, url?, csrf_refreshed?, response?, error}>}
 */
export async function replay(page, card, params, origin = null, keepIds = new Set(), maxRespGet = MAX_RESP_GET) {
  origin = (origin || card.origin).replace(/\/+$/, '');
  try {
    return await _replay(page, card, params, origin, keepIds, maxRespGet);
  } catch (e) {
    return { status: null, ok: false, error: `${e.name || 'Error'}: ${String(e.message || e).split('\n')[0].slice(0, 200)}` };
  }
}

async function _replay(page, card, params, origin, keepIds, maxRespGet) {
  const isGet = card.method === 'GET' || card.method === 'HEAD';
  const byName = new Map(card.params.map((p) => [p.name, p]));
  const bySlot = new Map(card.params.filter((p) => p.slot).map((p) => [p.slot, p]));
  const vals = {}; const extra = [];
  const pre = new Set((card.precond || []).map((x) => x.header)); const passed = {};
  for (const [k, v] of Object.entries(params || {})) {
    const hk = k.toLowerCase().replaceAll('_', '-');
    if (pre.has(hk) && !byName.has(k) && v !== null && v !== undefined && v !== '') { passed[hk] = String(v); continue; }
    const p = byName.get(k) ?? bySlot.get(k);
    if (!p) {
      if (isGet) { extra.push([k, v === null || v === undefined ? '' : String(v)]); continue; }
      return { status: null, ok: false, error: `unknown param ${pyRepr(k)}; card params: ${pyListRepr(pySorted([...byName.keys()]))}` };
    }
    vals[p.name] = v;
  }
  const missing = card.params.filter((p) => (p.required || p.source === 'path') && !(p.name in vals)).map((p) => p.name);
  if (missing.length) return { status: null, ok: false, error: `missing required params: ${pyListRepr(missing)} (no request sent)` };
  for (const p of card.params) {
    if (p.options && p.name in vals) {
      const v = String(vals[p.name]);
      const hit = p.options.includes(v) ? v : p.options.find((o) => o.toLowerCase() === v.trim().toLowerCase());
      if (hit === undefined) {
        return { status: null, ok: false, error: `${p.name}=${pyRepr(v)} is not an allowed value; use one of ${pyListRepr(p.options)} (no request sent)` };
      }
      vals[p.name] = hit;
    }
  }
  for (const p of card.params) if (!(p.name in vals) && 'default' in p) vals[p.name] = p.default;

  let path = card.url_pattern;
  for (const p of card.params) if (p.source === 'path') path = path.replace(`{${p.name}}`, quoteAll(String(vals[p.name])));
  const query = card.params.filter((p) => p.source === 'query' && p.name in vals).map((p) => [p.name, String(vals[p.name])]).concat(extra);
  const url = origin + path + (query.length ? '?' + urlencode(query) : '');
  const bodyFields = {};
  for (const p of card.params) {
    if ((p.source === 'form' || p.source === 'json') && p.name in vals) bodyFields[p.name] = coerce(vals[p.name], p.type, card.body_type);
  }
  const headers = {}; let refreshed = false;

  if (card.csrf) {
    if (!(await page.url()).startsWith(origin)) await page.goto(origin + (card.page || '/'));
    let tok = await token(page, card);
    if (!tok) {
      for (const tryPath of [card.page, '/']) {
        if (!tryPath) continue;
        try { await page.goto(origin + tryPath); } catch { continue; }
        tok = await token(page, card);
        if (tok) break;
      }
    }
    if (tok) {
      refreshed = true;
      if (card.csrf.in === 'header') headers[card.csrf.field] = tok;
      else bodyFields[card.csrf.field] = tok;
    }
  } else if (!(await page.url()).startsWith(origin)) {
    await page.goto(origin + '/');
  }

  let sentPre = null;
  if (card.precond) {
    const pathVals = Object.fromEntries(card.params.filter((p) => p.source === 'path').map((p) => [p.name, vals[p.name]]));
    const got = await precondHeaders(page, card, origin, pathVals, passed);
    if (got.error) return { status: null, ok: false, error: got.error };
    Object.assign(headers, got.headers);
    sentPre = got.headers;
  }

  const rest = card.params.filter((p) => p.source === 'form' && !(p.name in bodyFields)).map((p) => p.name);
  if (rest.length && card.body_type === 'form' && !isGet) {
    try {
      const live = await page.evaluate(FORM_JS, [path, rest]);
      for (const [k, v] of Object.entries(live || {})) if (rest.includes(k)) bodyFields[k] = v;
    } catch { /* no live form */ }
  }

  let body = null;
  if (card.body_type === 'json') {
    headers['content-type'] = 'application/json';
    body = pyDumps(bodyFields, { ensureAscii: true });
  } else if (card.body_type === 'form' || !isGet) {
    headers['content-type'] = 'application/x-www-form-urlencoded';
    body = urlencode(Object.entries(bodyFields).map(([k, v]) => [k, String(v)]));
  }
  const r = await page.evaluate(FETCH_JS, { url, method: card.method, headers, body, max: MAX_BODY });

  const want = card.success; let ok = false;
  const wantStatus = want.status ?? 200;
  if (wantStatus >= 300 && wantStatus < 400) {
    ok = r.status < 400 && r.redirected;
    if (ok && want.redirect) ok = patternRe(want.redirect).test(urlsplit(r.url).path);
  } else if (r.status < 300) {
    ok = true;
    if (want.json && Object.keys(want.json).length) {
      try {
        const rj = JSON.parse(r.text);
        ok = Object.entries(want.json).every(([k, v]) => rj[k] === v);
      } catch { ok = false; }
    }
  }
  let notes, text, rendered = true;
  if (r.ctype.includes('html')) {
    const view = await render(page, r.text, isGet);
    if (view) { notes = view.notices.map((n) => [n.text, !!n.err]); text = view.text; }
    else { rendered = false; notes = notices(r.text); text = sourceText(r.text, r.ctype, isGet); }
  } else {
    notes = [];
    text = r.ctype.includes('json') ? jsonText(r.text, keepIds) : sourceText(r.text, r.ctype);
  }
  const statusOk = ok;
  if (notes.some(([, e]) => e)) ok = false;
  else if (ok && want.notice && !signalOk(want.notice, notes.map(([t]) => t), vals)) ok = false;
  // unverified (null): the source alone cannot tell which messages are visible (CSS may hide a banner)
  if (statusOk && !rendered && (notes.length || want.notice)) ok = null;
  const limit = isGet ? maxRespGet : MAX_RESP;
  const head = notes.length ? 'notice: ' + notes.map(([t, e]) => (e && !t.toLowerCase().startsWith('error') ? 'error: ' + t : t)).join(' / ') + '\n' : '';
  return {
    status: r.status, ok, url: r.url, csrf_refreshed: refreshed, ...(sentPre ? { precond: sentPre } : {}),
    response: head + clip(text, limit, isGet, Math.max(0, (r.len ?? 0) - r.text.length)), error: null,
  };
}
