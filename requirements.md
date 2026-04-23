# Recall — Complete Spec (Revised PoC v1)

> **Tagline:** Passively records structured browser activity for later AI understanding and workflow reconstruction.

---

## 1. Executive Summary

Recall is a **local browser activity recorder** for Chromium-based browsers. Its purpose is to capture **enough structured evidence from real human browser use** that a later system can understand how a web application works and potentially operate it through APIs and session context without needing to re-drive the browser from scratch.

This is a **proof-of-concept system**, not a production security-hardened product. For now, the goal is:

- prove the recorder can attach reliably to a browser
- capture meaningful user workflows end-to-end
- store them in a form that is queryable and useful for downstream AI systems
- identify the true platform limits and engineering tradeoffs

This version intentionally prioritizes **correctness, feasibility, observability, and usefulness of captured traces** over security/privacy hardening.

---

## 2. Product Goal

### 2.1 Core Goal

Recall should capture a **structured, queryable, best-effort workflow trace** of what a person does in a browser.

A useful trace is not merely “raw browser logs.” It should allow a later system to answer questions like:

- What page state was visible when the user performed an action?
- What element did they interact with?
- What network requests followed?
- What responses came back?
- What changed on the page afterward?
- What cookies/session context existed at that time?
- Can a common workflow be reconstructed from these records?

### 2.2 What Success Looks Like

A successful PoC should demonstrate at least these outcomes:

1. **Workflow Understanding**  
   Given stored traces, a developer or model can explain how a workflow works without re-observing it manually.

2. **Request/Response Recovery**  
   For a meaningful subset of SaaS workflows, Recall captures the relevant requests, responses, and session context needed to understand backend interactions.

3. **Action-to-Effect Correlation**  
   The system can link a user action to resulting requests and resulting UI changes with reasonable confidence.

4. **Stable Passive Operation**  
   The daemon can run locally for long periods without materially disrupting browsing.

---

## 3. Product Truths and Non-Goals

### 3.1 Product Truths

Recall is:

- **local-first**
- **passive**
- **best-effort**, not perfect
- focused on **recording**, not acting
- intended to support later AI reasoning/replay systems, which are out of scope here

### 3.2 Important Truth Boundary

Recall does **not** “capture everything.” It captures a **broad, structured best-effort trace** of browser activity, with explicit blind spots and measurable coverage.

Any claim of universal capture should be avoided.

### 3.3 Non-Goals for This PoC

Out of scope for now:

- security hardening
- privacy restrictions and redaction beyond minimal defaults
- multi-user sync/cloud ingestion
- cross-machine orchestration
- model prompting, reasoning, or replay logic
- production-scale storage/retention systems
- guaranteed support for all browser surfaces and all web architectures

---

## 4. Recommended v1 Scope

### 4.1 In Scope

Recall v1 should support:

- Chromium-based browsers with local DevTools remote debugging enabled
- local attachment through `DevToolsActivePort`
- one or more configured browsers on the same machine
- main-frame pages and attached child targets where available
- full-page navigations and SPA navigations
- accessibility-tree snapshots as the primary semantic UI representation
- user interactions: click, fill, keypress
- network requests and responses for relevant resource types
- cookie snapshots
- WebSocket session and frame logging where available
- console warnings/errors
- local SQLite persistence
- health and observability metrics

### 4.2 Explicitly Weak / Partial Areas in v1

Recall v1 may have partial or degraded support for:

- cross-origin iframes unless successfully auto-attached as related targets
- out-of-process iframes (OOPIFs)
- worker-driven activity
- service-worker-only network behavior
- SSE / streaming responses
- canvas / WebGL-first interfaces
- browser internal pages
- very large response bodies
- apps with poor accessibility semantics
- pages that behave differently when DevTools/CDP is present

### 4.3 Out of Scope for v1

