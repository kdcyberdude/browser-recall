/**
 * knowledge/extractor.js
 *
 * Knowledge Extractor — continuously distils raw browser evidence into
 * structured, LLM-queryable knowledge.
 *
 * Three knowledge structures are built:
 *
 *   1. API Endpoint Registry (api_endpoints + api_endpoint_examples)
 *      - Normalizes URLs to route patterns (/users/:id)
 *      - Infers and unions JSON Schema for request/response bodies
 *      - Keeps up to N representative examples per endpoint
 *
 *   2. DOM Change Ledger (ax_diffs)
 *      - Git-like diffs between AX snapshots linked by correlations
 *      - Compact representation of what changed after each user action
 *
 *   3. Domain Knowledge Documents (domain_knowledge)
 *      - Per-domain auto-generated Markdown documentation
 *      - Site type inference, auth pattern, discovered workflows
 *      - Updated on a debounced timer to batch many rapid changes
 *
 * Wiring:
 *   const extractor = new KnowledgeExtractor(config, db);
 *   extractor.start();
 *   // Then from NetworkInspector / CorrelationEngine:
 *   extractor.onNetworkResponse({ networkRequestId, networkResponseId });
 *   extractor.onCorrelation({ correlationId, interactionId, networkRequestId,
 *                             beforeSnapshotId, afterSnapshotId });
 */

import { normalizePath, extractDomain, extractPathname } from './path-normalizer.js';
import { mergeBodyIntoSchema, detectAuthPattern } from './schema-inferrer.js';
import { diffAxTrees } from './diff-engine.js';
import { getSnapshotBefore } from '../storage/writers/ax-snapshots.js';

/** Max examples to retain per endpoint (LRU-style: keep most recent). */
const DEFAULT_MAX_EXAMPLES = 3;

/** Debounce interval for domain_knowledge regeneration (ms). */
const DEFAULT_DOC_INTERVAL_MS = 30_000;

// ── Prepared statement cache ──────────────────────────────────────────────────

