/**
 * mcp/tools/action.js
 *
 * MCP tools: the assistant takes action using the user's captured session.
 *
 *   get_cookies         — current cookies for a domain (for use in replayed calls)
 *   replay_api_call     — fire an API call with the user's session cookies
 *
 * Safety:
 *   - Set RECALL_REPLAY_ALLOW_MUTATIONS=true (env) or config.mcp.replayAllowMutations=true
 *     to enable POST/PUT/PATCH/DELETE replays. By default only GET/HEAD/OPTIONS are allowed.
 *   - Set RECALL_REPLAY_ALLOWED_DOMAINS=github.com,api.example.com (env) or
 *     config.mcp.replayAllowedDomains (array) to restrict replay to specific domains.
 *     If empty, all domains are allowed (subject to mutation check above).
 */

import https from 'node:https';
import http  from 'node:http';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function _replayConfig(config) {
  return {
    allowMutations: process.env.RECALL_REPLAY_ALLOW_MUTATIONS === 'true'
      || !!(config?.mcp?.replayAllowMutations),
    allowedDomains: (
      process.env.RECALL_REPLAY_ALLOWED_DOMAINS
        ? process.env.RECALL_REPLAY_ALLOWED_DOMAINS.split(',').map((d) => d.trim()).filter(Boolean)
        : (config?.mcp?.replayAllowedDomains ?? [])
    ),
  };
}

export const actionToolDefinitions = [
  {
    name: 'get_cookies',
    description:
      'Returns the most recently captured cookies for a domain. ' +
      'These are the actual session cookies from the user\'s browser. ' +
      'Useful when constructing authenticated API calls.',
    inputSchema: {
      type: 'object',
      properties: {
        domain: {
          type: 'string',
          description: 'Domain to get cookies for, e.g. "github.com".',
        },
      },
      required: ['domain'],
    },
  },
  {
    name: 'replay_api_call',
    description:
      'Replay a previously observed API call using the user\'s current session cookies. ' +
      'Constructs the HTTP request from the stored endpoint schema, merges in provided ' +
      'params, and returns the live response. ' +
      'The user\'s cookies are automatically included. ' +
      'WARNING: this sends a real HTTP request on behalf of the user. ' +
      'By default only safe read-only methods (GET/HEAD/OPTIONS) are permitted. ' +
      'To enable write operations set RECALL_REPLAY_ALLOW_MUTATIONS=true.',
    inputSchema: {
      type: 'object',
      properties: {
        endpoint_id: {
          type: 'number',
          description: 'The api_endpoints.id to replay.',
        },
        path_params: {
          type: 'object',
          description:
            'Values for path parameters, e.g. { "id": "12345" } for /users/:id.',
        },
        query_params: {
          type: 'object',
          description: 'Query string parameters to append.',
        },
        body: {
          type: 'object',
          description: 'Request body for POST/PUT/PATCH calls.',
        },
        extra_headers: {
          type: 'object',
          description: 'Additional headers to include (beyond session cookies).',
        },
      },
      required: ['endpoint_id'],
    },
  },
];

/**
 * @param {import('better-sqlite3').Database} db
 * @param {string} toolName
 * @param {object} args
 * @param {object} [config]  — loaded config (from defaults.json + overrides)
 * @returns {Promise<object>}
 */
export async function handleActionTool(db, toolName, args, config) {
  if (toolName === 'get_cookies')     return _getCookies(db, args.domain);
  if (toolName === 'replay_api_call') return _replayApiCall(db, args, config);
  throw new Error(`Unknown action tool: ${toolName}`);
}

function _getCookies(db, domain) {
  if (!domain) return { error: 'domain is required' };

  // Get the most recent snapshot that includes cookies for this domain
  const snapshot = db.prepare(`
    SELECT cs.id, cs.captured_at
    FROM cookie_snapshots cs
    ORDER BY cs.captured_at DESC LIMIT 1
  `).get();

  if (!snapshot) return { domain, cookies: [], message: 'No cookie snapshots captured yet.' };

  const d = domain.replace(/^www\./i, '');
  const cookies = db.prepare(`
    SELECT name, value, domain as cookie_domain, path, expires, http_only, secure, same_site
    FROM cookies
    WHERE snapshot_id = @snapshot_id
      AND (
        LOWER(domain) = LOWER(@d)
        OR LOWER(domain) = '.' || LOWER(@d)
        OR (LENGTH(domain) > 1 AND SUBSTR(domain, 1) = '.' AND LOWER(SUBSTR(domain, 2)) = LOWER(@d))
      )
    ORDER BY name
  `).all({ snapshot_id: snapshot.id, d });

  return {
    domain,
    snapshot_captured_at: snapshot.captured_at,
    cookie_count: cookies.length,
    cookies: cookies.map((c) => ({
      name:      c.name,
      value:     c.value,
      domain:    c.cookie_domain,
      path:      c.path,
      expires:   c.expires,
      http_only: !!c.http_only,
      secure:    !!c.secure,
      same_site: c.same_site,
    })),
    // Cookie header string ready for use in fetch/replay
    cookie_header: cookies.map((c) => `${c.name}=${c.value}`).join('; '),
  };
}

