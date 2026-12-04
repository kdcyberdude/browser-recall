/**
 * mcp/server.js
 *
 * Minimal Model Context Protocol (MCP) server over stdio (JSON-RPC 2.0,
 * newline-delimited messages). Exposes Recall knowledge and context tools
 * to any MCP-compatible LLM client (Claude Desktop, Cursor, etc.).
 *
 * Protocol: https://spec.modelcontextprotocol.io/
 */

import readline from 'node:readline';

import { contextToolDefinitions, handleContextTool } from './tools/context.js';
import { knowledgeToolDefinitions, handleKnowledgeTool } from './tools/knowledge.js';
import { historyToolDefinitions, handleHistoryTool } from './tools/history.js';
import { actionToolDefinitions, handleActionTool } from './tools/action.js';

const PROTOCOL_VERSION = '2024-11-05';

const ALL_TOOL_DEFS = [
  ...contextToolDefinitions,
  ...knowledgeToolDefinitions,
  ...historyToolDefinitions,
  ...actionToolDefinitions,
];

/**
 * @param {import('better-sqlite3').Database} db
 * @param {object} [config]
 */
export function createMcpServer(db, config = {}) {
  return {
    /**
     * Start reading JSON-RPC messages from stdin and writing responses to stdout.
     */
    start() {
      const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

      rl.on('line', async (line) => {
        if (!line.trim()) return;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          return;
        }

        const { jsonrpc, id, method, params } = msg;
        if (jsonrpc !== '2.0') return;

        // MCP client notifications — no response
        if (method?.startsWith('notifications/')) {
          return;
        }

        try {
          const result = await dispatch(db, method, params, id, config);
          if (result !== undefined && id !== undefined) {
            writeJson({ jsonrpc: '2.0', id, result });
          }
        } catch (err) {
          if (id !== undefined) {
            writeJson({
              jsonrpc: '2.0',
              id,
              error: { code: -32000, message: err.message ?? String(err) },
            });
          }
        }
      });

      rl.on('close', () => process.exit(0));
    },
  };
}

function writeJson(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

/**
 * @param {import('better-sqlite3').Database} db
 * @param {string} method
 * @param {object} [params]
 * @param {number|string} [id]
 */
async function dispatch(db, method, params, id, config) {
  switch (method) {
    case 'initialize':
      return {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {
          tools: {},
        },
        serverInfo: {
          name: 'recall',
          version: '0.1.0',
        },
      };

    case 'ping':
      return {};

    case 'tools/list':
      return { tools: ALL_TOOL_DEFS };

    case 'tools/call': {
      const name = params?.name;
      const args = params?.arguments ?? {};
      const text = await invokeTool(db, name, args, config);
      return {
        content: [{ type: 'text', text: typeof text === 'string' ? text : JSON.stringify(text, null, 2) }],
      };
    }

    default:
      // Unknown method — return error only if this looks like a request
      if (id !== undefined) {
        throw new Error(`Unknown method: ${method}`);
      }
      return undefined;
  }
}

/**
 * @param {import('better-sqlite3').Database} db
 * @param {string} name
 * @param {object} args
 * @returns {Promise<object|string>}
 */
async function invokeTool(db, name, args, config) {
  const ctxNames = new Set(contextToolDefinitions.map((t) => t.name));
  const knNames  = new Set(knowledgeToolDefinitions.map((t) => t.name));
  const histNames = new Set(historyToolDefinitions.map((t) => t.name));
  const actNames = new Set(actionToolDefinitions.map((t) => t.name));

  if (ctxNames.has(name)) return handleContextTool(db, name, args);
  if (knNames.has(name)) return handleKnowledgeTool(db, name, args);
  if (histNames.has(name)) return handleHistoryTool(db, name, args);
  if (actNames.has(name)) return handleActionTool(db, name, args, config);

  throw new Error(`Unknown tool: ${name}`);
}
