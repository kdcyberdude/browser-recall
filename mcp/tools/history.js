/**
 * mcp/tools/history.js
 *
 * MCP tools: searching and browsing captured history.
 *
 *   get_recent_interactions — last N interactions with their API calls and diffs
 *   search_history          — full-text search over captured content
 */

export const historyToolDefinitions = [
  {
    name: 'get_recent_interactions',
    description:
      'Returns the N most recent user interactions (clicks, fills, keypresses), ' +
      'each enriched with: the API calls it triggered, the resulting DOM diff, ' +
      'and the page it happened on. Useful for understanding recent user activity.',
    inputSchema: {
      type: 'object',
      properties: {
        n: {
          type: 'number',
          description: 'Number of interactions to return. Default: 10, max: 50.',
        },
        domain: {
          type: 'string',
          description: 'Optional domain filter, e.g. "github.com".',
        },
        type: {
          type: 'string',
          enum: ['click', 'fill', 'keypress'],
          description: 'Optional interaction type filter.',
        },
      },
      required: [],
    },
  },
  {
    name: 'search_history',
    description:
      'Full-text search over captured page titles, accessibility tree content, ' +
      'and API response bodies. Returns matching pages, interactions, and API responses.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Search query string.',
        },
        domain: {
          type: 'string',
          description: 'Optional domain to restrict search to.',
        },
        limit: {
          type: 'number',
          description: 'Max results to return. Default: 10.',
        },
      },
      required: ['query'],
    },
  },
];

/**
 * @param {import('better-sqlite3').Database} db
 * @param {string} toolName
 * @param {object} args
 * @returns {object}
 */
export function handleHistoryTool(db, toolName, args) {
  if (toolName === 'get_recent_interactions') return _getRecentInteractions(db, args);
  if (toolName === 'search_history')          return _searchHistory(db, args);
  throw new Error(`Unknown history tool: ${toolName}`);
}

function _getRecentInteractions(db, { n = 10, domain, type: typeFilter }) {
  const limit = Math.min(Number(n) || 10, 50);

  let query = `
    SELECT i.*,
           pv.url as page_url, pv.title as page_title, pv.domain as page_domain
    FROM interactions i
    LEFT JOIN target_sessions ts ON ts.id = i.target_session_id
    LEFT JOIN page_visits pv ON pv.target_session_id = ts.id
      AND pv.started_at <= i.timestamp
    WHERE 1=1
  `;
  const params = [];

  if (domain) { query += ` AND pv.domain = ?`; params.push(domain); }
  if (typeFilter) { query += ` AND i.type = ?`; params.push(typeFilter); }

  query += ` ORDER BY i.timestamp DESC LIMIT ?`;
  params.push(limit);

  const interactions = db.prepare(query).all(...params);

  return {
    count: interactions.length,
    interactions: interactions.map((ia) => {
      // Find correlated network requests
      const correlations = db.prepare(`
        SELECT c.network_request_id, c.confidence_score, c.correlation_type,
               nr.url, nr.method, nr.status, nr.resource_type,
               resp.status_code, resp.mime_type
        FROM correlations c
        JOIN network_requests nr ON nr.id = c.network_request_id
        LEFT JOIN network_responses resp ON resp.network_request_id = nr.id
        WHERE c.interaction_id = ?
        ORDER BY c.confidence_score DESC
        LIMIT 5
      `).all(ia.id);

      // Find DOM diff
      const diff = db.prepare(`
        SELECT nodes_added, nodes_removed, nodes_changed, diff_text
        FROM ax_diffs WHERE interaction_id = ?
        ORDER BY captured_at DESC LIMIT 1
      `).get(ia.id);

      return {
        id:            ia.id,
        type:          ia.type,
        element_name:  ia.element_name,
        element_role:  ia.element_role,
        element_href:  ia.element_href,
        field_label:   ia.field_label,
        field_value:   ia.field_value,
        timestamp:     ia.timestamp,
        page:          ia.page_url ? { url: ia.page_url, title: ia.page_title } : null,
        triggered_apis: correlations.map((c) => ({
          method:         c.method,
          url:            c.url,
          status_code:    c.status_code,
          confidence:     c.confidence_score,
        })),
        dom_diff: diff ? {
          nodes_added:   diff.nodes_added,
          nodes_removed: diff.nodes_removed,
          diff_preview:  diff.diff_text ? diff.diff_text.slice(0, 500) : null,
        } : null,
      };
    }),
  };
}

function _searchHistory(db, { query, domain, limit = 10 }) {
  if (!query) return { results: [] };
  const cap = Math.min(Number(limit) || 10, 50);

  // Detect whether FTS5 virtual tables exist (they may be absent on old DBs
  // that predate the schema migration).
  const hasFts = db.prepare(
    `SELECT name FROM sqlite_master WHERE type='table' AND name='fts_page_visits'`
  ).get();

  if (hasFts) {
    return _searchHistoryFts(db, query, domain, cap);
  }
  return _searchHistoryLike(db, query, domain, cap);
}