- complete Service Worker instrumentation
- video/audio/media capture
- screenshot/video replay as a default feature
- Firefox/Safari support
- system-wide packet interception
- guaranteed capture of all uploads/downloads

---

## 5. Feasibility Assessment

### 5.1 Overall Feasibility

The project is **feasible as a PoC**.

The basic combination is valid:

- Chromium remote debugging / CDP for network + page + runtime + accessibility + target lifecycle
- injected page script for interaction capture and optional fallback instrumentation
- SQLite for local structured persistence

### 5.2 What Is Feasible Today

Feasible and realistic:

- browser attachment via `DevToolsActivePort`
- event-driven collection of page lifecycle and network activity
- reliable capture of many XHR/fetch/document requests
- response body capture for many but not all cases
- interaction logging for standard DOM-driven apps
- cookie snapshotting
- semantic page snapshots via accessibility tree
- basic multi-browser and multi-tab support

### 5.3 What Should Not Be Overpromised

Do not overpromise:

- complete iframe coverage
- complete request/response body coverage in all cases
- complete understanding of highly custom UIs
- perfect causality between actions and backend effects
- complete support for worker/service-worker mediated traffic

---

## 6. User Value Proposition

Recall gives a downstream system a **real-world map of how a web application is actually used**.

Instead of relying on documentation, reverse engineering, or synthetic automation only, Recall captures:

- actual authenticated sessions
- actual UI paths taken by real users
- actual API calls and responses
- actual sequences of page state changes

That makes it valuable for:

- understanding workflows
- building grounded automation
- generating internal documentation of app behavior
- tracing action-to-network-to-state transitions
- collecting training or retrieval data for AI systems

---

## 7. System Architecture

### 7.1 High-Level Architecture

```text
┌─────────────────────────────────────────────────────────────────┐
│                        USER MACHINE                             │
│                                                                 │
│   Chromium Browser(s)                                           │
│   ├─ Brave                                                      │
│   ├─ Chrome                                                     │
│   └─ Edge                                                       │
│       │                                                         │
│       │ DevToolsActivePort + browser-level CDP WebSocket        │
│       ▼                                                         │
│   Recall Daemon (Node.js)                                       │
│   ├─ Browser Watcher                                            │
│   ├─ Target Session Manager                                     │
│   ├─ Tab / Target Recorder(s)                                   │
│   ├─ Network Inspector                                          │
│   ├─ Interaction Logger                                         │
│   ├─ AX Snapshotter                                             │
│   ├─ Cookie Harvester                                           │
│   ├─ Correlation Engine                                         │
│   └─ Health / Metrics Server                                    │
│       │                                                         │
│       ▼                                                         │
│   SQLite Database                                               │
│   └─ recall.db                                                  │
└─────────────────────────────────────────────────────────────────┘
```

### 7.2 Core Design Choice

The canonical connection mechanism is:

1. read `DevToolsActivePort` from the configured browser user-data directory
2. connect to the browser-level WebSocket endpoint using the path found there
3. manage targets/sessions from that browser connection

This is the **single source of truth** for browser discovery in v1.

### 7.3 Why This Matters

This removes ambiguity from the build:

- no primary dependency on fixed ports in config
- no required wrapper launch scripts for normal operation
- no assumption that `/json` or `/json/version` discovery is available
- no need to treat port-based launch flags as the main setup method

---

## 8. Browser Connection Model

### 8.1 Browser Discovery

For each enabled browser:

1. locate its user data directory
2. check for `DevToolsActivePort`
3. if present, read:
   - active port
   - websocket path
4. construct browser-level WS URL
5. connect without setting an Origin header

### 8.2 Reconnect Behavior

The daemon should use both:

- filesystem watch on `DevToolsActivePort`
- periodic poll fallback

This handles:

- browser start
- browser restart
- websocket UUID changes
- missed file events

### 8.3 Session Model

The daemon should maintain:

- one **browser session** per connected browser instance
- multiple **target sessions** under it
- one recorder per relevant target/session

