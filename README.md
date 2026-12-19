# Browser Recall

A local browser activity recorder and API-replay daemon — observes the authenticated requests your browser already makes (storing zero cookies, passwords, or auth tokens) so AI agents can replay endpoints directly in milliseconds instead of clicking through the DOM.

[![Watch the Browser Recall Live Product Film (01:54)](https://huggingface.co/spaces/kdcyberdude/dejaweb/resolve/main/live-film-cover.jpg)](https://huggingface.co/spaces/kdcyberdude/dejaweb/resolve/main/BrowserRecall-Live-Film.mp4)

> **▶ [Watch the Live Product Film (01:54)](https://huggingface.co/spaces/kdcyberdude/dejaweb/resolve/main/BrowserRecall-Live-Film.mp4)** · **[Case-Study Film (02:52)](https://huggingface.co/spaces/kdcyberdude/dejaweb/resolve/main/DejaWeb.mp4)** · **[Read the DéjàWeb / Halo GRPO Study ↗](https://huggingface.co/spaces/kdcyberdude/dejaweb)**
>
> *Post-training Inkling 2 Mini with Halo offline GRPO cut browser UI actions in half while raising clean solve rate across RecallBench held-out workflows.*

## Install (one command: Recall Server + Recall DB + Recall Extension + MCP + autostart)

**macOS / Linux**

```bash
curl -fsSL https://raw.githubusercontent.com/kdcyberdude/browser-recall/main/install.sh | bash
```

**Windows** (PowerShell)

```powershell
powershell -ExecutionPolicy Bypass -c "irm https://raw.githubusercontent.com/kdcyberdude/browser-recall/main/install.ps1 | iex"
```

| Part | What it is | Where it ends up |
|---|---|---|
| **Recall Server** | One background process: records your browser over CDP, serves MCP at `http://127.0.0.1:8765/mcp` (tools `query`, `request`) and the extension at `ws://127.0.0.1:8765/ws` | `~/.browser-recall/server`, starts at login |
| **Recall DB** | SQLite file with the recordings; written only by the Recall Server | `~/.local/share/browser-recall/capture.db` |
| **Recall Extension** | Brave/Chrome/Chromium overlay: command bar, voice, History, Tasks, Settings | `~/.browser-recall/extension` (Load unpacked) |
| **MCP for AI agents** | The Recall Server's `/mcp` registered with Antigravity, Claude Code, Codex, Cursor, Gemini CLI, VS Code, Windsurf, Claude Desktop (whichever are installed) | each agent's own config |

The installer:

1. installs [uv](https://docs.astral.sh/uv/) (which fetches Python 3.11+ if needed) and puts everything in `~/.browser-recall`;
2. asks which AI provider the agent uses (OpenAI, Anthropic, or any OpenAI-compatible API) and saves the key to `~/.config/browser-recall/settings.json` (mode 600);
3. starts the Recall Server now and at every login (systemd user service on Linux, LaunchAgent on macOS, Task Scheduler on Windows; no admin needed);
4. registers the MCP server with every AI agent it finds;
5. adds the `browser-recall` command and, in **every installed Brave, Chrome and Chromium** (`BR_BROWSER=brave` for just one), opens the two pages that need one click each (browsers don't let scripts do these):
   - `brave://inspect/#remote-debugging` (`chrome://…` in Chrome): turn on remote debugging, then click **Allow** when the browser asks;
   - `brave://extensions` (`chrome://extensions`): turn on **Developer mode**, click **Load unpacked**, pick `~/.browser-recall/extension` (the path is on the clipboard).

   The server records one browser at a time and tries Brave first (native, snap and flatpak installs, Beta and Nightly too).
   **Voice in Brave**: Brave has no built-in speech service, so the extension sends the audio to the Recall Server,
   which transcribes it with your OpenAI key (saved by the installer, or `STT_*` in `~/.config/browser-recall/service.env`).
   If you pick another provider, the installer offers to add an OpenAI key just for voice.

Then press **Alt+Shift+K** (**Cmd+Shift+K** on Mac) on any page. Run the installer again to update; recordings and settings are kept.

### The `browser-recall` command

```bash
browser-recall status                    # Recall Server, browser connection, AI provider, Recall DB, MCP registrations
browser-recall start | stop | restart
browser-recall logs -f
browser-recall provider                  # change AI provider / API key
browser-recall mcp install               # register MCP with every AI agent found
browser-recall mcp install claude-code   # ...or just one: antigravity, claude-code, codex, cursor,
browser-recall mcp uninstall codex       #    gemini-cli, vscode, windsurf, claude-desktop
browser-recall mcp status
browser-recall uninstall [--purge]       # --purge also deletes the Recall DB and settings
```

Any other MCP client: add the Streamable HTTP server `http://127.0.0.1:8765/mcp`, or for stdio-only clients run
`~/.browser-recall/server/.venv/bin/python ~/.browser-recall/server/mcp_stdio.py`. `/mcp` only accepts local clients:
requests from web pages (any `Origin` other than the extension) or with a non-local `Host` are refused.

Installer options are environment variables: `BR_PORT=8800`, `BR_REF=<branch>`, `BR_MCP=claude-code,codex` (only these agents),
`BR_NO_MCP=1`, `BR_NO_AUTOSTART=1`, `BR_PROVIDER=openai BR_API_KEY=…` for a non-interactive install (see the header of
[install.sh](install.sh)). Server log: `~/.local/share/browser-recall/server.log`. Extra server environment (e.g. `STT_BASE_URL`, `STT_MODEL`, `STT_API_KEY` for voice in Brave) goes in `~/.config/browser-recall/service.env` as `KEY=VALUE` lines; run `browser-recall restart` after editing it.

### Repository layout

| Folder | What it is |
|---|---|
| `extension/` | Recall Extension (MV3, plain JS, no build step) |
| `server/browser_recall/` | Python package with the core: `store` (Recall DB), `recorder` (CDP recorder), `mcp_tools` (MCP `query`/`request`), `snapshot`, `page_js` (+ `replay-page-js.json`) |
| `server/` | Recall Server app (`server.py`, `providers.py`, `privacy.py`, `capture.py`), `cli.py`, `mcp_install.py`, `mcp_stdio.py`, tests |
| `extension/docs/` | Extension UX notes and screenshots |
| `daemon/`, `mcp/`, `knowledge/`, `storage/`, … | Node.js recorder daemon and its stdio MCP server, documented below. Not installed by the installer (the Recall Server replaces it for users); Halo's eval harness still launches it for the `browser_recall` backend |
| `install.sh`, `install.ps1`, `uninstall.*` | Installers |

### Development and Halo

This repository is the only home of Browser Recall: Recall Server, Recall DB, Recall Extension, the Node daemon and both
MCP servers. Halo (training and evaluation) uses it as a dependency instead of keeping copies:

- Halo's `recall_agent` depends on the `browser-recall` Python package (`server/`, pinned to a commit), and its
  `recall_agent.harness.{recall_store,cdp_recorder,recall_mcp}` modules are aliases of
  `browser_recall.{store,recorder,mcp_tools}`, so RL/eval runs record and replay with exactly the code users run.
- Halo's eval harness launches the Node daemon from a browser-recall checkout (`$BROWSER_RECALL_DIR`).

```bash
cd server && uv sync --group dev && uv run pytest -q   # unit + e2e (headless Chromium with the unpacked extension)
uv run python server.py                                # run the Recall Server from the checkout
```

After changing `server/browser_recall/`, bump the pinned commit in Halo's `recall_agent/pyproject.toml`
(`uv lock --upgrade-package browser-recall`).

## What Recall Does

Recall connects to a running Chromium-based browser via the Chrome DevTools Protocol (CDP) and silently records a rich, structured log of all browser activity:

- **Page navigations** — every URL visited, with timestamps and titles
- **Network traffic** — HTTP requests and responses, with headers and response bodies (up to a configurable limit)
- **DOM interactions** — clicks, form fills, and keyboard shortcuts, with element context
- **Accessibility snapshots** — periodic captures of the full AX tree, diff-able across interactions
- **Cookies** — full cookie jar snapshots on auth events and at regular intervals
- **WebSocket messages** — bidirectional frame capture with payload storage
- **Correlations** — inferred causal links between user interactions and network requests

All data lands in a local SQLite database you own entirely. No cloud, no telemetry.

## Architecture

```
  Browser (CDP remote debugging)
        │  ws://127.0.0.1:<port>
        ▼
  ┌─────────────────────────────────────────────────────────────┐
  │  BrowserWatcher  ─── DevToolsActivePort, direct wsUrl, or /json/version port discovery
  │       │  browser-connected / browser-disconnected events
  │       ▼
  │  TargetSessionManager  ─── attaches to page/iframe targets
  │       │  target-attached / session-event forwarding
  │       ▼
  │  ┌────────────┐  ┌──────────────┐  ┌──────────────────┐
  │  │ Network    │  │ Navigation   │  │  Interaction     │
  │  │ Inspector  │  │ Tracker      │  │  Logger          │
  │  └────┬───────┘  └──────┬───────┘  └──────┬───────────┘
  │       │                 │                  │
  │       ▼                 ▼                  ▼
  │  ┌─────────────────────────────────────────────┐
  │  │           CorrelationEngine                 │
  │  └─────────────────────────────────────────────┘
  │       │
  │  ┌────┴──────────────────┐
  │  │  CookieHarvester      │
  │  │  AXSnapshotter        │
  │  └───────────────────────┘
  │       │
  │       ▼
  │  SQLite DB (recall.db)
  │       │
  │  KnowledgeExtractor  ─── api_endpoints, ax_diffs, domain_knowledge
  │       │
  │  Health Server :7331
  └─────────────────────────────────────────────────────────────┘
```

### Knowledge layer & MCP

On top of raw evidence tables, **KnowledgeExtractor** continuously builds:

- `**api_endpoints`** — normalized URL patterns (`/users/:id`), inferred JSON Schemas, auth hints, and a few example request/response pairs per endpoint.
- `**ax_diffs**` — unified-diff style changes between accessibility snapshots (linked from correlations).
- `**domain_knowledge**` — per-domain Markdown summaries (APIs, workflows, auth).

Configure under `knowledge` in `[config/defaults.json](config/defaults.json)`.

**MCP server** (Model Context Protocol) exposes tools for LLMs: `get_current_context`, `get_api_schema`, `get_domain_knowledge`, `search_history`, `replay_api_call`, etc.

The MCP server starts automatically when the daemon starts (`npm start`). Wire your MCP client (Claude Desktop, Cursor, etc.) to `node mcp/index.js` with stdio transport — it will connect to the same database the daemon is writing to.

```jsonc
// Example Cursor / Claude Desktop MCP config
{ "command": "node", "args": ["/path/to/browser_recall/mcp/index.js"] }
```

### Recall layer for agents (MCP over HTTP, in the daemon)

The daemon also serves an MCP endpoint at `http://127.0.0.1:<mcp.httpPort>/mcp` (default 7332, env `RECALL_MCP_PORT`;
JSON-RPC over POST, session id in the `mcp-session-id` header). It runs inside the daemon so tools can use the live
CDP sessions. Model-facing tools:

- `recall_lookup(site, intent)` — BM25 top-5 **endpoint cards** for a site (method, URL pattern, typed params with
  examples and allowed `<select>` values, CSRF source, effect, success check), ~300 tokens each.
- `recall_replay(card_id, params)` — runs the request with new params **inside the recorded page** (`fetch` with the
  page's own cookies), re-reads the CSRF token from the page, follows redirects, checks the recorded success
  condition and returns `status / check_passed / final_url / csrf_refreshed` plus the response as page text.

Harness-only JSON-RPC methods: `recall/bind {target_id, sites, stores, write_store}` (bind a session to a page
target, a site-name→origin map and card stores), `recall/record {note}` (build cards from the evidence recorded since
the last bind/record into `recall_cards`), `recall/cards`, `recall/stats`. Cards are built by `knowledge/cards.js`
(a port of the Python agent harness recorder; `test/recall-cards.test.js` checks byte parity against golden
fixtures) from `network_requests`/`network_responses` via `knowledge/card-source.js`; replay is
`daemon/recall-replay.js` with the in-page JS in `server/browser_recall/replay-page-js.json` (the one source, also loaded by the Python package and Halo's harness; edit there).

## Features


| Phase | Feature                                                             | Status |
| ----- | ------------------------------------------------------------------- | ------ |
| **0** | Project scaffold — DB schema, health server, storage writers        | ✅ Done |
| **1** | Browser discovery and CDP connection (`BrowserWatcher`)             | ✅ Done |
| **2** | Target session lifecycle — attach/detach, CDP client                | ✅ Done |
| **3** | Network request/response capture with body retrieval                | ✅ Done |
| **4** | Page navigation recording (`page_visits` table)                     | ✅ Done |
| **5** | Accessibility snapshots + interaction logging (click/fill/keypress) | ✅ Done |
| **6** | Correlation engine — links interactions to network requests         | ✅ Done |
| **7** | Cookie harvesting + WebSocket session/message capture               | ✅ Done |
| **8** | Optional JS fallback instrumentation (fetch/XHR override)           | ✅ Done |


## Requirements

- **Node.js** ≥ 20
- A Chromium-based browser (Brave or Chrome) running with remote debugging enabled

## Quick Start

### 1. Enable remote debugging in your browser

**Brave:**

```bash
open -a "Brave Browser" --args --remote-debugging-port=9222
```

**Chrome:**

```bash
open -a "Google Chrome" --args --remote-debugging-port=9222
```

Or launch the browser normally — Recall detects the `DevToolsActivePort` file written by Chromium in the user data directory automatically (no `--remote-debugging-port` flag needed if you use the default user data dir).

### 2. Install and start

```bash
npm install
npm start
```

Recall starts, opens (or creates) `./recall.db`, and prints:

```
[recall] health server listening on http://localhost:7331
[recall] daemon started
[recall] db: ./recall.db
[recall] health: http://localhost:7331/health
```

### 3. Verify it's working

```bash
curl http://localhost:7331/health
```

## Configuration

Edit `config/defaults.json` or use environment variables:


| Field                              | Env var              | Default           | Description                                                                                                                                                                                |
| ---------------------------------- | -------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `storage.dbPath`                   | `RECALL_DB_PATH`     | `./recall.db`     | SQLite database file path                                                                                                                                                                  |
| `health.port`                      | `RECALL_HEALTH_PORT` | `7331`            | Health server port                                                                                                                                                                         |
| *(entire config file)*             | `RECALL_CONFIG_PATH` | —                 | Path to a JSON file merged over `defaults.json` (used by integration tests and alternate deployments)                                                                                      |
| `capture.maxBodySizeBytes`         | —                    | `524288` (512 KB) | Max response body stored per request                                                                                                                                                       |
| `capture.dedupeIdenticalNetworkMs` | —                    | `5000`            | Within this many milliseconds, a second capture with the same target session, URL, method, status, headers, request body, and response body is not written (set to `0` to store every row) |
| `capture.maxWsPayloadBytes`        | —                    | `65536` (64 KB)   | Max WebSocket frame payload stored                                                                                                                                                         |
| `capture.axSnapshotDebounceMs`     | —                    | `500`             | Debounce delay for AX snapshots after interactions                                                                                                                                         |
| `capture.captureInteractions`      | —                    | `true`            | Record DOM interactions (click/fill/keypress)                                                                                                                                              |
| `capture.captureAx`                | —                    | `true`            | Capture accessibility tree snapshots                                                                                                                                                       |
| `capture.captureNetwork`           | —                    | `true`            | Capture network requests/responses                                                                                                                                                         |
| `capture.captureCookies`           | —                    | `true`            | Capture cookie snapshots                                                                                                                                                                   |
| `capture.captureWebSockets`        | —                    | `true`            | Capture WebSocket sessions and messages                                                                                                                                                    |
| `capture.captureIncognito`         | `RECALL_CAPTURE_INCOGNITO` | `false`      | When `true`, attach to non-default browser contexts (incognito). Default is off so private windows are not monitored until you opt in.                                                      |
| `capture.jsFallbackEnabled`        | —                    | `false`           | Enable JS-level fetch/XHR interception as fallback                                                                                                                                         |
| `capture.excludeDomains`           | —                    | `[]`              | Domain list to skip entirely                                                                                                                                                               |
| `capture.excludeUrlPatterns`       | —                    | `[]`              | URL substring patterns to skip                                                                                                                                                             |
| `browsers[].name`                  | —                    | `"brave"`         | Internal browser identifier                                                                                                                                                                |
| `browsers[].userDataDir`           | —                    | see defaults      | Path to browser profile directory (watches `DevToolsActivePort` inside it)                                                                                                                 |
| `browsers[].wsUrl`                 | —                    | —                 | Optional: connect directly to this browser-level CDP WebSocket (no profile file; good for headless)                                                                                        |
| `browsers[].port`                  | —                    | —                 | Optional: if set without `userDataDir`, discover WS URL via `http://127.0.0.1:{port}/json/version`                                                                                         |
| `browsers[].enabled`               | —                    | `true`/`false`    | Whether to monitor this browser                                                                                                                                                            |
| `observability.logLevel`           | —                    | `info`            | `debug`                                                                                                                                                                                    |
| `observability.maxLogBufferSize`   | —                    | `500`             | Ring buffer size for in-memory logs served at `/logs`                                                                                                                                      |


### JS Fallback Mode

When `capture.jsFallbackEnabled` is `true`, Recall injects an additional script into every new document that overrides `window.fetch` and `window.XMLHttpRequest`. Network events from these overrides are captured via `Runtime.consoleAPICalled` and stored as synthetic `network_request` rows (with `initiator_type = 'js-fallback'`).

This is a fallback for environments where CDP network events are incomplete. Deduplication prevents double-counting when both CDP and the JS override fire for the same request.

## Health and observability

```
GET http://localhost:7331/health   # JSON: uptime, memory, flat metrics snapshot
GET http://localhost:7331/metrics    # Prometheus text: legacy `recall_*` + registry `recall_reg_*`
GET http://localhost:7331/status   # JSON: aggregated health (healthy / degraded / error) and nested breakdown
GET http://localhost:7331/logs       # JSON: recent structured logs (?level=warn&module=prefix&limit=100)
```

**Response fields:**


| Field                  | Description                                           |
| ---------------------- | ----------------------------------------------------- |
| `connected_browsers`   | Number of browsers currently connected                |
| `attached_targets`     | Number of active CDP target sessions                  |
| `attach_failures`      | Cumulative target attach failures                     |
| `network_requests`     | Total network requests captured                       |
| `network_responses`    | Total responses stored                                |
| `body_success_rate`    | Fraction of requests with body retrieved successfully |
| `filtered_requests`    | Requests filtered out (static assets, etc.)           |
| `js_fallback_requests` | Requests captured via JS fallback instrumentation     |
| `ws_sessions`          | WebSocket sessions opened                             |
| `ws_messages`          | WebSocket frames captured                             |
| `page_visits`          | Page navigation events recorded                       |
| `ax_snapshots`         | Accessibility tree snapshots taken                    |
| `ax_debounce_skips`    | AX snapshots skipped due to debouncing                |
| `interactions`         | DOM interactions recorded                             |
| `correlations`         | Interaction↔request correlations inferred             |
| `cookie_snapshots`     | Cookie jar snapshots taken                            |
| `db_write_queue_depth` | Current DB write queue depth                          |


## Database Schema

The SQLite database contains the following tables:


| Table                | Description                                                     |
| -------------------- | --------------------------------------------------------------- |
| `browser_sessions`   | One row per browser process connection                          |
| `target_sessions`    | One row per CDP target (page, iframe, etc.)                     |
| `page_visits`        | Navigation events — each URL load within a target               |
| `network_requests`   | HTTP requests with method, URL, headers, timing                 |
| `network_responses`  | HTTP responses with status, headers, body (up to limit)         |
| `interactions`       | DOM events: click, fill, keypress with element context          |
| `ax_snapshots`       | Accessibility tree text captures (taken on load + after clicks) |
| `cookie_snapshots`   | Full cookie jar snapshots (browser-level)                       |
| `cookies`            | Individual cookies per snapshot (name, value, domain, flags)    |
| `websocket_sessions` | WebSocket connection lifecycle                                  |
| `websocket_messages` | Individual WebSocket frames (sent/received)                     |
| `correlations`       | Inferred links: interaction → network_request                   |
| `metrics`            | Time-series operational counters                                |


### Example queries

```sql
-- All pages visited in the last hour
SELECT url, title, started_at FROM page_visits
WHERE started_at > datetime('now', '-1 hour')
ORDER BY started_at DESC;

-- Network requests made during a specific page visit
SELECT url, method, status, duration_ms
FROM network_requests nr
JOIN network_responses resp ON resp.network_request_id = nr.id
WHERE nr.page_visit_id = 42
ORDER BY nr.started_at;

-- All form fills (excludes password fields — those are redacted)
SELECT element_name, field_type, field_value, timestamp
FROM interactions
WHERE type = 'fill'
ORDER BY timestamp DESC;

-- Button clicks and what network requests followed within 2 seconds
SELECT i.element_name, i.timestamp, nr.url, nr.method
FROM interactions i
JOIN correlations c ON c.interaction_id = i.id
JOIN network_requests nr ON nr.id = c.network_request_id
WHERE i.type = 'click'
ORDER BY i.timestamp DESC;
```

## Running Tests

```bash
# Unit tests + observability tests (~217 tests, ~2s)
npm test

# Soak test only (10 seconds)
npm run test:soak

# Live daemon + real CDP browser (requires Chromium on port 9223 or set RECALL_INTEGRATION_CDP_PORT)
npm run test:integration

# Everything including soak (~218 tests, ~13s)
npm run test:all
```

Tests use Node's built-in `node:test` runner — no additional test framework required.

## Directory Structure

```
recall/
├── daemon/
│   ├── index.js               # Main entry point — wires all modules together
│   ├── browser-watcher.js     # Browser discovery (profile file, wsUrl, or port)
│   ├── logger.js              # Structured logs + ring buffer for /logs
│   ├── metrics.js             # Central counters/gauges/histograms for /metrics
│   ├── target-session-manager.js  # CDP session lifecycle
│   ├── network-inspector.js   # Network request/response capture
│   ├── navigation-tracker.js  # Page visit tracking
│   ├── ax-snapshotter.js      # Accessibility tree snapshots
│   ├── interaction-logger.js  # DOM interaction capture
│   ├── correlation-engine.js  # Interaction↔request correlation
│   ├── cookie-harvester.js    # Cookie snapshot collection
│   ├── tab-recorder.js        # Tab open/close tracking
│   └── injected-script.js     # In-page script (interactions + JS fallback)
├── storage/
│   ├── db.js                  # SQLite connection, schema, write queue
│   └── writers/               # Per-table CRUD helpers
│       ├── browser-sessions.js
│       ├── target-sessions.js
│       ├── page-visits.js
│       ├── network-requests.js
│       ├── network-responses.js
│       ├── interactions.js
│       ├── ax-snapshots.js
│       ├── cookies.js
│       ├── websockets.js
│       └── correlations.js
├── health/
│   └── server.js              # HTTP health + metrics endpoint
├── config/
│   └── defaults.json          # Default configuration
└── test/
    ├── phase0-scaffold.test.js
    ├── phase1-connection.test.js
    ├── phase2-targets.test.js
    ├── phase3-network.test.js
    ├── phase4-navigation.test.js
    ├── phase5-ax-interactions.test.js
    ├── phase6-correlation.test.js
    ├── phase7-cookies-websockets.test.js
    ├── phase8-fallback.test.js
    └── soak.test.js
```

## Known Limitations

- **Single machine only** — Recall runs on the same machine as the browser. Remote CDP is not supported.
- **Chromium only** — Firefox DevTools Protocol (FDTP) is not supported. Only Chromium-based browsers (Chrome, Brave, Edge, Arc) work.
- **Incognito / extra profiles** — By default Recall does **not** attach to targets in a non-default browser context (Chrome sets `browserContextId` on incognito tabs). Set `capture.captureIncognito` to `true` or `RECALL_CAPTURE_INCOGNITO=true` to monitor those windows. Normal profile tabs are unchanged. You must connect to the same running browser instance (for example the profile that has remote debugging enabled). A completely separate Chrome process with debugging disabled is invisible, as expected.
- **Static assets filtered** — `.js`, `.css`, image, font, and sourcemap requests are filtered out by default to reduce noise. Adjust `EXCLUDED_EXTENSIONS` in `network-inspector.js` if you need them.
- **Response body capture is best-effort** — Bodies are retrieved via `Network.getResponseBody` after load completes. Streamed or early-terminated responses may fail silently; `body_success_rate` in health metrics tracks this.
- **AX tree size** — Very complex pages may produce large AX snapshots. The stored tree is capped at 50,000 characters and 20 levels deep.
- **Cookie values stored plaintext** — Cookie values (excluding `HttpOnly` flags) are stored as-is in SQLite. Secure the database file appropriately.
- **JS fallback deduplication is approximate** — The 5-second dedup window may miss true duplicates on very slow connections, or may incorrectly suppress distinct rapid-fire requests to the same URL.
- **Identical network deduplication** — When `capture.dedupeIdenticalNetworkMs` is greater than zero, a repeat call that matches the previous capture in full (including response body) within that window is not stored. Legitimate back-to-back identical API calls are collapsed; set the window to `0` if you need every row.

## License

MIT