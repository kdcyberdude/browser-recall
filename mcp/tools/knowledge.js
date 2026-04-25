/**
 * mcp/tools/knowledge.js
 *
 * MCP tools: structured knowledge about websites and their APIs.
 *
 *   get_api_schema       — endpoint registry with inferred schemas + examples
 *   get_domain_knowledge — auto-generated Markdown documentation for a domain
 *   get_dom_diff         — what DOM changes resulted from an interaction
 */

export const knowledgeToolDefinitions = [
  {
    name: 'get_api_schema',
    description:
      'Returns the discovered API endpoints for a domain, including inferred ' +
      'JSON schemas for request and response bodies, auth pattern, call count, ' +
      'and representative request/response examples. ' +
      'Use this to understand what APIs back a website before replaying calls.',
    inputSchema: {
      type: 'object',
      properties: {
        domain: {
          type: 'string',
          description: 'Hostname to query, e.g. "api.github.com" or "github.com".',
        },
        path_pattern: {
          type: 'string',
          description:
            'Optional route pattern filter, e.g. "/users/:id". ' +
            'If omitted, returns all endpoints for the domain.',
        },
        include_examples: {
          type: 'boolean',
          description: 'Whether to include example request/response bodies. Default: true.',
        },
      },
      required: ['domain'],
    },
  },
  {
    name: 'get_domain_knowledge',
    description:
      'Returns auto-generated Markdown documentation for a website: ' +
      'site type (SPA/SSR), auth mechanism, list of discovered APIs with schemas, ' +
      'and detected user workflow sequences. ' +
      'Call this to get a complete picture of how a website works.',
    inputSchema: {
      type: 'object',
      properties: {
        domain: {
          type: 'string',
          description: 'Hostname, e.g. "github.com".',
        },
      },
      required: ['domain'],
    },
  },
  {
    name: 'get_dom_diff',
    description:
      'Returns the DOM change that resulted from a specific user interaction: ' +
      'what nodes appeared, what disappeared, and what changed — in unified diff format. ' +
      'Use this to understand cause-and-effect between user actions and page state.',
    inputSchema: {
      type: 'object',
      properties: {
        interaction_id: {
          type: 'number',
          description: 'The interaction ID to look up the resulting DOM diff for.',
        },
      },
      required: ['interaction_id'],
    },
  },
];

/**
 * @param {import('better-sqlite3').Database} db
 * @param {string} toolName
 * @param {object} args
 * @returns {object}
 */
export function handleKnowledgeTool(db, toolName, args) {
  if (toolName === 'get_api_schema')       return _getApiSchema(db, args);
  if (toolName === 'get_domain_knowledge') return _getDomainKnowledge(db, args.domain);
  if (toolName === 'get_dom_diff')         return _getDomDiff(db, args.interaction_id);
  throw new Error(`Unknown knowledge tool: ${toolName}`);
}

function _getApiSchema(db, { domain, path_pattern, include_examples = true }) {
  let endpoints;
  if (path_pattern) {
    endpoints = db.prepare(`
      SELECT * FROM api_endpoints
      WHERE domain = ? AND path_pattern = ?
      ORDER BY call_count DESC
    `).all(domain, path_pattern);
  } else {
    endpoints = db.prepare(`
      SELECT * FROM api_endpoints
      WHERE domain = ?
      ORDER BY call_count DESC
      LIMIT 50
    `).all(domain);
  }

  if (endpoints.length === 0) {
    return { message: `No API endpoints discovered for ${domain} yet.`, endpoints: [] };
  }

  const result = endpoints.map((ep) => {
    const entry = {
      id:              ep.id,
      method:          ep.method,
      path_pattern:    ep.path_pattern,
      call_count:      ep.call_count,
      auth_pattern:    ep.auth_pattern,
      first_seen_at:   ep.first_seen_at,
      last_seen_at:    ep.last_seen_at,
      request_schema:  ep.request_schema  ? JSON.parse(ep.request_schema)  : null,
      response_schema: ep.response_schema ? JSON.parse(ep.response_schema) : null,
    };

    if (include_examples) {
      entry.examples = db.prepare(`
        SELECT request_body_example, response_body_example, status_code, captured_at
        FROM api_endpoint_examples
        WHERE endpoint_id = ?
        ORDER BY captured_at DESC LIMIT 3
      `).all(ep.id).map((ex) => ({
        status_code:           ex.status_code,
        captured_at:           ex.captured_at,
        request_body_example:  ex.request_body_example  ? _tryParse(ex.request_body_example)  : null,
        response_body_example: ex.response_body_example ? _tryParse(ex.response_body_example) : null,
      }));
    }

    return entry;
  });

  return { domain, endpoint_count: result.length, endpoints: result };
}

function _getDomainKnowledge(db, domain) {
  const row = db.prepare(`SELECT * FROM domain_knowledge WHERE domain = ?`).get(domain);
  if (!row) {
    return {
      message: `No knowledge document for ${domain} yet. Browse the site to generate it.`,
      domain,
    };
  }
  return {
    domain:             row.domain,
    last_updated_at:    row.last_updated_at,
    page_visit_count:   row.page_visit_count,
    api_endpoint_count: row.api_endpoint_count,
    interaction_count:  row.interaction_count,
    inferred_app_type:  row.inferred_app_type,
    auth_mechanism:     row.auth_mechanism,
    summary_markdown:   row.summary_markdown,
    key_workflows:      row.key_workflows_json ? JSON.parse(row.key_workflows_json) : [],
  };
}

function _getDomDiff(db, interactionId) {
  const diff = db.prepare(`
    SELECT d.*, i.type as interaction_type, i.element_name, i.element_role, i.timestamp
    FROM ax_diffs d
    JOIN interactions i ON i.id = d.interaction_id
    WHERE d.interaction_id = ?
    ORDER BY d.captured_at DESC LIMIT 1
  `).get(interactionId);

  if (!diff) {
    return {
      message: `No DOM diff found for interaction ${interactionId}. ` +
               'Either no AX snapshot was taken around that interaction, or the DOM did not change.',
    };
  }

  return {
    interaction: {
      id:   interactionId,
      type: diff.interaction_type,
      element: diff.element_name ?? diff.element_role ?? null,
      timestamp: diff.timestamp,
    },
    dom_change: {
      nodes_added:   diff.nodes_added,
      nodes_removed: diff.nodes_removed,
      nodes_changed: diff.nodes_changed,
      diff_text:     diff.diff_text,
      captured_at:   diff.captured_at,
    },
  };
}

function _tryParse(s) {
  try { return JSON.parse(s); } catch { return s; }
}