function prepareStmts(db) {
  return {
    // ── API endpoint registry ──────────────────────────────────────────────
    insertEndpoint: db.prepare(`
      INSERT INTO api_endpoints
        (domain, method, path_pattern, resource_type,
         first_seen_at, last_seen_at, call_count,
         request_schema, response_schema, auth_pattern)
      VALUES
        (@domain, @method, @path_pattern, @resource_type,
         @first_seen_at, @last_seen_at, 1,
         @request_schema, @response_schema, @auth_pattern)
    `),
    updateEndpointSchemas: db.prepare(`
      UPDATE api_endpoints
      SET request_schema  = @request_schema,
          response_schema = @response_schema,
          auth_pattern    = COALESCE(@auth_pattern, auth_pattern),
          last_seen_at    = @last_seen_at,
          call_count      = call_count + 1
      WHERE id = @id
    `),
    getEndpoint: db.prepare(`
      SELECT * FROM api_endpoints
      WHERE domain = @domain AND method = @method AND path_pattern = @path_pattern
    `),
    getEndpointById: db.prepare(`SELECT * FROM api_endpoints WHERE id = ?`),

    // ── Examples ──────────────────────────────────────────────────────────
    countExamples: db.prepare(`
      SELECT COUNT(*) as n FROM api_endpoint_examples WHERE endpoint_id = @endpoint_id
    `),
    insertExample: db.prepare(`
      INSERT INTO api_endpoint_examples
        (endpoint_id, network_request_id, captured_at,
         request_body_example, response_body_example, status_code)
      VALUES
        (@endpoint_id, @network_request_id, @captured_at,
         @request_body_example, @response_body_example, @status_code)
    `),
    pruneOldestExample: db.prepare(`
      DELETE FROM api_endpoint_examples
      WHERE id = (
        SELECT id FROM api_endpoint_examples
        WHERE endpoint_id = @endpoint_id
        ORDER BY captured_at ASC
        LIMIT 1
      )
    `),

    // ── AX diffs ──────────────────────────────────────────────────────────
    insertAxDiff: db.prepare(`
      INSERT INTO ax_diffs
        (target_session_id, page_visit_id,
         base_snapshot_id, resulting_snapshot_id,
         interaction_id, network_request_id,
         diff_text, nodes_added, nodes_removed, nodes_changed,
         captured_at)
      VALUES
        (@target_session_id, @page_visit_id,
         @base_snapshot_id, @resulting_snapshot_id,
         @interaction_id, @network_request_id,
         @diff_text, @nodes_added, @nodes_removed, @nodes_changed,
         @captured_at)
    `),
    axDiffExists: db.prepare(`
      SELECT 1 FROM ax_diffs
      WHERE base_snapshot_id = @base_id AND resulting_snapshot_id = @result_id
      LIMIT 1
    `),
    getAxSnapshot: db.prepare(`SELECT * FROM ax_snapshots WHERE id = ?`),
    getCorrelation: db.prepare(`SELECT * FROM correlations WHERE id = ?`),
    getInteraction: db.prepare(`SELECT * FROM interactions WHERE id = ?`),

    // ── Network request + response fetch ──────────────────────────────────
    getNetworkRequest: db.prepare(`SELECT * FROM network_requests WHERE id = ?`),
    getNetworkResponse: db.prepare(`
      SELECT nr.*, req.url, req.method, req.resource_type, req.request_headers, req.request_body
      FROM network_responses nr
      JOIN network_requests req ON req.id = nr.network_request_id
      WHERE nr.id = @response_id
    `),
    resolveResponseBody: db.prepare(`
      SELECT r2.response_body, r2.response_body_json, r2.content_hash
      FROM   network_responses r1
      JOIN   network_responses r2 ON r2.id = COALESCE(r1.dedupe_of_response_id, r1.id)
      WHERE  r1.id = ?
    `),

    // ── Domain knowledge ──────────────────────────────────────────────────
    getDomainKnowledge: db.prepare(`
      SELECT * FROM domain_knowledge WHERE domain = ?
    `),
    upsertDomainKnowledge: db.prepare(`
      INSERT INTO domain_knowledge
        (domain, generated_at, last_updated_at,
         page_visit_count, api_endpoint_count, interaction_count,
         inferred_app_type, auth_mechanism, summary_markdown, key_workflows_json)
      VALUES
        (@domain, @generated_at, @last_updated_at,
         @page_visit_count, @api_endpoint_count, @interaction_count,
         @inferred_app_type, @auth_mechanism, @summary_markdown, @key_workflows_json)
      ON CONFLICT(domain) DO UPDATE SET
        last_updated_at    = excluded.last_updated_at,
        page_visit_count   = excluded.page_visit_count,
        api_endpoint_count = excluded.api_endpoint_count,
        interaction_count  = excluded.interaction_count,
        inferred_app_type  = excluded.inferred_app_type,
        auth_mechanism     = excluded.auth_mechanism,
        summary_markdown   = excluded.summary_markdown,
        key_workflows_json = excluded.key_workflows_json
    `),

    // ── Stats queries for doc generation ──────────────────────────────────
    countPageVisits: db.prepare(`
      SELECT COUNT(*) as n FROM page_visits WHERE domain = ?
    `),
    countInteractionsByDomain: db.prepare(`
      SELECT COUNT(DISTINCT i.id) as n
      FROM interactions i
      JOIN target_sessions ts ON ts.id = i.target_session_id
      JOIN page_visits pv ON pv.target_session_id = ts.id AND pv.domain = ?
    `),
    listEndpointsByDomain: db.prepare(`
      SELECT * FROM api_endpoints WHERE domain = ? ORDER BY call_count DESC
    `),
    recentPageVisits: db.prepare(`
      SELECT url, title, started_at FROM page_visits
      WHERE domain = ?
      ORDER BY started_at DESC LIMIT 20
    `),
    recentInteractions: db.prepare(`
      SELECT i.type, i.element_name, i.element_role, i.element_href, i.timestamp
      FROM interactions i
      WHERE EXISTS (
        SELECT 1 FROM page_visits pv
        WHERE pv.target_session_id = i.target_session_id AND pv.domain = ?
      )
      ORDER BY i.timestamp DESC LIMIT 30
    `),
  };
}

