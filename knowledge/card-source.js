/**
 * knowledge/card-source.js
 *
 * Reads one recording window out of recall.db's raw evidence tables and turns it into the recorder input that
 * cards.js buildCards expects: entries (API calls, form posts, query GETs), pages (HTML of document GETs, for CSRF
 * sources, select options and slug links), pageUrls (their URLs) and landings (the notice shown on the page a form
 * POST redirected to), plus validators (the ETag / Last-Modified of GETs, a source for If-Match style headers).
 */

import { urlsplit } from './pyfmt.js';
import { notice } from './cards.js';

const lower = (h) => Object.fromEntries(Object.entries(h || {}).map(([k, v]) => [k.toLowerCase(), String(v)]));

function parseJson(s) {
  try { return s ? JSON.parse(s) : null; } catch { return null; }
}

/**
 * @param {import('better-sqlite3').Database} db
 * @param {{ targetSessionIds: number[], afterRequestId?: number, upToRequestId?: number,
 *           sites?: Record<string, string> }} win  sites: site name -> origin (http://127.0.0.1:8100)
 */
export function readRecording(db, { targetSessionIds, afterRequestId = 0, upToRequestId = Number.MAX_SAFE_INTEGER, sites = {} }) {
  const byNetloc = Object.fromEntries(Object.entries(sites).map(([name, origin]) => [urlsplit(origin).netloc, name]));
  const siteOf = (url) => {
    const netloc = urlsplit(url).netloc;
    if (Object.keys(byNetloc).length) return byNetloc[netloc] ?? null;
    return url.startsWith('http') ? netloc : null;
  };
  if (!targetSessionIds.length) return { entries: [], pages: [], pageUrls: [], landings: new Map(), validators: [] };
  const rows = db.prepare(`
    SELECT nr.id, nr.target_session_id, nr.cdp_request_id, nr.url, nr.method, nr.resource_type,
           nr.request_headers, nr.request_body,
           resp.status_code, resp.mime_type, resp.response_headers,
           COALESCE(resp.response_body, orig.response_body) AS response_body
    FROM network_requests nr
    JOIN network_responses resp ON resp.network_request_id = nr.id
    LEFT JOIN network_responses orig ON orig.id = resp.dedupe_of_response_id
    WHERE nr.target_session_id IN (${targetSessionIds.map(() => '?').join(',')})
      AND nr.id > ? AND nr.id <= ?
    ORDER BY nr.id
  `).all(...targetSessionIds, afterRequestId, upToRequestId);

  const entries = [], pages = [], pageUrls = [], landings = new Map(), validators = [];
  const lastHop = new Map(); // `${target_session_id}:${cdp_request_id}` -> previous hop row (redirect chain)
  for (const r of rows) {
    const site = siteOf(r.url);
    const hopKey = `${r.target_session_id}:${r.cdp_request_id}`;
    const src = r.cdp_request_id ? lastHop.get(hopKey) : undefined;
    if (r.cdp_request_id) lastHop.set(hopKey, r);
    if (site === null) continue;
    const kind = (r.resource_type || '').toLowerCase();
    const method = r.method || 'GET';
    const status = r.status_code;
    const respHeaders = lower(parseJson(r.response_headers));
    const text = status != null && (status < 300 || status >= 400) ? (r.response_body ?? '') : '';
    if (method === 'GET' && src && src.method !== 'GET') {
      const [msg, err] = notice(text);
      if (msg) landings.set(`${src.method} ${src.url}`, [err ? 'error' : 'ok', msg]);
    }
    if (kind === 'document' && method === 'GET') { pages.push(text); pageUrls.push(r.url); }
    if (method === 'GET' && (respHeaders.etag || respHeaders['last-modified'])) {
      validators.push({ url: r.url, etag: respHeaders.etag || '', last_modified: respHeaders['last-modified'] || '' });
    }
    const keep = kind === 'xhr' || kind === 'fetch' || (kind === 'document' && (method !== 'GET' || urlsplit(r.url).query));
    if (!keep) continue;
    const headers = lower(parseJson(r.request_headers));
    entries.push({
      site, method, url: r.url, kind, headers, body: r.request_body || '', status,
      location: respHeaders.location || '', resp_type: respHeaders['content-type'] || r.mime_type || '',
      resp: kind !== 'document' ? text.slice(0, 2000) : '', referer: headers.referer || '', requestId: r.id,
    });
  }
  return { entries, pages: pages.slice(-60), pageUrls: pageUrls.slice(-60), landings, validators: validators.slice(-200) };
}