### 8.4 Auto-Attach Requirement

The recorder should be designed around **target auto-attach**, not only page discovery.

That means the architecture should be ready to attach to related targets such as:

- page targets
- child frame targets where surfaced as separate targets
- workers where useful

Even if v1 only fully supports a subset, the session model should not assume “one tab == one total universe of events.”

---

## 9. Target and Frame Coverage Model

### 9.1 Main Requirement

Recall must treat target/session coverage as a first-class concern.

### 9.2 Coverage Reality

Modern Chromium browsing can involve:

- top-level page targets
- same-process frames
- out-of-process iframes (OOPIFs)
- workers
- service workers

A recorder that only listens at a simplistic tab/page level will miss some useful activity.

### 9.3 v1 Requirement

v1 must:

- reliably capture main page targets
- keep frame identifiers where available
- be architected to support auto-attached related targets
- expose coverage gaps in metrics and logs

### 9.4 User-Facing Truth

Claims such as “every click, including inside all iframes” should not be made.

Correct phrasing:

- clicks are captured in the main frame and in attached/instrumented child frames
- cross-origin and OOPIF coverage is partial unless the child target is attached and instrumented successfully

---

## 10. What Recall Captures

### 10.1 Navigation and Document Lifecycle

Recall captures:

- full-page navigations
- SPA navigations
- page title
- final URL
- redirect updates where observable
- page arrival/departure timestamps
- frame/document identity where available

### 10.2 Semantic UI State

Recall captures the **accessibility tree** as the primary semantic UI representation.

It should record snapshots:

- after page load
- after SPA navigation
- after meaningful DOM changes
- optionally on demand during debugging/testing

The AX tree is valuable because it is closer to semantics than raw DOM/CSS.

However, it is not complete page understanding. Some pages will have poor or incomplete accessibility semantics.

### 10.3 User Interactions

Recall captures:

- clicks
- form fills / changes
- keypresses of interest

For each interaction, it should store:

- timestamp
- element role
- semantic name
- visible text where useful
- tag name
- semantic breadcrumb path
- href for links when applicable
- field label/type/value for fills
- coordinate data where useful
- frame / document linkage where available

### 10.4 Network Activity

Recall captures qualifying network requests and responses.

Primary target resource categories:

- XHR
- Fetch
- Document
- WebSocket
- Other request types that are clearly not static assets and are useful to workflow reconstruction

It should usually exclude:

- Script
- Stylesheet
- Image
- Font
- Media
- Manifest
- Ping

and common static-asset URL patterns.

### 10.5 Response Bodies

Response body capture is a **best-effort capability**.

The primary mechanism is CDP response-body retrieval. In some environments or edge cases, coverage will not be complete.

### 10.6 Cookies / Session State

Recall captures cookie snapshots sufficient to understand session state over time.

### 10.7 WebSocket Traffic

Recall captures:

- websocket session metadata
- sent/received frames where available
- timestamps

### 10.8 Console Errors and Warnings

Recall captures console warnings/errors and unhandled exceptions/rejections useful for debugging and state understanding.

---

## 11. Key Product Output: Workflow Trace

The most important stored object is not a raw event. It is a **workflow trace** composed of linked evidence.

A useful workflow trace should be reconstructable as:

1. user enters or is on a page
2. recorder stores semantic page state
3. user performs an interaction
4. one or more requests follow
5. responses are received
6. page state changes
7. all of the above are linked by time and confidence

### 11.1 Required Correlation Capability

The system must attempt to infer:

- which interaction likely triggered which requests
- which requests likely led to which page-state changes
- when the confidence is weak versus strong

This correlation layer is core product value, not an optional extra.

---

## 12. Trigger and Event Model

Recall is primarily event-driven.

### 12.1 Main Triggers