const _stmtCache = new WeakMap();
function stmts(db) {
  if (!_stmtCache.has(db)) _stmtCache.set(db, prepareStmts(db));
  return _stmtCache.get(db);
}

// ── KnowledgeExtractor ────────────────────────────────────────────────────────

export class KnowledgeExtractor {
  /**
   * @param {object} config
   * @param {import('better-sqlite3').Database} db
   */
  constructor(config, db) {
    this.config = config;
    this.db = db;

    this._maxExamples = config?.knowledge?.maxExamplesPerEndpoint ?? DEFAULT_MAX_EXAMPLES;
    this._docIntervalMs = config?.knowledge?.domainDocUpdateIntervalMs ?? DEFAULT_DOC_INTERVAL_MS;

    /** Set of domains that have pending knowledge doc updates. */
    this._dirtyDomains = new Set();

    /** Timer for batched domain doc regeneration. */
    this._docTimer = null;

    this._enabled = config?.knowledge?.enabled !== false;
  }

  start() {
    if (!this._enabled) return;
    this._scheduleDocRegen();
  }

  stop() {
    if (this._docTimer) {
      clearInterval(this._docTimer);
      this._docTimer = null;
    }
    // Flush any pending domain docs on shutdown
    for (const domain of this._dirtyDomains) {
      try { this._regenerateDomainDoc(domain); } catch { /* ignore */ }
    }
    this._dirtyDomains.clear();
  }

  // ── Public event handlers ─────────────────────────────────────────────────

  /**
   * Called after a network response is written to the DB.
   * Updates the API endpoint registry (schema + examples).
   *
   * @param {{ networkRequestId: number|bigint, networkResponseId: number|bigint }} evt
   */
  onNetworkResponse(evt) {
    if (!this._enabled) return;
    try {
      this._processNetworkResponse(Number(evt.networkRequestId), Number(evt.networkResponseId));
    } catch (err) {
      console.warn('[knowledge] onNetworkResponse error:', err.message);
    }
  }

  /**
   * Called after a correlation is written (CorrelationEngine emits `correlation`).
   * Loads the correlation row and computes an AX diff when before/after snapshots exist.
   *
   * @param {{ correlationId: number, type?: string }} evt
   */
  onCorrelation(evt) {
    if (!this._enabled) return;
    try {
      this._processCorrelationFromId(Number(evt.correlationId));
    } catch (err) {
      console.warn('[knowledge] onCorrelation error:', err.message);
    }
  }

  // ── API endpoint processing ───────────────────────────────────────────────

  _processNetworkResponse(networkRequestId, networkResponseId) {
    const s = stmts(this.db);

    const row = s.getNetworkResponse.get({ response_id: networkResponseId });
    if (!row || !row.url) return;

    const domain = extractDomain(row.url);
    if (!domain) return;

    const pathname = extractPathname(row.url);
    const pathPattern = normalizePath(pathname);
    const method = (row.method ?? 'GET').toUpperCase();
    const now = new Date().toISOString();

    // Resolve actual body (follow dedupe pointer if needed)
    const bodyRow = s.resolveResponseBody.get(networkResponseId);
    const responseBody = bodyRow?.response_body ?? null;

    // Detect auth from request headers
    const authPattern = detectAuthPattern(row.request_headers);

    // Get existing endpoint (if any) to merge schemas
    const existing = s.getEndpoint.get({ domain, method, path_pattern: pathPattern });

    let requestSchema = null;
    let responseSchema = null;

    if (existing) {
      // Merge new response body into existing response schema
      responseSchema = mergeBodyIntoSchema(
        existing.response_schema,
        responseBody,
        this.config?.capture?.maxJsonDepth ?? 6,
      );
      // Merge new request body into existing request schema
      requestSchema = mergeBodyIntoSchema(
        existing.request_schema,
        row.request_body,
        this.config?.capture?.maxJsonDepth ?? 6,
      );

      s.updateEndpointSchemas.run({
        id:              existing.id,
        request_schema:  requestSchema ?? existing.request_schema,
        response_schema: responseSchema ?? existing.response_schema,
        auth_pattern:    authPattern !== 'none' ? authPattern : null,
        last_seen_at:    now,
      });
    } else {
      // First time we see this endpoint
      responseSchema = mergeBodyIntoSchema(null, responseBody, this.config?.capture?.maxJsonDepth ?? 6);
      requestSchema  = mergeBodyIntoSchema(null, row.request_body, this.config?.capture?.maxJsonDepth ?? 6);

      s.insertEndpoint.run({
        domain,
        method,
        path_pattern:    pathPattern,
        resource_type:   row.resource_type ?? null,
        first_seen_at:   now,
        last_seen_at:    now,
        request_schema:  requestSchema,
        response_schema: responseSchema,
        auth_pattern:    authPattern !== 'none' ? authPattern : null,
      });
    }

    // Manage examples (keep most recent N)
    const endpoint = s.getEndpoint.get({ domain, method, path_pattern: pathPattern });
    if (endpoint) {
      const { n } = s.countExamples.get({ endpoint_id: endpoint.id });
      if (n >= this._maxExamples) {
        s.pruneOldestExample.run({ endpoint_id: endpoint.id });
      }

      // Truncate example bodies for storage (1KB each is plenty)
      const exReqBody  = row.request_body  ? row.request_body.slice(0, 1024)  : null;
      const exRespBody = responseBody       ? responseBody.slice(0, 2048)      : null;

      if (exReqBody !== null || exRespBody !== null) {
        s.insertExample.run({
          endpoint_id:           endpoint.id,
          network_request_id:    networkRequestId,
          captured_at:           now,
          request_body_example:  exReqBody,
          response_body_example: exRespBody,
          status_code:           row.status_code ?? null,
        });
      }
    }

    // Mark domain as needing doc regeneration
    this._dirtyDomains.add(domain);
  }