function _searchHistoryFts(db, query, domain, cap) {
  // Escape FTS5 special chars in user query
  const ftsQuery = query.replace(/["]/g, '""');

  // Search page titles and URLs via FTS
  let pageQuery = `
    SELECT 'page' as result_type, pv.id, pv.url, pv.title, pv.started_at as timestamp, pv.domain
    FROM fts_page_visits fts
    JOIN page_visits pv ON pv.id = fts.rowid
    WHERE fts_page_visits MATCH ?
  `;
  const pageParams = [ftsQuery];
  if (domain) { pageQuery += ` AND pv.domain = ?`; pageParams.push(domain); }
  pageQuery += ` ORDER BY rank LIMIT ?`;
  pageParams.push(cap);

  // Search AX snapshots via FTS
  let axQuery = `
    SELECT 'ax_snapshot' as result_type, ax.id, ax.captured_at as timestamp,
           pv.url, pv.title, pv.domain,
           SUBSTR(ax.tree_text, 1, 500) as preview
    FROM fts_ax_snapshots fts
    JOIN ax_snapshots ax ON ax.id = fts.rowid
    LEFT JOIN page_visits pv ON pv.id = ax.page_visit_id
    WHERE fts_ax_snapshots MATCH ?
  `;
  const axParams = [ftsQuery];
  if (domain) { axQuery += ` AND pv.domain = ?`; axParams.push(domain); }
  axQuery += ` ORDER BY rank LIMIT ?`;
  axParams.push(cap);

  // Search response bodies via FTS (non-deduped rows only)
  let respQuery = `
    SELECT 'api_response' as result_type, resp.id, nr.url, nr.method, nr.started_at as timestamp,
           SUBSTR(resp.response_body, 1, 400) as preview
    FROM fts_network_responses fts
    JOIN network_responses resp ON resp.id = fts.rowid
    JOIN network_requests nr ON nr.id = resp.network_request_id
    WHERE fts_network_responses MATCH ? AND resp.dedupe_of_response_id IS NULL
  `;
  const respParams = [ftsQuery];
  if (domain) { respQuery += ` AND INSTR(nr.url, ?) > 0`; respParams.push(domain); }
  respQuery += ` ORDER BY rank LIMIT ?`;
  respParams.push(cap);

  let pages = [], axSnaps = [], responses = [];
  try { pages = db.prepare(pageQuery).all(...pageParams); } catch { /* FTS parse error */ }
  try { axSnaps = db.prepare(axQuery).all(...axParams); } catch {}
  try { responses = db.prepare(respQuery).all(...respParams); } catch {}

  return {
    query,
    fts: true,
    results: [
      ...pages.map((r) => ({ ...r, source: 'page_title' })),
      ...axSnaps.map((r) => ({ ...r, source: 'accessibility_tree' })),
      ...responses.map((r) => ({ ...r, source: 'api_response_body' })),
    ].sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp)).slice(0, cap),
  };
}

function _searchHistoryLike(db, query, domain, cap) {
  const likeQ = `%${query}%`;

  // Search page titles and URLs
  let pageQuery = `
    SELECT 'page' as result_type, id, url, title, started_at as timestamp, domain
    FROM page_visits
    WHERE (title LIKE ? OR url LIKE ?)
  `;
  const pageParams = [likeQ, likeQ];
  if (domain) { pageQuery += ` AND domain = ?`; pageParams.push(domain); }
  pageQuery += ` ORDER BY started_at DESC LIMIT ?`;
  pageParams.push(cap);

  // Search AX snapshots
  let axQuery = `
    SELECT 'ax_snapshot' as result_type, ax.id, ax.captured_at as timestamp,
           pv.url, pv.title, pv.domain,
           SUBSTR(ax.tree_text, 1, 500) as preview
    FROM ax_snapshots ax
    LEFT JOIN page_visits pv ON pv.id = ax.page_visit_id
    WHERE ax.tree_text LIKE ?
  `;
  const axParams = [likeQ];
  if (domain) { axQuery += ` AND pv.domain = ?`; axParams.push(domain); }
  axQuery += ` ORDER BY ax.captured_at DESC LIMIT ?`;
  axParams.push(cap);

  // Search response bodies (non-deduped rows only)
  let respQuery = `
    SELECT 'api_response' as result_type, resp.id, nr.url, nr.method, nr.started_at as timestamp,
           SUBSTR(resp.response_body, 1, 400) as preview
    FROM network_responses resp
    JOIN network_requests nr ON nr.id = resp.network_request_id
    WHERE resp.response_body LIKE ? AND resp.dedupe_of_response_id IS NULL
  `;
  const respParams = [likeQ];
  if (domain) {
    respQuery += ` AND INSTR(nr.url, ?) > 0`;
    respParams.push(domain);
  }
  respQuery += ` ORDER BY nr.started_at DESC LIMIT ?`;
  respParams.push(cap);

  const pages    = db.prepare(pageQuery).all(...pageParams);
  const axSnaps  = db.prepare(axQuery).all(...axParams);
  const responses = db.prepare(respQuery).all(...respParams);

  return {
    query,
    fts: false,
    results: [
      ...pages.map((r) => ({ ...r, source: 'page_title' })),
      ...axSnaps.map((r) => ({ ...r, source: 'accessibility_tree' })),
      ...responses.map((r) => ({ ...r, source: 'api_response_body' })),
    ].sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp)).slice(0, cap),
  };
}
