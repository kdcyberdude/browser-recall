#!/usr/bin/env node
/**
 * Standalone MCP server entry point.
 *
 * Usage:
 *   node mcp/index.js
 *
 * Environment:
 *   RECALL_DB_PATH      — path to recall.db (default: ./recall.db)
 *   RECALL_CONFIG_PATH  — optional JSON config override
 */

import { createRequire } from 'node:module';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

import { getDb } from '../storage/db.js';
import { createMcpServer } from './server.js';

const require = createRequire(import.meta.url);
const defaultConfig = require('../config/defaults.json');

const __dirname = dirname(fileURLToPath(import.meta.url));

function loadConfig() {
  const path = process.env.RECALL_CONFIG_PATH;
  if (!path || !existsSync(path)) {
    return { ...defaultConfig };
  }
  const file = JSON.parse(readFileSync(path, 'utf8'));
  return {
    ...defaultConfig,
    ...file,
    storage: { ...defaultConfig.storage, ...file.storage },
    capture: { ...defaultConfig.capture, ...file.capture },
    knowledge: { ...defaultConfig.knowledge, ...file.knowledge },
    mcp: { ...defaultConfig.mcp, ...file.mcp },
  };
}

const config = loadConfig();
const dbPath = process.env.RECALL_DB_PATH ?? config.storage?.dbPath ?? './recall.db';
const db = getDb(dbPath);

const server = createMcpServer(db, config);
server.start();