  // ── AX diff processing ────────────────────────────────────────────────────

  _processCorrelationFromId(correlationId) {
    const s = stmts(this.db);
    const row = s.getCorrelation.get(correlationId);
    if (!row || !row.resulting_ax_snapshot_id) return;

    const afterId = row.resulting_ax_snapshot_id;
    const after = s.getAxSnapshot.get(afterId);
    if (!after) return;

    let before = null;
    let targetSessionId = after.target_session_id;
    let pageVisitId = after.page_visit_id ?? null;
    let interactionId = row.interaction_id ?? null;
    let networkRequestId = row.network_request_id ?? null;

    if (row.correlation_type === 'request_caused_state_change' && row.network_request_id) {
      const req = s.getNetworkRequest.get(row.network_request_id);
      if (!req?.target_session_id) return;
      targetSessionId = req.target_session_id;
      pageVisitId = req.page_visit_id ?? pageVisitId;
      before = getSnapshotBefore(this.db, targetSessionId, req.started_at);
    } else if (row.correlation_type === 'interaction_caused_state_change' && row.interaction_id) {
      const ia = s.getInteraction.get(row.interaction_id);
      if (!ia?.target_session_id) return;
      targetSessionId = ia.target_session_id;
      pageVisitId = ia.page_visit_id ?? pageVisitId;
      before = getSnapshotBefore(this.db, targetSessionId, ia.timestamp);
    } else {
      // interaction_triggered_request has no resulting snapshot; skip
      return;
    }

    const beforeId = before?.id ?? null;
    if (!beforeId || beforeId === afterId) return;

    if (s.axDiffExists.get({ base_id: beforeId, result_id: afterId })) return;

    const { diffText, added, removed, changed } = diffAxTrees(
      before.tree_text,
      after.tree_text,
      { context: 2 },
    );

    if (!diffText) return;

    s.insertAxDiff.run({
      target_session_id:     targetSessionId,
      page_visit_id:         pageVisitId,
      base_snapshot_id:      beforeId,
      resulting_snapshot_id: afterId,
      interaction_id:        interactionId,
      network_request_id:    networkRequestId,
      diff_text:             diffText,
      nodes_added:           added,
      nodes_removed:         removed,
      nodes_changed:         changed,
      captured_at:           new Date().toISOString(),
    });
  }

  // ── Domain knowledge doc generation ──────────────────────────────────────