- browser connect/disconnect
- target created/destroyed
- page load events
- in-document navigation events
- DOM update signals
- network request/response lifecycle events
- runtime console events
- websocket events
- periodic cookie snapshot timer

### 12.2 Event Philosophy

Every event should be handled in a way that is:

- idempotent where possible
- attributable to browser/tab/target/frame/document context
- safe to skip if filtered out
- observable in logs/metrics when dropped or partially handled

---

## 13. Injected Script Strategy

### 13.1 Role of Injected Script

The injected script is responsible for:

- capturing user interactions in page context
- improving interaction semantics beyond what CDP alone provides
- optionally providing fallback instrumentation later

### 13.2 v1 Guidance

For v1, the injected script should focus on:

- click interception
- fill/change interception
- keypress capture
- semantic extraction helpers
- SPA navigation hints if useful

### 13.3 Important Constraint

The injected script must be treated as **minimally invasive**.

It must:

- avoid modifying page behavior
- avoid throwing errors into the page
- avoid high overhead
- avoid broad monkey-patching in the earliest stable version

### 13.4 Fetch/XHR Overrides

Fetch/XHR monkey-patching should **not** be foundational for v1.

Recommended stance:

- primary v1 path: CDP-only network and body capture
- later optional fallback: JS fetch/XHR override behind a config flag

This reduces breakage risk.

---

## 14. Data Model Principles

### 14.1 Key Requirement

The database should not only store events. It should support:

- reconstruction
- joins across related events
- confidence-aware causality
- efficient time and page-centric queries

### 14.2 Identity Model

Every meaningful record should try to carry enough identity to answer:

- which browser session did this occur in?
- which target/session did it occur in?
- which tab or top-level page did it belong to?
- which frame was involved?
- which logical page visit / document lifecycle was active?

### 14.3 Missing Piece in Original Spec

A plain `page_visit_id` is not enough for all workflows.

v1 should add stronger identifiers such as:

- `target_id`
- `target_session_id`
- `frame_id`
- `top_level_frame_id`
- `loader_id` or equivalent document identity where available

These do not need to be perfect, but they are necessary for robust correlation.

---

## 15. Revised Storage Design

Below is the recommended conceptual schema direction for v1.

### 15.1 Browser Sessions

One row per connected browser instance lifecycle.

Fields:

- id
- browser_name
- browser_profile / userDataDir
- started_at
- ended_at
- browser_version
- protocol_version
- websocket_url_hash or connection fingerprint

### 15.2 Target Sessions

One row per attached target/session lifecycle.

Fields:

- id
- browser_session_id
- target_id
- target_type
- parent_target_id (nullable)
- attached_at
- detached_at
- url_at_attach

### 15.3 Page Visits / Documents

Separate logical navigation tracking from low-level document identity.

Suggested fields:

- id
- browser_session_id
- target_session_id
- tab_id / top-level target reference
- frame_id
- loader_id or document identity
- url
- domain
- title
- navigation_type
- referrer_url
- started_at
- ended_at

### 15.4 AX Snapshots

Fields:

- id
- page_visit_id
- target_session_id
- frame_id
- captured_at
- trigger
- tree_text
- node_count
- snapshot_hash

### 15.5 Interactions

Fields:

- id
- page_visit_id
- target_session_id
- frame_id
- type
- timestamp
- element_role
- element_name
- element_text
- element_tag
- element_path
- element_href
- field_label
- field_type
- field_value
- key
- modifiers
- x
- y

### 15.6 Network Requests

Fields:

- id
- browser_session_id
- target_session_id
- frame_id
- page_visit_id (nullable if unresolved)
- cdp_request_id
- loader_id
- url
- method
- resource_type
- initiator_type
- request_headers
- request_body
- request_body_json
- started_at
- completed_at
- status
- error_text

### 15.7 Network Responses

Fields:

- id
- network_request_id
- status_code
- status_text
- mime_type
- response_headers
- response_body
- response_body_json
- response_body_truncated
- ttfb_ms
- duration_ms
- body_size_bytes
- source
- capture_success

