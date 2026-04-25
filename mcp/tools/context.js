/**
 * mcp/tools/context.js
 *
 * MCP tools: right-now context about what the user is currently doing.
 *
 *   get_current_context  — active page, recent interactions, live API calls
 *   get_page_state       — latest AX snapshot + form fields for a URL
 */

export const contextToolDefinitions = [
  {
    name: 'get_current_context',
    description:
      'Returns what the user is currently doing in the browser: ' +
      'the active URL and page title, the last 5 interactions (clicks, fills, keypresses), ' +
      'and any API calls that fired within the last 30 seconds. ' +
      'Call this first whenever you need to understand the current user state.',
    inputSchema: {
      type: 'object',
      properties: {},
      required: [],
    },
  },
  {
    name: 'get_page_state',
    description:
      'Returns the latest accessibility-tree snapshot for a page, ' +
      'giving you the full visible DOM structure as the user sees it. ' +
      'Optionally filter to a specific URL; defaults to the most recently active page.',
    inputSchema: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: 'Full URL or domain to filter by. If omitted, returns the most recent page.',
        },
      },
      required: [],
    },
  },
];

/**
 * @param {import('better-sqlite3').Database} db
 * @param {string} toolName
 * @param {object} args
 * @returns {object}  MCP tool result
 */
export function handleContextTool(db, toolName, args) {
  if (toolName === 'get_current_context') return _getCurrentContext(db);
  if (toolName === 'get_page_state')      return _getPageState(db, args.url ?? null);
  throw new Error(`Unknown context tool: ${toolName}`);
}

function _getCurrentContext(db) {
  // Most recent page visit
  const activeVisit = db.prepare(`
    SELECT pv.*, ts.target_id
    FROM page_visits pv
    JOIN target_sessions ts ON ts.id = pv.target_session_id
    ORDER BY pv.started_at DESC LIMIT 1
  `).get();

  // Last 5 interactions
  const interactions = db.prepare(`
    SELECT type, element_role, element_name, element_href, field_type, field_value, timestamp
    FROM interactions
    ORDER BY timestamp DESC LIMIT 5
  `).all();

  // Network requests from last 30 s
  const cutoff = new Date(Date.now() - 30_000).toISOString();
  const recentApiCalls = db.prepare(`
    SELECT nr.url, nr.method, nr.resource_type, nr.status, nr.started_at, nr.completed_at,
           resp.status_code, resp.mime_type, resp.content_hash
    FROM network_requests nr
    LEFT JOIN network_responses resp ON resp.network_request_id = nr.id
    WHERE nr.started_at >= ? AND nr.resource_type IN ('XHR', 'Fetch')
    ORDER BY nr.started_at DESC LIMIT 10
  `).all(cutoff);

  return {
    current_page: activeVisit
      ? { url: activeVisit.url, title: activeVisit.title, started_at: activeVisit.started_at }
      : null,
    recent_interactions: interactions.map((i) => ({
      type:         i.type,
      element:      i.element_name ?? i.element_role ?? null,
      href:         i.element_href ?? null,
      field_value:  i.field_value  ?? null,
      timestamp:    i.timestamp,
    })),
    recent_api_calls: recentApiCalls.map((r) => ({
      method:      r.method,
      url:         r.url,
      status_code: r.status_code,
      mime_type:   r.mime_type,
      started_at:  r.started_at,
    })),
  };
}

function _getPageState(db, urlFilter) {
  let snapshot;
  if (urlFilter) {
    // Try to find a snapshot for a page matching the URL
    snapshot = db.prepare(`
      SELECT ax.* FROM ax_snapshots ax
      JOIN page_visits pv ON pv.id = ax.page_visit_id
      WHERE pv.url LIKE ?
      ORDER BY ax.captured_at DESC LIMIT 1
    `).get(`%${urlFilter}%`);
  }
  if (!snapshot) {
    snapshot = db.prepare(`
      SELECT * FROM ax_snapshots ORDER BY captured_at DESC LIMIT 1
    `).get();
  }

  if (!snapshot) return { snapshot: null, message: 'No AX snapshot available yet.' };

  // Get active form field values from recent interactions for this session
  const formFields = db.prepare(`
    SELECT field_label, field_type, field_value, timestamp
    FROM interactions
    WHERE target_session_id = ? AND type = 'fill' AND field_value IS NOT NULL
    ORDER BY timestamp DESC LIMIT 20
  `).all(snapshot.target_session_id);

  return {
    captured_at:   snapshot.captured_at,
    trigger:       snapshot.trigger,
    node_count:    snapshot.node_count,
    tree_text:     snapshot.tree_text,
    active_fields: formFields,
  };
}