  _scheduleDocRegen() {
    this._docTimer = setInterval(() => {
      const domains = [...this._dirtyDomains];
      this._dirtyDomains.clear();
      for (const domain of domains) {
        try { this._regenerateDomainDoc(domain); } catch (err) {
          console.warn(`[knowledge] doc regen failed for ${domain}:`, err.message);
        }
      }
    }, this._docIntervalMs);

    // Don't keep Node.js alive just for this
    if (this._docTimer.unref) this._docTimer.unref();
  }

  _regenerateDomainDoc(domain) {
    const s = stmts(this.db);
    const now = new Date().toISOString();

    // Gather stats
    const { n: pageVisitCount }    = s.countPageVisits.get(domain) ?? { n: 0 };
    const { n: interactionCount }  = s.countInteractionsByDomain.get(domain) ?? { n: 0 };
    const endpoints                = s.listEndpointsByDomain.all(domain);
    const recentVisits             = s.recentPageVisits.all(domain);
    const recentInteractions       = s.recentInteractions.all(domain);

    if (endpoints.length === 0 && pageVisitCount === 0) return;

    // Infer app type from navigation patterns.
    // SPAs typically: have many page_visit rows with the same domain but different
    // paths (pushState navigation), OR use hash-based routing, OR reload very rarely
    // (browser navigations = page_visits, but SPA nav doesn't trigger new page_visits
    // once loaded). We use three signals:
    //  1. Hash-based routing (old-school SPAs)
    //  2. Many same-domain visits with varying paths but few "navigation_type = reload"
    //  3. Presence of XHR/Fetch API calls to the same domain (data-fetching pattern)
    const hashRouted = recentVisits.filter((v) => {
      try { return new URL(v.url).hash !== ''; } catch { return false; }
    }).length;
    const distinctPaths = new Set(recentVisits.map((v) => {
      try { return new URL(v.url).pathname; } catch { return v.url; }
    })).size;
    const reloadCount = recentVisits.filter((v) => v.navigation_type === 'reload').length;
    const xhrCount = endpoints.filter((ep) =>
      ep.resource_type === 'XHR' || ep.resource_type === 'Fetch'
    ).length;
    // SPA if: hash routing is common, OR many distinct paths with abundant API calls
    // and few reloads (pushState SPA), OR more than 5 XHR/Fetch endpoints discovered
    const isSpa =
      hashRouted > recentVisits.length * 0.2 ||
      (distinctPaths > 2 && xhrCount > 3 && reloadCount < recentVisits.length * 0.3) ||
      xhrCount > 5;
    const inferred_app_type = isSpa ? 'spa' : 'ssr';

    // Infer auth mechanism from endpoints
    const authCounts = {};
    for (const ep of endpoints) {
      if (ep.auth_pattern) authCounts[ep.auth_pattern] = (authCounts[ep.auth_pattern] ?? 0) + ep.call_count;
    }
    const auth_mechanism = Object.entries(authCounts).sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'none';

    // Build Markdown document
    const lines = [];
    lines.push(`# ${domain}`);
    lines.push('');
    lines.push('## Site Profile');
    lines.push(`- Type: ${inferred_app_type.toUpperCase()}`);
    lines.push(`- Auth: ${auth_mechanism}`);
    lines.push(`- Pages visited: ${pageVisitCount}`);
    lines.push(`- Interactions recorded: ${interactionCount}`);
    lines.push(`- Last active: ${recentVisits[0]?.started_at?.slice(0, 10) ?? 'unknown'}`);
    lines.push('');

    if (endpoints.length > 0) {
      lines.push(`## API Endpoints (${endpoints.length} discovered)`);
      for (const ep of endpoints.slice(0, 30)) {
        lines.push('');
        lines.push(`### ${ep.method} ${ep.path_pattern}`);
        lines.push(`- Calls observed: ${ep.call_count}`);
        lines.push(`- Auth: ${ep.auth_pattern ?? 'none'}`);
        if (ep.response_schema) {
          try {
            const schema = JSON.parse(ep.response_schema);
            lines.push(`- Response schema: \`${_schemaToSummary(schema)}\``);
          } catch { /* skip */ }
        }
        if (ep.request_schema) {
          try {
            const schema = JSON.parse(ep.request_schema);
            lines.push(`- Request schema: \`${_schemaToSummary(schema)}\``);
          } catch { /* skip */ }
        }
      }
      lines.push('');
    }

    // Detect workflow sequences from recent interactions
    const workflows = _detectWorkflows(recentInteractions, recentVisits);
    if (workflows.length > 0) {
      lines.push('## Observed Workflows');
      for (const wf of workflows) {
        lines.push(`${wf.index}. **${wf.name}**: ${wf.steps.join(' → ')}`);
      }
      lines.push('');
    }

    const summary_markdown = lines.join('\n');

    s.upsertDomainKnowledge.run({
      domain,
      generated_at:       now,
      last_updated_at:    now,
      page_visit_count:   pageVisitCount,
      api_endpoint_count: endpoints.length,
      interaction_count:  interactionCount,
      inferred_app_type:  inferred_app_type,
      auth_mechanism:     auth_mechanism,
      summary_markdown,
      key_workflows_json: JSON.stringify(workflows),
    });
  }
}