### 15.8 Cookie Snapshots and Cookies

Cookie snapshots should remain grouped by capture time / browser session.

Recommended note: prefer modern cookie retrieval APIs rather than deprecated protocol calls where possible.

### 15.9 WebSocket Sessions and Messages

Add target/frame linkage where possible.

### 15.10 Correlations

Add a dedicated correlation table.

Suggested fields:

- id
- interaction_id
- network_request_id (nullable)
- resulting_ax_snapshot_id (nullable)
- correlation_type
- confidence_score
- inferred_by
- created_at

This is one of the most important additions.

---

## 16. Correlation Engine Requirements

### 16.1 Why It Exists

Without correlation, Recall becomes a large collection of disjoint browser logs.

With correlation, it becomes a dataset of actionable workflows.

### 16.2 Minimum v1 Heuristics

The system should infer candidate links based on:

- temporal proximity
- frame / target matching
- same document/loader context
- navigation boundaries
- known request initiator metadata
- DOM/AX change timing after request completion

### 16.3 Output

For each interaction, the system should attempt to identify:

- candidate triggered requests
- candidate resulting state changes
- confidence score

### 16.4 Product Requirement

The correlation system can be heuristic, but it must be explicit and measurable.

---

## 17. Filtering Strategy

### 17.1 Goal

Do not store useless noise by default.

### 17.2 Exclusions

Filter out:

- obvious static assets
- data URLs
- clearly irrelevant browser-internal requests
- events from targets intentionally excluded

### 17.3 Caveat

Filtering should be conservative. Over-filtering is worse than under-filtering in a PoC, because missed evidence is hard to recover.

---

## 18. Cookie Capture Strategy

### 18.1 Goal

Capture enough cookie/session state to understand how authenticated workflows map to requests over time.

### 18.2 Triggers

Cookie snapshots should occur:

- on browser session start
- periodically
- after likely cookie-changing responses when feasible
- on explicit debugging/testing when needed

### 18.3 Important Note

The implementation should avoid depending on deprecated protocol calls where a newer API exists.

---

## 19. Accessibility Snapshot Strategy

### 19.1 Why AX First

Accessibility trees are a strong semantic abstraction:

- roles
- names
- hierarchy
- useful for model consumption

### 19.2 Limitations

AX trees are incomplete for:

- poorly instrumented apps
- purely graphical/canvas UIs
- some virtualized/dynamic surfaces

### 19.3 v1 Requirement

AX is the **primary semantic representation**, not the only possible future representation.

### 19.4 Future-Compatible Extension

Later optional additions may include:

- targeted DOM metadata for interacted elements
- screenshots around key interactions
- element-level backend node references

---

## 20. Observability and Health Requirements

Observability is mandatory in v1.

### 20.1 Why

Without metrics, the team will not know whether the recorder is:

- attached correctly
- missing targets
- dropping events
- failing body captures
- falling behind on writes

### 20.2 Required Metrics

At minimum, expose:

- current connected browsers
- current attached targets
- target attach failures
- active tabs/targets
- event throughput by type
- DB write queue depth
- response body capture success rate
- dropped/truncated event counts
- AX snapshot count and debounce skips
- cookie snapshot count
- WebSocket message throughput
- process memory usage
- uptime

### 20.3 Health Endpoint

A localhost health endpoint is useful and should include the above summary metrics.

---

## 21. Failure Modes and Truthful Handling

Recall must prefer **truthful partial capture** over silent false confidence.

### 21.1 Required Behavior

When capture is partial or fails, the system should:

- log the failure reason
- mark the relevant record as partial/missed where possible
- continue running if safe
- expose the issue in metrics

### 21.2 Examples

- response body unavailable → record metadata but mark body capture failed
- target detached mid-request → mark request incomplete
- AX snapshot skipped due to debounce → log counter, not an error
- unsupported surface → store enough metadata to show something existed

