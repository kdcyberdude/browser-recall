/**
 * Capture bisection — keep the daemon and WebSocket connection alive while
 * narrowing which CDP command or module layer affects page behavior
 * (e.g. new-tab navigation / "debugger attached" / JavaScript blocked).
 *
 * Env: RECALL_BISECT_CAPTURE  (overrides config at startup)
 * Config: capture.bisectCapture  (JSON config, env wins)
 *
 * ┌─────────────────┬─────────────────────────────────────────────────────────────┐
 * │ Mode            │ What runs                                                   │
 * ├─────────────────┼─────────────────────────────────────────────────────────────┤
 * │ full            │ SAFE default: setDiscoverTargets + event-driven             │
 * │                 │ attachToTarget (no setAutoAttach). All capture modules.     │
 * │                 │ New JS-opened tabs are attached AFTER they start running,   │
 * │                 │ so their JS is never paused by our connection.              │
 * ├─────────────────┼─────────────────────────────────────────────────────────────┤
 * │ websocket-only  │ Browser WebSocket connected, ZERO CDP commands sent.       │
 * │                 │ Alias: ws-only                                              │
 * ├─────────────────┼─────────────────────────────────────────────────────────────┤
 * │ no-auto-attach  │ Enumerate + attach to EXISTING targets only via            │
 * │                 │ getTargets → attachToTarget. No setAutoAttach,             │
 * │                 │ no setDiscoverTargets. New JS-opened tabs never touched.   │
 * │                 │ Alias: no-attach                                            │
 * ├─────────────────┼─────────────────────────────────────────────────────────────┤
 * │ connect-only    │ ⚠ BISECT ONLY — setAutoAttach + getTargets +              │
 * │                 │ attachToTarget, but NO Page/Network/Runtime.enable,        │
 * │                 │ NO capture modules. Known to pause JS-opened tabs.         │
 * │                 │ Aliases: off | bare | minimal                              │
 * ├─────────────────┼─────────────────────────────────────────────────────────────┤
 * │ domains-only    │ connect-only PLUS Page+Network+Runtime.enable              │
 * │                 │ (no script injection, no network DB writes, etc.)          │
 * │                 │ Aliases: domains | cdp-only                                │
 * └─────────────────┴─────────────────────────────────────────────────────────────┘
 *
 * Bisect ladder (most stripped → least stripped):
 *   websocket-only → no-auto-attach → connect-only → domains-only → full
 *
 * Root-cause finding (Apr 2026):
 *   Target.setAutoAttach causes Chrome to intercept JS-opened tabs at creation
 *   time, attaching our CDP session before the tab's JS runs. Even with
 *   waitForDebuggerOnStart: false, Chrome may pause the tab waiting for an
 *   acknowledgement. The fix (used in `full` mode) is to skip setAutoAttach
 *   entirely and instead react to Target.targetCreated events from
 *   setDiscoverTargets, then call attachToTarget — which attaches AFTER the
 *   target is already live.
 */

/**
 * @typedef {'full' | 'websocket-only' | 'no-auto-attach' | 'connect-only' | 'domains-only'} BisectCaptureMode
 */

/**
 * @param {string} raw
 * @returns {BisectCaptureMode|null}
 */
function normalizeMode(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const s = raw.trim().toLowerCase();
  if (s === 'full') return 'full';
  if (s === 'websocket-only' || s === 'ws-only') return 'websocket-only';
  if (s === 'no-auto-attach' || s === 'no-attach') return 'no-auto-attach';
  if (s === 'connect-only' || s === 'off' || s === 'bare' || s === 'minimal') return 'connect-only';
  if (s === 'domains-only' || s === 'domains' || s === 'cdp-only') return 'domains-only';
  return null;
}

/**
 * @param {object} config  merged app config (capture may be partial)
 * @returns {BisectCaptureMode}
 */
export function resolveBisectCaptureMode(config) {
  const env = normalizeMode(process.env.RECALL_BISECT_CAPTURE ?? '');
  if (env) return env;
  const cfg = normalizeMode(config?.capture?.bisectCapture ?? '');
  return cfg ?? 'full';
}

/** @param {BisectCaptureMode} mode @returns {boolean} */
export function isFullCapture(mode) {
  return mode === 'full';
}

/**
 * Whether TSM should send Target.setAutoAttach.
 *
 * FALSE for `full` — the safe production default uses event-driven attachment
 * (setDiscoverTargets + targetCreated) to avoid pausing JS-opened tabs.
 *
 * TRUE only for the explicit bisect modes that need to reproduce the old
 * setAutoAttach behaviour (connect-only / domains-only).
 *
 * @param {BisectCaptureMode} mode
 * @returns {boolean}
 */
export function shouldSendAutoAttach(mode) {
  return mode === 'connect-only' || mode === 'domains-only';
}

/**
 * Whether TSM should call Target.setDiscoverTargets and, on targetCreated,
 * automatically call attachToTarget for new page/iframe targets.
 *
 * This is the safe alternative to setAutoAttach: we discover targets via
 * events and attach after they are already live.
 *
 * @param {BisectCaptureMode} mode
 * @returns {boolean}
 */
export function shouldUseEventDrivenAttach(mode) {
  return mode === 'full';
}

/**
 * Whether TSM should enumerate existing targets at startup via getTargets.
 * @param {BisectCaptureMode} mode
 * @returns {boolean}
 */
export function shouldAttachToTargets(mode) {
  return mode === 'full' || mode === 'no-auto-attach' || mode === 'connect-only' || mode === 'domains-only';
}

/**
 * Whether TSM should send Page.enable / Network.enable / Runtime.enable on attach.
 * @param {BisectCaptureMode} mode
 * @returns {boolean}
 */
export function shouldEnableCdpDomains(mode) {
  return mode === 'full' || mode === 'domains-only';
}