// ── Private helpers ───────────────────────────────────────────────────────────

/**
 * Produce a short human-readable summary of a JSON Schema object.
 * e.g. { id: integer, name: string, items: array }
 *
 * @param {object} schema
 * @returns {string}
 */
function _schemaToSummary(schema) {
  if (!schema || typeof schema !== 'object') return String(schema);
  if (schema.type === 'object' && schema.properties) {
    const keys = Object.keys(schema.properties).slice(0, 8);
    const parts = keys.map((k) => {
      const t = schema.properties[k].type ?? '?';
      return `${k}: ${t}`;
    });
    if (Object.keys(schema.properties).length > 8) parts.push('...');
    return `{ ${parts.join(', ')} }`;
  }
  if (schema.type === 'array' && schema.items) {
    return `${_schemaToSummary(schema.items)}[]`;
  }
  return schema.type ?? '?';
}

/**
 * Heuristically detect named workflow sequences from interaction + page visit history.
 *
 * @param {object[]} interactions  recent interactions (newest first)
 * @param {object[]} visits        recent page visits (newest first)
 * @returns {Array<{ index: number, name: string, steps: string[] }>}
 */
function _detectWorkflows(interactions, visits) {
  if (!interactions || interactions.length === 0) return [];

  const workflows = [];

  // Group interactions by proximity (within 60 s = one "session of activity")
  const groups = [];
  let current = [];
  let lastTs = null;

  for (const ia of [...interactions].reverse()) {
    const ts = new Date(ia.timestamp).getTime();
    if (lastTs && ts - lastTs > 60_000) {
      if (current.length >= 2) groups.push(current);
      current = [];
    }
    current.push(ia);
    lastTs = ts;
  }
  if (current.length >= 2) groups.push(current);

  for (let i = 0; i < Math.min(groups.length, 5); i++) {
    const group = groups[i];
    const steps = group
      .slice(0, 6)
      .map((ia) => {
        if (ia.element_name) return `${ia.type}("${ia.element_name.slice(0, 30)}")`;
        if (ia.element_role) return `${ia.type}(${ia.element_role})`;
        return ia.type;
      });

    const name = _guessWorkflowName(group);
    workflows.push({ index: i + 1, name, steps });
  }

  return workflows;
}

/**
 * Guess a human-readable name for a workflow from its interactions.
 * @param {object[]} interactions
 * @returns {string}
 */
function _guessWorkflowName(interactions) {
  const names = interactions
    .map((ia) => ia.element_name ?? ia.element_role ?? '')
    .filter((n) => n.length > 1 && n.length < 40);

  if (names.length === 0) return 'User interaction sequence';

  // Check for common submit/save/login patterns
  const joined = names.join(' ').toLowerCase();
  if (/submit|save|create|add/.test(joined)) return `Create / Submit workflow`;
  if (/login|sign.?in|authenticate/.test(joined)) return `Login workflow`;
  if (/search|find|filter/.test(joined)) return `Search workflow`;
  if (/delete|remove|cancel/.test(joined)) return `Delete / Cancel workflow`;
  if (/edit|update|change/.test(joined)) return `Edit workflow`;
  if (/checkout|payment|order/.test(joined)) return `Checkout workflow`;

  return `${names[0].slice(0, 20)} workflow`;
}