---

## 22. Known Blind Spots (Revised)

These should be documented explicitly.

| Scenario | Reality in v1 | Notes |
|---|---|---|
| Cross-origin iframes | Partial | May require separate target attach/instrumentation |
| OOPIFs | Partial | Must be treated as target/session coverage work |
| Service-worker-mediated activity | Partial/weak | Deferred beyond initial PoC |
| SSE / streaming bodies | Weak | Out of primary scope |
| Canvas / WebGL UIs | Weak semantics | Coordinates possible; semantics poor |
| Browser internal pages | Unsupported | Skip intentionally |
| Requests before attachment | Missed | Startup timing matters |
| Very large bodies | Truncated or skipped | Store metadata and flags |
| Apps with poor accessibility semantics | Weak UI understanding | AX still useful but incomplete |
| JS monkey-patching edge cases | Risky | Keep optional and off by default |
| Downloads / some uploads | Partial | Metadata may exist without useful full content |
| Cached / prerendered / prefetched flows | Partial | Correlation may be weak |

---

## 23. Security / Privacy Position for This PoC

For this phase, the system is intentionally optimized for functional proof-of-concept work.

That means:

- secrets, cookies, and request data may be captured as part of proving the workflow-capture concept
- strong privacy/security controls are intentionally deferred
- future hardening is expected, but not a gating requirement for this spec

This is a conscious project decision, not an omission by accident.

---

## 24. Build Plan (Revised)

This build order is optimized for reducing risk and avoiding premature complexity.

### Phase 1 — Browser Discovery and Connection

Build:

- browser watcher
- `DevToolsActivePort` reader
- browser websocket connection
- reconnect logic
- health metrics for connection state

Pass criteria:

- connects reliably to an enabled browser
- detects browser restart
- reconnects automatically
- stays stable during ordinary browsing

### Phase 2 — Target Discovery and Session Model

Build:

- target discovery
- target attach/detach handling
- target session records
- initial support for related targets / auto-attach architecture

Pass criteria:

- page targets tracked cleanly
- target lifecycle visible in DB and metrics
- no session leakage on detach/restart

### Phase 3 — Network Requests and Responses (CDP Only)

Build:

- request capture
- response metadata capture
- best-effort response body retrieval
- conservative filtering

Pass criteria:

- relevant XHR/fetch/document requests persist correctly
- static assets mostly filtered
- response body success rate measurable
- no crash on binary or large bodies

### Phase 4 — Navigation Model and Identity Cleanup

Build:

- page visits
- frame/document linkage
- loader/document identity tracking where available
- redirect and SPA handling

Pass criteria:

- navigations are attributable to stable identifiers
- requests can be associated to page/document context more robustly

### Phase 5 — AX Snapshots and Interaction Logging

Build:

- AX snapshotter
- injected script for clicks/fills/keys
- interaction persistence

Pass criteria:

- interactions captured on standard DOM apps
- snapshots stored on key lifecycle changes
- no major page breakage from injection

### Phase 6 — Correlation Engine

Build:

- interaction-to-request candidate linking
- request-to-state-change candidate linking
- correlation table and confidence scoring

Pass criteria:

- common workflows can be reconstructed from DB data alone
- at least a useful first-pass correlation view exists

### Phase 7 — Cookies, WebSockets, and Health Hardening

Build:

- cookie snapshot subsystem
- websocket logging
- richer metrics and health output
- bounded queueing / backpressure indicators

Pass criteria:

- cookie changes are visible over time
- websocket frames are captured where available
- recorder health is observable

### Phase 8 — Optional Fallback Instrumentation

Build:

- optional fetch/XHR overrides behind config flag
- deduplication logic
- controlled experiments for coverage improvement

Pass criteria:

- coverage improves on chosen test sites
- no notable site breakage in enabled cases
- feature can be disabled cleanly

