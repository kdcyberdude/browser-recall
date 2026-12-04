/**
 * mcp/http.js
 *
 * MCP over HTTP inside the daemon process (JSON-RPC 2.0, one POST per message, JSON response; the request/response
 * subset of the Streamable HTTP transport). Running in-process gives the tools the daemon's live CDP sessions, so
 * recall_replay runs inside the recorded page instead of from Node.
 *
 *   POST /mcp            initialize -> response header `mcp-session-id`; send it on every later request
 *   tools/list           recall_lookup, recall_replay (add ?tools=all for the read-only history tools too)
 *   tools/call           { name, arguments }
 *   recall/bind          harness-only: { target_id?, sites?, stores?, write_store? }
 *   recall/record        harness-only: { note?, store? } -> { cards: [...] }
 *   recall/cards         harness-only: { site? } -> [{ card, text }] visible to the session
 *   recall/stats         harness-only
 */

import http from 'node:http';
import { randomUUID } from 'node:crypto';

import { RECALL_TOOL_DEFS } from '../daemon/recall-service.js';
import { contextToolDefinitions, handleContextTool } from './tools/context.js';
import { knowledgeToolDefinitions, handleKnowledgeTool } from './tools/knowledge.js';
import { historyToolDefinitions, handleHistoryTool } from './tools/history.js';

const PROTOCOL_VERSION = '2025-03-26';
const HISTORY_DEFS = [...contextToolDefinitions, ...knowledgeToolDefinitions, ...historyToolDefinitions];

/**
 * @param {{ port: number, host?: string }} opts
 * @param {import('better-sqlite3').Database} db
 * @param {import('../daemon/recall-service.js').RecallService} recall
 */
export function startMcpHttpServer({ port, host = '127.0.0.1' }, db, recall) {
  const sessions = new Set();

  async function dispatch(msg, sess, allTools) {
    const { method, params = {} } = msg;
    switch (method) {
      case 'initialize':
        return { protocolVersion: PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: 'recall', version: '0.2.0' } };
      case 'ping':
        return {};
      case 'tools/list':
        return { tools: allTools ? [...RECALL_TOOL_DEFS, ...HISTORY_DEFS] : RECALL_TOOL_DEFS };
      case 'tools/call': {
        const name = params.name; const args = params.arguments ?? {};
        let text = await recall.callTool(sess, name, args);
        if (text === null) {
          if (contextToolDefinitions.some((t) => t.name === name)) text = handleContextTool(db, name, args);
          else if (knowledgeToolDefinitions.some((t) => t.name === name)) text = handleKnowledgeTool(db, name, args);
          else if (historyToolDefinitions.some((t) => t.name === name)) text = handleHistoryTool(db, name, args);
          else text = `error: unknown tool ${JSON.stringify(name)}`;
        }
        return { content: [{ type: 'text', text: typeof text === 'string' ? text : JSON.stringify(text) }] };
      }
      case 'recall/bind': return recall.bind(sess, params);
      case 'recall/record': return recall.record(sess, params);
      case 'recall/stats': return { ...recall.stats, sessions: sessions.size };
      case 'recall/cards': return recall.cards(sess, params);
      default: {
        const e = new Error(`Method not found: ${method}`); e.code = -32601; throw e;
      }
    }
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (url.pathname !== '/mcp') { res.writeHead(404).end(); return; }
    if (req.method === 'DELETE') { sessions.delete(req.headers['mcp-session-id']); recall.bindings.delete(req.headers['mcp-session-id']); res.writeHead(200).end(); return; }
    if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST, DELETE' }).end(); return; }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      let msg;
      try { msg = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {
        res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }));
        return;
      }
      let sess = req.headers['mcp-session-id'];
      const headers = { 'content-type': 'application/json' };
      if (msg.method === 'initialize') { sess = randomUUID(); sessions.add(sess); headers['mcp-session-id'] = sess; }
      if (!sess) sess = 'default';
      if (msg.id === undefined) { res.writeHead(202).end(); return; } // notification
      try {
        const result = await dispatch(msg, sess, url.searchParams.get('tools') === 'all');
        res.writeHead(200, headers).end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
      } catch (err) {
        res.writeHead(200, headers).end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: err.code ?? -32000, message: err.message ?? String(err) } }));
      }
    });
  });
  server.listen(port, host);
  return server;
}
