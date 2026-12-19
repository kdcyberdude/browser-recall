/**
 * knowledge/pyfmt.js
 *
 * Python-compatible formatting (json.dumps, repr of str) so card text and replay output are byte-identical to
 * the Python harness the model was trained with (recall_agent/harness/recorder.py render_card).
 */

function escapeAscii(s) {
  let out = '';
  for (const ch of s) {
    const c = ch.codePointAt(0);
    if (c < 0x7f && c >= 0x20) { out += ch; continue; }
    if (c > 0xffff) {
      const hi = Math.floor((c - 0x10000) / 0x400) + 0xd800;
      const lo = ((c - 0x10000) % 0x400) + 0xdc00;
      out += `\\u${hi.toString(16).padStart(4, '0')}\\u${lo.toString(16).padStart(4, '0')}`;
    } else {
      out += `\\u${c.toString(16).padStart(4, '0')}`;
    }
  }
  return out;
}

function dumpStr(s, ensureAscii) {
  let j = JSON.stringify(s);
  // JSON.stringify escapes control chars as \u00XX (lowercase) like Python, except \b \f \n \r \t which match too.
  // It leaves U+2028/9 raw (Python escapes them only with ensure_ascii) and all other non-ASCII raw.
  if (ensureAscii) j = escapeAscii(j);
  return j;
}

/**
 * Python json.dumps(v, sort_keys=?, separators=?, ensure_ascii=True).
 * @param {*} v
 * @param {{ sortKeys?: boolean, compact?: boolean, ensureAscii?: boolean }} [opts]
 */
export function pyDumps(v, opts = {}) {
  const { sortKeys = false, compact = false, ensureAscii = true } = opts;
  const itemSep = compact ? ',' : ', ';
  const keySep = compact ? ':' : ': ';
  const rec = (x) => {
    if (x === null || x === undefined) return 'null';
    if (typeof x === 'boolean') return x ? 'true' : 'false';
    if (typeof x === 'number') {
      if (!Number.isFinite(x)) return Number.isNaN(x) ? 'NaN' : (x > 0 ? 'Infinity' : '-Infinity');
      return String(x);
    }
    if (typeof x === 'string') return dumpStr(x, ensureAscii);
    if (Array.isArray(x)) return '[' + x.map(rec).join(itemSep) + ']';
    let keys = Object.keys(x);
    if (sortKeys) keys = keys.sort();
    return '{' + keys.map((k) => dumpStr(k, ensureAscii) + keySep + rec(x[k])).join(itemSep) + '}';
  };
  return rec(v);
}

/** Python repr() of a str. */
export function pyRepr(s) {
  const q = s.includes("'") && !s.includes('"') ? '"' : "'";
  let out = q;
  for (const ch of s) {
    const c = ch.codePointAt(0);
    if (ch === '\\') out += '\\\\';
    else if (ch === q) out += '\\' + q;
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (c < 0x20 || c === 0x7f) out += '\\x' + c.toString(16).padStart(2, '0');
    else if (c >= 0x80 && c < 0xa0) out += '\\x' + c.toString(16).padStart(2, '0');
    else out += ch;
  }
  return out + q;
}

/** Python str() of a list of str: ['a', 'b']. */
export function pyListRepr(items) {
  return '[' + items.map(pyRepr).join(', ') + ']';
}

/** Python sorted() for str: by code point (JS default sort is by UTF-16 unit; same for BMP). */
export function pySorted(items) {
  return [...items].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** s[:n] by code point. */
export function pySlice(s, n) {
  const cps = Array.from(s);
  return cps.length <= n ? s : cps.slice(0, n).join('');
}

export function pyLen(s) {
  return Array.from(s).length;
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };

/** html.unescape for the common named entities and numeric references. */
export function htmlUnescape(s) {
  if (!s || !s.includes('&')) return s;
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);?/gi, (m, e) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try { return String.fromCodePoint(n); } catch { return m; }
    }
    const v = ENTITIES[e.toLowerCase()];
    return v === undefined ? m : v;
  });
}

/** urllib.parse.unquote */
export function unquote(s) {
  try { return decodeURIComponent(s); } catch {
    return s.replace(/(%[0-9a-f]{2})+/gi, (m) => { try { return decodeURIComponent(m); } catch { return m; } });
  }
}

/** urllib.parse.parse_qsl(q, keep_blank_values=True) */
export function parseQsl(q) {
  if (!q) return [];
  const out = [];
  for (const part of q.split('&')) {
    if (!part) continue;
    const i = part.indexOf('=');
    const k = i < 0 ? part : part.slice(0, i);
    const v = i < 0 ? '' : part.slice(i + 1);
    out.push([unquote(k.replace(/\+/g, ' ')), unquote(v.replace(/\+/g, ' '))]);
  }
  return out;
}

/** urllib.parse.urlencode of [[k, v]] (quote_plus). */
export function urlencode(pairs) {
  const qp = (s) => encodeURIComponent(s).replace(/%20/g, '+').replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  return pairs.map(([k, v]) => `${qp(String(k))}=${qp(String(v))}`).join('&');
}

/** urllib.parse.quote(s, safe='') */
export function quoteAll(s) {
  return encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

/** urllib.parse.urlsplit: { scheme, netloc, path, query } (relative URLs keep an empty scheme/netloc). */
export function urlsplit(u) {
  const m = /^(?:([a-zA-Z][a-zA-Z0-9+.-]*):)?(?:\/\/([^/?#]*))?([^?#]*)(?:\?([^#]*))?(?:#.*)?$/.exec(u || '');
  if (!m) return { scheme: '', netloc: '', path: u || '', query: '' };
  return { scheme: (m[1] || '').toLowerCase(), netloc: m[2] || '', path: m[3] || '', query: m[4] || '' };
}