---

## 25. Testing Strategy

### 25.1 Core Principle

Every phase must end with a testable artifact and a measurable pass criterion.

### 25.2 Required Test Categories

1. **Connection Stability Tests**
2. **Network Coverage Tests**
3. **Response Body Success Tests**
4. **Navigation / SPA Tests**
5. **Interaction Capture Tests**
6. **Cross-tab Isolation Tests**
7. **Cookie Snapshot Tests**
8. **WebSocket Capture Tests**
9. **Long-run Stability Tests**
10. **Correlation Quality Tests**

### 25.3 Long-Run Requirement

At least one soak test should verify:

- no runaway memory growth
- no uncontrolled DB growth during short test windows
- no silent event backlog explosion
- reconnect behavior after browser restarts/crashes

---

## 26. Configuration

The config should reflect the revised architecture.

### 26.1 Browser Config

Prefer browser entries like:

```json
{
  "browsers": [
    {
      "name": "brave",
      "userDataDir": "~/Library/Application Support/BraveSoftware/Brave-Browser",
      "enabled": true
    },
    {
      "name": "chrome",
      "userDataDir": "~/Library/Application Support/Google/Chrome",
      "enabled": false
    }
  ]
}
```

Ports should not be the primary required user-facing config when `DevToolsActivePort` is the intended discovery mechanism.

### 26.2 Capture Config

Recommended categories:

- body size limits
- websocket payload limits
- interaction capture toggles
- AX snapshot debounce settings
- optional JS fallback toggles
- domain/url exclusions
- health port and log level

---

## 27. Recommended File Structure

```text
recall/
│
├── daemon/
│   ├── index.js
│   ├── browser-watcher.js
│   ├── target-session-manager.js
│   ├── tab-recorder.js
│   ├── ax-snapshotter.js
│   ├── network-inspector.js
│   ├── interaction-logger.js
│   ├── cookie-harvester.js
│   ├── correlation-engine.js
│   └── injected-script.js
│
├── storage/
│   ├── db.js
│   ├── schema.sql
│   └── writers/
│       ├── browser-sessions.js
│       ├── target-sessions.js
│       ├── page-visits.js
│       ├── ax-snapshots.js
│       ├── interactions.js
│       ├── network-requests.js
│       ├── network-responses.js
│       ├── cookies.js
│       ├── websockets.js
│       └── correlations.js
│
├── health/
│   └── server.js
│
├── config/
│   └── defaults.json
│
├── test/
│   ├── phase1-connection.test.js
│   ├── phase2-targets.test.js
│   ├── phase3-network.test.js
│   ├── phase4-navigation.test.js
│   ├── phase5-ax-interactions.test.js
│   ├── phase6-correlation.test.js
│   ├── phase7-cookies-websockets.test.js
│   └── soak.test.js
│
├── package.json
└── README.md
```

---

## 28. Glossary

| Term | Meaning |
|---|---|
| CDP | Chrome DevTools Protocol |
| DevToolsActivePort | Browser-written file containing active debugging port and websocket path |
| Target | A debuggable browser context such as a page or worker |
| OOPIF | Out-of-process iframe |
| AX Tree | Accessibility tree used as semantic UI representation |
| Loader / Document Identity | Identifier used to distinguish document lifecycle and navigation context |
| Correlation | Inferred linkage between interaction, request, response, and resulting state change |

---

## 29. Final Recommendation

Proceed with the project.

This is a strong PoC candidate, but the spec should be grounded in these realities:

- use `DevToolsActivePort` as the canonical connection model
- design around target/session complexity early
- stop promising universal iframe/subtarget coverage
- treat body capture as best-effort and measurable
- elevate correlation to a core requirement
- make observability mandatory from day one
- keep JS monkey-patching optional until CDP-first capture is stable

If the team builds to this revised spec, the result should be a much more believable, testable, and useful first version of Recall.