async function _replayApiCall(db, { endpoint_id, path_params = {}, query_params = {}, body, extra_headers = {} }, config) {
  const endpoint = db.prepare(`SELECT * FROM api_endpoints WHERE id = ?`).get(endpoint_id);
  if (!endpoint) return { error: `Endpoint ${endpoint_id} not found.` };

  // ── Safety checks ──────────────────────────────────────────────────────────
  const replayCfg = _replayConfig(config);
  const method = (endpoint.method || 'GET').toUpperCase();

  if (!replayCfg.allowMutations && !SAFE_METHODS.has(method)) {
    return {
      error: `replay_api_call: method ${method} is a mutating operation and is blocked by default. ` +
             `Set RECALL_REPLAY_ALLOW_MUTATIONS=true to enable write replays.`,
      method,
      endpoint_id,
    };
  }

  if (replayCfg.allowedDomains.length > 0) {
    const domain = endpoint.domain.replace(/^www\./i, '').toLowerCase();
    const allowed = replayCfg.allowedDomains.some(
      (d) => domain === d.toLowerCase() || domain.endsWith('.' + d.toLowerCase())
    );
    if (!allowed) {
      return {
        error: `replay_api_call: domain "${endpoint.domain}" is not in the allowed list. ` +
               `Allowed: ${replayCfg.allowedDomains.join(', ')}`,
        domain: endpoint.domain,
      };
    }
  }
  // ──────────────────────────────────────────────────────────────────────────

  // Resolve path parameters
  let path = endpoint.path_pattern;
  for (const [k, v] of Object.entries(path_params)) {
    path = path.replace(new RegExp(`:${k}\\b`, 'g'), encodeURIComponent(String(v)));
  }
  // If there are still un-substituted :param segments, return an error
  const unresolved = path.match(/:[a-z_]+/gi);
  if (unresolved) {
    return {
      error: `Unresolved path parameters: ${unresolved.join(', ')}. ` +
             `Provide them in path_params.`,
      path_pattern: endpoint.path_pattern,
      required_params: unresolved,
    };
  }

  // Build query string
  const qs = Object.entries(query_params)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
    .join('&');

  // Keep the scheme and port the endpoint was recorded with (localhost / dev servers are http and non-443).
  const exampleUrl = db.prepare(`
    SELECT nr.url FROM api_endpoint_examples ex JOIN network_requests nr ON nr.id = ex.network_request_id
    WHERE ex.endpoint_id = ? ORDER BY ex.captured_at DESC LIMIT 1
  `).get(endpoint_id)?.url;
  let base = `https://${endpoint.domain}`;
  try { if (exampleUrl) base = new URL(exampleUrl).origin; } catch { /* keep https */ }
  const url = `${base}${path}${qs ? '?' + qs : ''}`;

  // Get session cookies for this domain
  const cookieData = _getCookies(db, endpoint.domain);
  const cookieHeader = cookieData.cookie_header || '';

  // Build request headers — start from a captured example if available
  const exampleReq = db.prepare(`
    SELECT request_body_example FROM api_endpoint_examples
    WHERE endpoint_id = ? ORDER BY captured_at DESC LIMIT 1
  `).get(endpoint_id);

  const headers = {
    'User-Agent': 'recall-mcp/1.0',
    'Accept': 'application/json, */*',
    ...(cookieHeader ? { 'Cookie': cookieHeader } : {}),
    ...(body ? { 'Content-Type': 'application/json' } : {}),
    ...extra_headers,
  };

  // If endpoint uses Bearer auth, try to find Authorization from a recent request
  if (endpoint.auth_pattern === 'bearer') {
    const authRow = db.prepare(`
      SELECT request_headers FROM network_requests
      WHERE url LIKE ? AND method = ?
        AND request_headers LIKE '%Authorization%'
      ORDER BY started_at DESC LIMIT 1
    `).get(`%${endpoint.domain}${endpoint.path_pattern.replace(/:[^/]+/g, '%')}%`, endpoint.method);

    if (authRow) {
      try {
        const hdrs = JSON.parse(authRow.request_headers);
        const authKey = Object.keys(hdrs).find((k) => k.toLowerCase() === 'authorization');
        if (authKey) headers['Authorization'] = hdrs[authKey];
      } catch { /* ignore */ }
    }
  }

  try {
    const response = await _httpRequest({
      url,
      method: endpoint.method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      timeoutMs: 15_000,
    });

    return {
      endpoint: { method: endpoint.method, url },
      status_code: response.statusCode,
      headers:     response.headers,
      body:        response.body.slice(0, 8192), // cap response to 8KB in the MCP response
      body_truncated: response.body.length > 8192,
    };
  } catch (err) {
    return { error: err.message, endpoint: { method: endpoint.method, url } };
  }
}

/**
 * Simple HTTP/HTTPS request helper — no external deps.
 *
 * @param {{ url: string, method: string, headers: object, body?: string, timeoutMs: number }}
 * @returns {Promise<{ statusCode: number, headers: object, body: string }>}
 */
function _httpRequest({ url, method, headers, body, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const mod = parsed.protocol === 'https:' ? https : http;

    const opts = {
      hostname: parsed.hostname,
      port:     parsed.port ? Number(parsed.port) : (parsed.protocol === 'https:' ? 443 : 80),
      path:     parsed.pathname + parsed.search,
      method:   method.toUpperCase(),
      headers,
    };

    const req = mod.request(opts, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        resolve({
          statusCode: res.statusCode,
          headers:    res.headers,
          body:       Buffer.concat(chunks).toString('utf8'),
        });
      });
    });

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Request timed out after ${timeoutMs}ms`));
    });
    req.on('error', reject);

    if (body) req.write(body);
    req.end();
  });
}
