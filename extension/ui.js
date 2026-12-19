// Browser Recall overlay & popup UI: a floating, translucent command bar, persistent conversation/answer card,
// and status pill drawn in a closed shadow root (page CSS cannot reach it, it cannot restyle the page, and it takes
// no layout space). Content script in every http(s) tab; also loaded by panel.html as a full-window assistant.
// All orchestration lives in background.js; this file renders state and sends user intent over the `ui` port.
(() => {
'use strict';
const prev = globalThis.__recallUI;
if (prev && prev.alive()) return;
if (prev) prev.teardown();  // left over from before the extension was reloaded

const rt = chrome.runtime;
const PANEL = location.protocol === 'chrome-extension:';
const MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
const MOD = MAC ? '⌘' : 'Ctrl';
const life = new AbortController();
const on = (t, ev, fn, opt = {}) => t.addEventListener(ev, fn, {...opt, signal: life.signal});
const reduced = matchMedia('(prefers-reduced-motion: reduce)');

// ------------------------------------------------------------------------------------------- state
const S = {
  connected: null, paused: false, cdp: {connected: false, tabs: 0, paused: false},
  bar: false, pill: false, menu: false,
  submitting: false,
  run: null, m: null,                  // active conversation snapshot; m = reduced state of latest turn
  dock: 'br', note: '', lastFocus: null,
  view: 'main',                        // 'main' (recent or thread) | 'models' (model picker)
  hist: [], sel: null, provs: null,    // recent runs; selected model; provider catalog
  lastScrollSig: '',
  dismissedKey: null,                  // runId:turnsLen explicitly closed by user on this tab
};

let host = null, root = null, port = null, tickTimer = null;
const $ = {};

// ------------------------------------------------------------------------------------------- time & text helpers
const fmtDur = s => {
  if (s == null || isNaN(s)) return '';
  if (s < 1) return `${Math.max(1, Math.round(s * 1000))} ms`;
  if (s < 10) return `${(Math.round(s * 10) / 10).toFixed(1)} s`;
  if (s < 60) return `${Math.round(s)} s`;
  const m = Math.floor(s / 60), rem = Math.round(s % 60);
  return rem ? `${m}m ${rem}s` : `${m}m`;
};
const fmtTime12 = ms => {
  if (!ms) return '';
  return new Date(ms).toLocaleTimeString('en-US', {hour: 'numeric', minute: '2-digit', hour12: true});
};
const fmtDateTime12 = ms => {
  if (!ms) return '';
  const d = new Date(ms), now = new Date();
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  if (sameDay) return fmtTime12(ms);
  return d.toLocaleString('en-US', {month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true});
};
const short = (s, n = 48) => { s = String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
const plainError = t => {
  t = String(t || '');
  const k = Math.max(t.lastIndexOf('Error: '), t.lastIndexOf('Exception: '));
  if (k >= 0) t = t.slice(t.indexOf(': ', k) + 2);
  t = t.trim();
  const first = (t.match(/^.*?[.!?](\s|$)/) || [t])[0].trim().replace(/[.!?]$/, '');
  return short(first || 'Something went wrong', 120);
};

const TOOL_LABEL = {
  recall_query: 'Querying recordings',
  recall_request: 'Sending request',
  bash: 'Processing data',
  recall_lookup: 'Checking memory',
  recall_replay: 'Replaying from memory',
  browser_open: 'Opening page',
  browser_type: 'Typing on page',
  browser_click: 'Clicking element',
  browser_snapshot: 'Reading page',
  browser_select: 'Selecting option',
  done: 'Finishing',
};

function turnsOf(run) {
  if (!run) return [];
  if (Array.isArray(run.turns) && run.turns.length) return run.turns;
  return [{id: run.id + '_0', text: run.text || '', t0: run.t0, running: !!run.running, events: run.events || []}];
}

// ------------------------------------------------------------------------------------------- engine link
function bg(msg) {
  if (!alive()) return teardown();
  if (!port) {
    try { port = rt.connect({name: 'ui'}); } catch (_) { return teardown(); }
    port.onMessage.addListener(onBg);
    port.onDisconnect.addListener(() => {
      port = null;
      if (!alive()) return teardown();
      if (S.run && S.run.running) setTimeout(() => bg({type: 'hello'}), 800);
    });
    if (msg.type !== 'hello') port.postMessage({type: 'hello'});
  }
  port.postMessage(msg);
}
function alive() { try { return !!rt.id; } catch (_) { return false; } }

function ensureTicker() {
  const active = !!(S.run && S.run.running);
  if (active && !tickTimer) {
    tickTimer = setInterval(() => {
      if (!S.run || !S.run.running) { clearInterval(tickTimer); tickTimer = null; return; }
      updateLiveTimers();
    }, 1000);
  } else if (!active && tickTimer) {
    clearInterval(tickTimer);
    tickTimer = null;
  }
}

function activeTurnElapsedSec() {
  const turns = turnsOf(S.run);
  const last = turns[turns.length - 1];
  if (!last || !last.t0) return 0;
  return Math.max(0, (Date.now() - last.t0) / 1000);
}

function updateLiveTimers() {
  if (!host || !S.run || !S.run.running) return;
  const elapsed = fmtDur(activeTurnElapsedSec());
  if ($.meta && S.pill) {
    const hl = headline();
    if (hl && !S.m.ended) {
      $.meta.textContent = hl.meta ? `${hl.meta} · ${elapsed}` : elapsed;
      $.meta.hidden = false;
    }
  }
  const liveEl = root && root.querySelector('.live-elapsed');
  if (liveEl) liveEl.textContent = elapsed;
}

function onBg(m) {
  switch (m.type) {
    case 'state': {
      S.connected = m.connected; S.paused = m.paused;
      if (m.cdp) S.cdp = m.cdp;
      if (m.selected && (!S.sel || S.sel.provider !== m.selected.provider || S.sel.model !== m.selected.model)) {
        S.sel = {provider: m.selected.provider, model: m.selected.model, name: m.selected.model};
      }
      const prevId = S.run ? S.run.id : null;
      const prevTurns = S.run ? turnsOf(S.run).length : 0;
      const wasRunning = !!(S.run && S.run.running);
      const incTurns = m.run ? turnsOf(m.run).length : 0;
      const incKey = m.run ? `${m.run.id}:${incTurns}` : null;
      if (!PANEL && m.run && !m.run.running && S.dismissedKey && incKey === S.dismissedKey) {
        S.run = null; S.m = null;
      } else {
        if (m.run && (m.run.running || incKey !== S.dismissedKey)) S.dismissedKey = null;
        S.run = m.run;
      }
      const turns = turnsOf(S.run);
      const latestTurn = turns[turns.length - 1] || null;
      S.m = latestTurn ? reduce(latestTurn) : null;
      const startedNewRun = !!(S.run && S.run.running && (!wasRunning || S.run.id !== prevId || turns.length > prevTurns));
      if (startedNewRun) {
        const wasFollowupInOpenCard = S.bar && turns.length > 1;
        if (S.submitting) { S.submitting = false; if ($.q) $.q.value = ''; }
        if (PANEL) {
          S.bar = true; S.pill = false; S.view = 'main';
        } else if (wasFollowupInOpenCard) {
          // Follow-up sent from the open answer card: keep the card open so the answer streams inline.
          S.view = 'main';
          hidePill();
        } else {
          // First turn on a web page: collapse to the corner pill so the page stays unobstructed while working.
          closeBar(false);
          showPill();
        }
      }
      if (S.m && S.m.confirm) { showPill(); focusConfirm(); }
      ensureTicker();
      break;
    }
    case 'status':
      S.connected = m.connected; S.paused = m.paused;
      if (m.cdp) S.cdp = m.cdp;
      if (m.selected && (!S.sel || S.sel.provider !== m.selected.provider || S.sel.model !== m.selected.model)) {
        S.sel = {provider: m.selected.provider, model: m.selected.model, name: m.selected.model};
      }
      break;
    case 'event': {
      const ev = m.ev;
      if (ev.kind === 'rejected') { S.submitting = false; return showNote(ev.text, true); }
      if (!S.run) return;
      const turns = turnsOf(S.run);
      const active = turns[turns.length - 1];
      if (!active) return;
      active.events.push(ev);
      S.run.events = active.events;
      if (!S.m) S.m = reduce(active); else apply(S.m, ev);
      if (ev.kind === 'end') {
        active.running = false;
        S.run.running = false;
        ensureTicker();
        loadHistory();
        // Keep the completed answer visible in the full conversation card (never auto-fade!).
        if (PANEL) {
          S.bar = true; S.pill = false; S.view = 'main';
        } else if (S.pill || S.bar) {
          const hadFocus = !!(root && root.activeElement);
          hidePill();
          showConversationCard(hadFocus);
        }
      }
      if (ev.kind === 'confirm') { showPill(); focusConfirm(); }
      break;
    }
    case 'models': {
      if (m.error) { S.provs = null; S.view = 'main'; showNote(m.error, true); break; }
      S.provs = m.providers;
      if (m.selected) {
        const p = m.providers.find(x => x.id === m.selected.provider), mm = p && p.models.find(x => x.id === m.selected.model);
        S.sel = {provider: m.selected.provider, model: m.selected.model, name: mm ? mm.name : m.selected.model};
        try { chrome.storage.local.set({model_sel: S.sel}); } catch (_) {}
      }
      break;
    }
  }
  render();
}

const onMsg = m => {
  if (!m) return;
  if (m.type === 'toggle') toggle();
  else if (m.type === 'show') { showPill(); render(); focusConfirm(); }
};
try { rt.onMessage.addListener(onMsg); } catch (_) {}

// ------------------------------------------------------------------------------------------- model (from events)
function reduce(turn) {
  const m = {
    tool: null, steps: [], recalled: false, confirm: null, answer: null, error: null, blocked: false,
    ended: !(turn && turn.running), wall: null, toolCalls: 0,
  };
  if (turn) for (const ev of turn.events || []) apply(m, ev);
  return m;
}
function apply(m, ev) {
  switch (ev.kind) {
    case 'tool_call':
      m.tool = ev.name;
      if (ev.name !== 'done') {
        m.toolCalls += 1;
        m.steps.push({id: ev.id, name: ev.name, args: ev.args || {}, done: false, err: false});
      }
      break;
    case 'tool_result': {
      const st = m.steps.find(x => x.id === ev.id);
      if (st) { st.done = true; st.err = !!ev.error; st.ms = ev.ms; }
      break;
    }
    case 'recalled': m.recalled = true; break;
    case 'blocked': m.blocked = true; break;
    case 'confirm': m.confirm = {id: ev.id, text: ev.text, reason: ev.reason}; break;
    case 'confirm_done': if (m.confirm && m.confirm.id === ev.id) m.confirm = null; break;
    case 'answer': m.answer = ev.text || 'Done'; break;
    case 'summary':
      if (ev.stats) {
        m.wall = ev.stats.wall_s;
        if (ev.stats.tool_calls != null) m.toolCalls = ev.stats.tool_calls;
      }
      break;
    case 'error': m.error = plainError(ev.text); break;
    case 'end': m.ended = true; m.confirm = null; break;
  }
}

// Compact headline for the corner pill (only shown when running or explicitly minimized).
function headline() {
  const m = S.m, r = S.run;
  if (!m || !r) return null;
  const turns = turnsOf(r);
  const latest = turns[turns.length - 1] || r;
  if (m.confirm) return {state: 'confirm'};
  if (!m.ended) {
    const step = TOOL_LABEL[m.tool];
    const stepCount = m.toolCalls > 0 ? `Step ${m.toolCalls} · ` : '';
    return m.tool === 'recall_replay'
      ? {state: 'recalling', text: 'Replaying from memory…'}
      : {state: 'working', text: short(latest.text || r.text, 48), meta: step ? `${stepCount}${step}` : 'Working'};
  }
  if (m.blocked) return {state: 'blocked', text: short(m.answer || 'Not done: you declined', 64)};
  if (m.error && (!m.answer || /^Stopped/.test(m.answer))) return {state: 'error', text: m.error === 'Stopped' ? 'Stopped' : `Failed: ${m.error}`};
  const text = short((m.answer || 'Done').replace(/\.$/, ''), 64);
  if (m.recalled) return {state: 'recalled', text, meta: m.wall != null ? fmtDur(m.wall) : ''};
  return {state: 'done', text, meta: m.wall != null ? fmtDur(m.wall) : ''};
}

// ------------------------------------------------------------------------------------------- safe markdown renderer
function renderInline(parent, text) {
  // Tokenize inline code, bold, italic, markdown links, and bare http(s) URLs without innerHTML.
  const re = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*\n]+\*|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|https?:\/\/[^\s<>()]+[^\s<>().,;:!?"'])/g;
  let last = 0, match;
  while ((match = re.exec(text)) !== null) {
    if (match.index > last) parent.append(document.createTextNode(text.slice(last, match.index)));
    const tok = match[0];
    if (tok.startsWith('`') && tok.endsWith('`')) {
      parent.append(h('code', 'md-code', tok.slice(1, -1)));
    } else if (tok.startsWith('**') && tok.endsWith('**')) {
      parent.append(h('strong', null, tok.slice(2, -2)));
    } else if (tok.startsWith('*') && tok.endsWith('*')) {
      parent.append(h('em', null, tok.slice(1, -1)));
    } else if (match[2] && match[3]) {
      parent.append(h('a', 'md-link', match[2], {href: match[3], target: '_blank', rel: 'noopener noreferrer'}));
    } else if (/^https?:\/\//.test(tok)) {
      parent.append(h('a', 'md-link', tok, {href: tok, target: '_blank', rel: 'noopener noreferrer'}));
    } else {
      parent.append(document.createTextNode(tok));
    }
    last = re.lastIndex;
  }
  if (last < text.length) parent.append(document.createTextNode(text.slice(last)));
}

function renderMarkdown(text) {
  const frag = document.createDocumentFragment();
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (/^```/.test(line.trim())) {
      const codeLines = [];
      i++;
      while (i < lines.length && !/^```/.test(lines[i].trim())) { codeLines.push(lines[i]); i++; }
      if (i < lines.length) i++;
      const pre = h('pre', 'md-pre');
      pre.append(h('code', null, codeLines.join('\n')));
      frag.append(pre);
      continue;
    }
    const trimmed = line.trim();
    if (!trimmed) { i++; continue; }
    const heading = /^(#{1,3})\s+(.+)$/.exec(trimmed);
    if (heading) {
      const hd = h('div', 'md-h md-h' + heading[1].length);
      renderInline(hd, heading[2]);
      frag.append(hd);
      i++;
      continue;
    }
    const ordered = /^(\d+\.)\s+(.+)$/.exec(trimmed);
    if (ordered) {
      const row = h('div', 'md-li');
      row.append(h('span', 'md-num', ordered[1]));
      const body = h('span', 'md-litxt');
      renderInline(body, ordered[2]);
      row.append(body);
      frag.append(row);
      i++;
      continue;
    }
    const bullet = /^[-*•]\s+(.+)$/.exec(trimmed);
    if (bullet) {
      const row = h('div', 'md-li');
      row.append(h('span', 'md-bul', '•'));
      const body = h('span', 'md-litxt');
      renderInline(body, bullet[1]);
      row.append(body);
      frag.append(row);
      i++;
      continue;
    }
    const p = h('p', 'md-p');
    renderInline(p, trimmed);
    frag.append(p);
    i++;
  }
  return frag;
}

// ------------------------------------------------------------------------------------------- DOM & Icons
const svg = (d, w = 18, extra = '') => `<svg viewBox="0 0 24 24" width="${w}" height="${w}" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" ${extra}>${d}</svg>`;
const solid = (d, w = 18) => `<svg viewBox="0 0 24 24" width="${w}" height="${w}" aria-hidden="true">${d}</svg>`;
const ICON = {
  more: solid('<circle cx="5.5" cy="12" r="1.6" fill="currentColor"/><circle cx="12" cy="12" r="1.6" fill="currentColor"/><circle cx="18.5" cy="12" r="1.6" fill="currentColor"/>', 16),
  go: svg('<path d="M12 19V5M5.5 11.5 12 5l6.5 6.5"/>', 16, 'stroke-width="2.4"'),
  stop: solid('<rect x="6" y="6" width="12" height="12" rx="3" fill="currentColor"/>', 12),
  close: svg('<path d="M6 6l12 12M18 6 6 18"/>', 13, 'stroke-width="2.2"'),
  min: svg('<path d="M6 12h12"/>', 13, 'stroke-width="2.2"'),
  plus: svg('<path d="M12 5v14M5 12h14"/>', 14, 'stroke-width="2.2"'),
  copy: svg('<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>', 13, 'stroke-width="2"'),
  chev: svg('<path d="m7 10 5 5 5-5"/>', 11, 'stroke-width="2.4"'),
  ext: svg('<path d="M8 16 16 8M9 8h7v7"/>', 14, 'stroke-width="2"'),
  check: solid('<circle cx="12" cy="12" r="10" fill="currentColor"/><path fill="none" stroke="#fff" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" d="m7.5 12.3 3 3 6-6.3"/>'),
  tick: svg('<path d="m5 12.5 4.5 4.5L19 7.5"/>', 14, 'stroke-width="2.6"'),
  bolt: solid('<circle cx="12" cy="12" r="10" fill="currentColor"/><path fill="#fff" d="M13.2 5.5 7.8 13h3.6l-.8 5.5 5.6-7.6h-3.7z"/>'),
  warn: solid('<circle cx="12" cy="12" r="10" fill="currentColor"/><path fill="#fff" d="M11 6.5h2l-.3 7.5h-1.4zM12 15.6a1.3 1.3 0 1 1 0 2.6 1.3 1.3 0 0 1 0-2.6z"/>'),
  stopped: solid('<circle cx="12" cy="12" r="10" fill="currentColor"/><path fill="none" stroke="#fff" stroke-width="2.4" stroke-linecap="round" d="M8 12h8"/>'),
  dot: solid('<circle cx="12" cy="12" r="4" fill="currentColor"/>', 16),
};

const CSS = `
:host{all:initial}
*{box-sizing:border-box;margin:0;padding:0}
[hidden]{display:none!important}
.ui{--bg:rgba(248,248,250,.92);--bg-solid:#f5f5f7;--card:#ffffff;--fg:#1d1d1f;--mute:rgba(60,60,67,.68);--faint:rgba(60,60,67,.44);
  --fill:rgba(120,120,128,.12);--fill-hi:rgba(120,120,128,.2);--hair:rgba(0,0,0,.09);
  --accent:#0a7aff;--accent-fg:#fff;--green:#248a3d;--amber:#c97800;--red:#d70015;
  --user-bg:rgba(10,122,255,.11);--code-bg:rgba(0,0,0,.055);
  --shadow:0 0 0 .5px rgba(0,0,0,.12),0 24px 64px -12px rgba(0,0,0,.28),0 4px 16px -4px rgba(0,0,0,.12);
  --ease:cubic-bezier(.2,.8,.2,1);
  --sans:-apple-system,BlinkMacSystemFont,"SF Pro Text","SF Pro Display","Inter","Segoe UI Variable",system-ui,sans-serif;
  --mono:ui-monospace,"SF Mono",SFMono-Regular,Menlo,monospace;
  font:13.5px/1.45 var(--sans);color:var(--fg);-webkit-font-smoothing:antialiased;letter-spacing:-.006em}
@media (prefers-color-scheme:dark){.ui{--bg:rgba(28,28,30,.92);--bg-solid:#161618;--card:rgba(42,42,46,.9);--fg:#f5f5f7;--mute:rgba(235,235,245,.66);--faint:rgba(235,235,245,.4);
  --fill:rgba(255,255,255,.09);--fill-hi:rgba(255,255,255,.16);--hair:rgba(255,255,255,.1);
  --accent:#0a84ff;--green:#32d74b;--amber:#ffb340;--red:#ff453a;
  --user-bg:rgba(10,132,255,.18);--code-bg:rgba(255,255,255,.08);
  --shadow:0 0 0 .5px rgba(255,255,255,.14),0 28px 72px -12px rgba(0,0,0,.64),0 4px 16px -4px rgba(0,0,0,.4),inset 0 .5px 0 rgba(255,255,255,.12)}}
.glass{background:var(--bg);backdrop-filter:blur(48px) saturate(180%);-webkit-backdrop-filter:blur(48px) saturate(180%);box-shadow:var(--shadow);pointer-events:auto}
button{font:inherit;color:inherit;background:none;border:0;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;border-radius:8px}
button:focus-visible{outline:2px solid var(--accent);outline-offset:1px}
kbd{font:500 11px/1 var(--sans);color:var(--mute);background:var(--fill);border-radius:5px;padding:3px 5px}

/* motion */
.fx{transition:opacity .2s var(--ease),transform .24s var(--ease)}
.fx.out{opacity:0;transform:translateY(6px) scale(.985)}
.bar.fx.out{transform:translate(-50%,-6px) scale(.985)}

/* command bar + persistent conversation card */
.bar{position:fixed;top:12vh;left:50%;transform:translateX(-50%);width:min(680px,calc(100vw - 32px));max-height:min(78vh,680px);
  border-radius:20px;display:flex;flex-direction:column;overflow:hidden}
.bar.idle{top:18vh;width:min(640px,calc(100vw - 32px))}

/* conversation header */
.head{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:11px 12px 10px 16px;border-bottom:.5px solid var(--hair);flex:none}
.head-l{display:flex;align-items:center;gap:8px;min-width:0}
.head-ico{width:18px;height:18px;display:grid;place-items:center;flex:none}
.head-ico svg{width:18px;height:18px}
.head-ico.s-done,.head-ico.s-recalled,.head-ico.s-recalling{color:var(--green)}
.head-ico.s-error{color:var(--red)}
.head-ico.s-blocked{color:var(--faint)}
.head-title{font-weight:600;font-size:13.5px;letter-spacing:-.012em;white-space:nowrap}
.head-meta{font-size:12px;color:var(--mute);font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.head-r{display:flex;align-items:center;gap:4px;flex:none}
.hbtn{height:28px;padding:0 9px;gap:5px;border-radius:8px;font-size:12px;font-weight:550;color:var(--mute);transition:background .12s,color .12s}
.hbtn:hover{background:var(--fill);color:var(--fg)}
.hbtn.icon-only{width:28px;padding:0}
.hbtn.primary{background:var(--fill);color:var(--fg)}
.hbtn.primary:hover{background:var(--fill-hi)}

/* conversation thread */
.thread{flex:1;min-height:0;overflow-y:auto;padding:14px 16px;display:flex;flex-direction:column;gap:16px;user-select:text}
.turn{display:flex;flex-direction:column;gap:10px}
.turn + .turn{padding-top:14px;border-top:.5px solid var(--hair)}
.q-row{display:flex;align-items:flex-start;justify-content:space-between;gap:10px}
.q-bubble{background:var(--user-bg);color:var(--fg);padding:8px 13px;border-radius:14px 14px 14px 4px;font-size:14px;font-weight:500;line-height:1.4;
  overflow-wrap:anywhere;max-width:88%}
.q-time{font-size:11px;color:var(--faint);font-variant-numeric:tabular-nums;white-space:nowrap;padding-top:4px;flex:none}

.a-wrap{display:flex;flex-direction:column;gap:8px}
.a-body{font-size:14px;line-height:1.58;color:var(--fg);overflow-wrap:anywhere;user-select:text;padding:2px 2px}
.a-body.err{color:var(--red);background:color-mix(in srgb,var(--red) 8%,transparent);border:.5px solid color-mix(in srgb,var(--red) 24%,transparent);
  border-radius:12px;padding:10px 13px}
.a-body .md-p:not(:last-child){margin-bottom:8px}
.a-body .md-h{font-weight:650;letter-spacing:-.015em;margin:10px 0 4px}
.a-body .md-h1{font-size:16px}.a-body .md-h2{font-size:15px}.a-body .md-h3{font-size:14px}
.a-body .md-h:first-child{margin-top:0}
.a-body .md-li{display:flex;align-items:baseline;gap:8px;margin:4px 0}
.a-body .md-bul{color:var(--faint);flex:none}
.a-body .md-num{color:var(--faint);font:500 12px var(--mono);min-width:20px;flex:none}
.a-body .md-litxt{flex:1;min-width:0}
.a-body .md-code{font:.88em var(--mono);background:var(--code-bg);padding:1.5px 5px;border-radius:5px}
.a-body .md-pre{font:12px/1.5 var(--mono);background:var(--code-bg);border:.5px solid var(--hair);border-radius:10px;
  padding:10px 12px;overflow-x:auto;margin:8px 0;white-space:pre-wrap;word-break:break-word}
.a-body .md-link{color:var(--accent);text-decoration:none}
.a-body .md-link:hover{text-decoration:underline}

.a-foot{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;padding-top:2px}
.a-meta{font-size:11.5px;color:var(--faint);font-variant-numeric:tabular-nums;display:flex;align-items:center;gap:6px}
.a-meta .mem{color:var(--green);font-weight:600}
.a-acts{display:flex;align-items:center;gap:4px}
.abtn{height:25px;padding:0 8px;gap:5px;border-radius:7px;font-size:11.5px;font-weight:500;color:var(--mute);transition:background .12s,color .12s}
.abtn:hover{background:var(--fill);color:var(--fg)}
.abtn.ok{color:var(--green)}

/* working state inside thread */
.work-box{display:flex;flex-direction:column;gap:8px;padding:11px 13px;border-radius:12px;background:var(--fill);border:.5px solid var(--hair)}
.work-top{display:flex;align-items:center;justify-content:space-between;gap:10px}
.work-left{display:flex;align-items:center;gap:9px;min-width:0}
.work-label{font-weight:550;font-size:13.5px;color:var(--fg)}
.work-sub{font-size:12px;color:var(--mute);font-variant-numeric:tabular-nums}
.stop-btn{height:26px;padding:0 10px;gap:6px;border-radius:999px;background:color-mix(in srgb,var(--red) 14%,transparent);
  color:var(--red);font-size:12px;font-weight:600;flex:none}
.stop-btn:hover{background:color-mix(in srgb,var(--red) 22%,transparent)}
.work-steps{display:flex;flex-direction:column;gap:3px;padding-left:24px}
.work-step{font-size:12px;color:var(--mute);display:flex;align-items:center;gap:6px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.work-step.cur{color:var(--fg);font-weight:500}
.work-step .dot{width:5px;height:5px;border-radius:50%;background:var(--faint);flex:none}
.work-step.cur .dot{background:var(--accent)}
.work-step.done .dot{background:var(--green)}

/* composer row */
.composer{padding:8px 8px 0;flex:none}
.bar.conv .composer{border-top:.5px solid var(--hair);padding:10px 10px 0}
.row{display:flex;align-items:center;gap:8px;min-height:48px;padding:0 6px 0 12px;border-radius:14px}
.bar.conv .row{background:var(--fill);min-height:42px;padding:0 5px 0 13px}
.q{flex:1;min-width:0;height:44px;border:0;outline:0;background:none;color:var(--fg);font:400 18px/1.2 var(--sans);letter-spacing:-.018em;caret-color:var(--accent)}
.bar.conv .q{height:40px;font-size:14.5px;letter-spacing:-.01em}
.q::placeholder{color:var(--faint)}
.ib{width:30px;height:30px;border-radius:50%;color:var(--mute);position:relative;transition:background .15s,color .15s}
.ib:hover{background:var(--fill);color:var(--fg)}
.hint{width:32px;height:32px;border-radius:50%;background:var(--accent);color:var(--accent-fg);transition:transform .12s var(--ease),opacity .15s,background .15s;flex:none}
.bar.conv .hint{width:30px;height:30px}
.hint:disabled{background:var(--fill-hi);color:var(--faint);cursor:default}
.hint:not(:disabled):active{transform:scale(.92)}
.hint.stop-mode{background:var(--red);color:#fff}

/* recent / model sheet */
.sheet{border-top:.5px solid var(--hair);margin:6px 10px 0;padding:6px 0 4px;max-height:min(44vh,340px);overflow:auto;scrollbar-width:thin;flex:0 1 auto}
.cap{display:flex;align-items:center;justify-content:space-between;padding:4px 8px 6px;font-size:11px;font-weight:600;letter-spacing:.03em;color:var(--faint);text-transform:uppercase}
.cap button{font-size:11.5px;font-weight:500;color:var(--accent);padding:2px 6px;text-transform:none;letter-spacing:0}.cap button:hover{background:var(--fill)}
.item{display:flex;align-items:center;gap:10px;width:100%;min-height:42px;padding:6px 8px;border-radius:10px;text-align:left;justify-content:flex-start;position:relative;cursor:pointer}
.item:hover,.item:focus-visible{background:var(--fill);outline:0}
.item .g{flex:none;width:16px;height:16px;display:grid;place-items:center;color:var(--faint)}
.item .g svg{width:16px;height:16px}
.item.ok .g{color:var(--green)}.item.bad .g{color:var(--red)}.item.mid .g{color:var(--amber)}
.item .tc{flex:1;min-width:0;display:flex;flex-direction:column;gap:1px}
.item .t{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13.5px;font-weight:500}
.item .ans-prev{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;color:var(--mute)}
.item .s{flex:none;font-size:11.5px;color:var(--faint);font-variant-numeric:tabular-nums;white-space:nowrap}
.item .d{display:none;flex:none;width:26px;height:26px;border-radius:50%;color:var(--mute)}
.item:hover .d,.item:focus-within .d{display:inline-flex}.item:hover .s,.item:focus-within .s{display:none}
.item .d:hover{background:var(--fill-hi);color:var(--fg)}
.empty{padding:14px 10px 10px;color:var(--faint);font-size:13px}
.prov{padding:8px 8px 2px;display:flex;align-items:center;justify-content:space-between;font-size:12px;font-weight:600;color:var(--mute)}
.prov small{font-weight:500;color:var(--faint);font-size:11.5px}
.prov .link{font-size:12px;font-weight:550;color:var(--accent);padding:2px 6px}
.item .ck{flex:none;width:16px;color:var(--accent);visibility:hidden}.item.sel .ck{visibility:visible}

/* footer */
.foot{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:7px 8px 8px 10px;min-height:36px;flex:none}
.foot-l{display:flex;align-items:center;gap:4px;min-width:0;flex:1}
.chip{height:26px;padding:0 9px 0 8px;gap:6px;border-radius:999px;font-size:12px;font-weight:500;color:var(--mute);max-width:62%;transition:background .15s,color .15s}
.chip:hover,.chip[aria-expanded=true]{background:var(--fill);color:var(--fg)}
.chip i{flex:none;width:6px;height:6px;border-radius:50%;background:var(--green)}.chip.off i{background:var(--red)}
.chip span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.chip svg{flex:none;opacity:.6}
.rec-btn{height:25px;padding:0 9px 0 8px;gap:6px;border-radius:999px;font-size:11.5px;font-weight:600;white-space:nowrap;flex:none;
  border:.5px solid transparent;transition:background .15s,color .15s,border-color .15s}
.rec-btn i{width:6px;height:6px;border-radius:50%;flex:none}
.rec-btn.rec{color:var(--red);background:color-mix(in srgb,var(--red) 12%,transparent);border-color:color-mix(in srgb,var(--red) 28%,transparent)}
.rec-btn.rec i{background:var(--red);box-shadow:0 0 0 2px color-mix(in srgb,var(--red) 28%,transparent)}
.rec-btn.rec:hover{background:color-mix(in srgb,var(--red) 20%,transparent)}
.rec-btn.paused{color:var(--mute);background:var(--fill);border-color:var(--hair)}
.rec-btn.paused i{background:var(--faint)}
.rec-btn.paused:hover{background:var(--fill-hi);color:var(--fg)}
.rec-btn.nocdp{color:var(--amber);background:color-mix(in srgb,var(--amber) 12%,transparent);border-color:color-mix(in srgb,var(--amber) 28%,transparent)}
.rec-btn.nocdp i{background:var(--amber)}
.rec-btn.nocdp:hover{background:color-mix(in srgb,var(--amber) 20%,transparent)}
.right{display:flex;align-items:center;gap:2px;color:var(--faint);font-size:12px}
.right .off{margin-right:6px;color:var(--red);font-weight:550}
.qlink{height:26px;padding:0 8px;border-radius:7px;font-size:12px;font-weight:500;color:var(--mute);transition:background .12s,color .12s}
.qlink:hover{background:var(--fill);color:var(--fg)}
.more{width:26px;height:26px;color:var(--faint)}.more:hover,.more[aria-expanded=true]{background:var(--fill);color:var(--fg)}
.note{padding:6px 14px 2px;font-size:12.5px;color:var(--mute);flex:none}.note.err{color:var(--red)}
.menu{position:absolute;right:10px;bottom:44px;min-width:214px;border-radius:12px;padding:4px;display:flex;flex-direction:column;z-index:5}
.menu button{justify-content:space-between;gap:12px;padding:7px 10px;border-radius:7px;font-size:13px;text-align:left;width:100%}
.menu button:hover,.menu button:focus-visible{background:var(--accent);color:#fff;outline:0}
.menu .dot{width:7px;height:7px;border-radius:50%;background:var(--green)}.menu .dot.paused{background:var(--faint)}
.menu hr{border:0;border-top:.5px solid var(--hair);margin:4px 6px}

/* status pill (shown while running on a web page or when explicitly minimized) */
.pill{position:fixed;max-width:min(540px,calc(100vw - 40px));border-radius:999px;display:flex;flex-direction:column;overflow:hidden;
  transition:opacity .22s var(--ease),transform .26s var(--ease),border-radius .2s var(--ease)}
.pill.br{right:20px;bottom:20px}.pill.bl{left:20px;bottom:20px}.pill.tr{right:20px;top:20px}.pill.tl{left:20px;top:20px}
.pill.dragging{transition:none;cursor:grabbing;user-select:none}
.main{display:flex;align-items:center;gap:10px;height:44px;padding:0 10px 0 14px;cursor:pointer;outline:0;border-radius:inherit;position:relative}
.main:focus-visible{box-shadow:inset 0 0 0 2px var(--accent)}
.ico{flex:none;width:18px;height:18px;display:grid;place-items:center}.ico svg{width:18px;height:18px}
.spin{width:15px;height:15px;border-radius:50%;border:2px solid var(--fill-hi);border-top-color:var(--accent);animation:spin .8s linear infinite;display:inline-block}
@keyframes spin{to{transform:rotate(360deg)}}
.t1{flex:0 1 auto;min-width:0;font-weight:500;font-size:13.5px;letter-spacing:-.012em;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.meta{flex:none;font-size:12px;color:var(--mute);font-variant-numeric:tabular-nums;white-space:nowrap}
.btns{flex:none;display:flex;align-items:center;gap:2px}
.btns button{width:26px;height:26px;border-radius:50%;color:var(--mute)}.btns button:hover{background:var(--fill);color:var(--fg)}
.s-done .ico,.s-recalled .ico,.s-recalling .ico{color:var(--green)}.s-error .ico{color:var(--red)}.s-blocked .ico{color:var(--faint)}
.s-recalling .ico,.s-recalled .ico{animation:pop .4s var(--ease)}
@keyframes pop{0%{transform:scale(.4)}60%{transform:scale(1.16)}100%{transform:scale(1)}}

/* confirm */
.pill.s-confirm{width:min(360px,calc(100vw - 32px));border-radius:18px}
.confirm{padding:14px 14px 12px;display:grid;grid-template-columns:18px 1fr;column-gap:10px;outline:0}
.confirm .ico{color:var(--amber);margin-top:1px}
.confirm h2{font:600 14px/1.3 var(--sans);letter-spacing:-.01em;overflow-wrap:anywhere}
.confirm p{color:var(--mute);font-size:12.5px;margin-top:3px}
.acts{grid-column:2;display:flex;gap:8px;margin-top:12px}
.acts button{height:30px;padding:0 12px;border-radius:8px;gap:8px;font-weight:500;font-size:13px}
.deny{background:var(--fill)}.deny:hover{background:var(--fill-hi)}
.allow{background:var(--accent);color:#fff}.allow:hover{filter:brightness(1.08)}
.allow kbd,.deny kbd{background:rgba(255,255,255,.2);color:inherit}.deny kbd{background:var(--fill)}

/* dedicated popup-window mode (panel.html) — fills the entire window cleanly */
.ui.panel{width:100vw;height:100vh;display:flex;flex-direction:column;background:var(--bg-solid)}
.ui.panel .bar{position:relative;inset:auto;transform:none;width:100%;height:100%;max-height:none;border-radius:0;
  box-shadow:none;background:var(--bg-solid);backdrop-filter:none;-webkit-backdrop-filter:none}
.ui.panel .bar.fx.out{transform:none}
.ui.panel .bar.idle .sheet{flex:1;max-height:none}
.ui.panel .pill{position:fixed;right:16px;bottom:56px;max-width:calc(100vw - 32px);z-index:6}
@media (max-width:520px){.meta{display:none}.bar{top:8vh}}
@media (prefers-reduced-motion:reduce){*,*::before,*::after{transition:none!important;animation:none!important}}
`;

function mount() {
  if (host && host.isConnected) return;
  if (host) { reattach(); return; }
  host = document.createElement('recall-agent');
  for (const [k, v] of Object.entries({position: 'fixed', inset: '0', width: '100vw', height: '100vh', margin: '0', padding: '0',
    border: '0', background: 'transparent', overflow: 'visible', 'pointer-events': 'none', 'z-index': '2147483647',
    display: 'block', 'max-width': 'none', 'max-height': 'none', color: 'inherit', opacity: '1', visibility: 'visible'})) {
    host.style.setProperty(k, v, 'important');
  }
  if (PANEL) host.style.setProperty('position', 'static', 'important');
  host.setAttribute('popover', 'manual');
  root = host.attachShadow({mode: 'closed'});
  try { const sheet = new CSSStyleSheet(); sheet.replaceSync(CSS); root.adoptedStyleSheets = [sheet]; }
  catch (_) { const st = document.createElement('style'); st.textContent = CSS; root.append(st); }

  const ui = h('div', 'ui' + (PANEL ? ' panel' : ''));

  // Main surface: idle command bar OR persistent multi-turn conversation card
  $.bar = h('div', 'bar glass fx out idle', null, {role: 'dialog', 'aria-label': 'Browser Recall', hidden: ''});

  // Conversation header (shown when a conversation/run is open)
  $.head = h('div', 'head', null, {hidden: ''});
  const headL = h('div', 'head-l');
  $.headIco = h('span', 'head-ico', null, {'aria-hidden': 'true'});
  $.headTitle = h('span', 'head-title', 'Browser Recall');
  $.headMeta = h('span', 'head-meta');
  headL.append($.headIco, $.headTitle, $.headMeta);
  const headR = h('div', 'head-r');
  $.btnNew = h('button', 'hbtn primary', null, {type: 'button', title: 'Start a new question'});
  $.btnNew.innerHTML = ICON.plus;
  $.btnNew.append(h('span', null, 'New'));
  $.btnTrace = h('button', 'hbtn', null, {type: 'button', title: 'Open full step trace'});
  $.btnTrace.append(h('span', null, 'Trace'));
  $.btnTrace.insertAdjacentHTML('beforeend', ICON.ext);
  $.btnMin = h('button', 'hbtn icon-only', null, {type: 'button', 'aria-label': 'Minimize to corner pill', title: 'Minimize'});
  $.btnMin.innerHTML = ICON.min;
  $.btnClose = h('button', 'hbtn icon-only', null, {type: 'button', 'aria-label': 'Close', title: 'Close (Esc)'});
  $.btnClose.innerHTML = ICON.close;
  headR.append($.btnNew, $.btnTrace);
  if (!PANEL) headR.append($.btnMin, $.btnClose);
  $.head.append(headL, headR);

  // Scrollable conversation thread (shown when a conversation is active)
  $.thread = h('div', 'thread', null, {hidden: ''});

  // Composer row (top in idle mode, bottom sticky in conversation mode)
  $.composer = h('div', 'composer');
  const row = h('div', 'row');
  $.q = h('input', 'q', null, {type: 'text', placeholder: 'Ask Browser Recall…', 'aria-label': 'Ask Browser Recall', autocomplete: 'off', spellcheck: 'false'});
  $.hint = h('button', 'hint', null, {type: 'button', 'aria-label': 'Send', title: 'Send  ↵'});
  $.hint.innerHTML = ICON.go;
  row.append($.q, $.hint);
  $.composer.append(row);

  // Sheet (Recent conversations in idle mode, or Model picker in either mode)
  $.sheet = h('div', 'sheet', null, {hidden: ''});
  $.note = h('div', 'note', null, {role: 'status', hidden: ''});

  // Footer
  $.chip = h('button', 'chip', null, {type: 'button', 'aria-haspopup': 'listbox', 'aria-expanded': 'false', title: 'Choose model'});
  $.chipDot = h('i'); $.chipTxt = h('span', null, 'Model');
  $.chip.append($.chipDot, $.chipTxt); $.chip.insertAdjacentHTML('beforeend', ICON.chev);
  $.recBtn = h('button', 'rec-btn paused', null, {type: 'button', hidden: ''});
  $.recDot = h('i'); $.recTxt = h('span', null, 'Recording');
  $.recBtn.append($.recDot, $.recTxt);
  const footL = h('div', 'foot-l'); footL.append($.chip, $.recBtn);
  $.off = h('span', 'off', 'Offline', {title: 'Start the server: cd demo/bridge && uv run python server.py'});
  $.btnHist = h('button', 'qlink', 'History', {type: 'button', title: 'Open chronological browsing history'});
  $.btnTasks = h('button', 'qlink', 'Tasks', {type: 'button', title: 'Open all tasks & traces'});
  $.more = h('button', 'ib more', null, {type: 'button', 'aria-label': 'More', 'aria-haspopup': 'menu', 'aria-expanded': 'false'});
  $.more.innerHTML = ICON.more;
  const right = h('div', 'right'); right.append($.off, $.btnHist, $.btnTasks, $.more);
  $.foot = h('div', 'foot'); $.foot.append(footL, right);

  $.menu = h('div', 'menu glass', null, {role: 'menu', hidden: ''});
  $.mPause = h('button', null, null, {type: 'button', role: 'menuitem'});
  $.mHistory = h('button', null, null, {type: 'button', role: 'menuitem'});
  $.mHistory.append(h('span', null, 'Browsing history…'));
  $.mTasks = h('button', null, null, {type: 'button', role: 'menuitem'});
  $.mTasks.append(h('span', null, 'Tasks & traces…'));
  $.mModels = h('button', null, null, {type: 'button', role: 'menuitem'});
  $.mModels.append(h('span', null, 'Models & accounts…'));
  $.mSettings = h('button', null, null, {type: 'button', role: 'menuitem'});
  $.mSettings.append(h('span', null, 'Settings…'));
  $.mKeys = h('button', null, null, {type: 'button', role: 'menuitem'});
  $.mKeys.append(h('span', null, 'Keyboard shortcuts…'));
  $.menu.append($.mPause, h('hr'), $.mHistory, $.mTasks, $.mModels, $.mSettings, $.mKeys);

  $.bar.append($.head, $.thread, $.composer, $.sheet, $.note, $.foot, $.menu);

  // Corner status pill (used while running on a web page or when explicitly minimized)
  $.pill = h('div', 'pill glass fx out ' + S.dock, null, {role: 'status', 'aria-live': 'polite', hidden: ''});
  $.main = h('div', 'main', null, {tabindex: '0', role: 'button', 'aria-label': 'Open answer'});
  $.ico = h('span', 'ico', null, {'aria-hidden': 'true'});
  $.t1 = h('div', 't1'); $.meta = h('span', 'meta');
  const btns = h('div', 'btns');
  $.pillTrace = h('button', 'pt', null, {type: 'button', 'aria-label': 'Open full trace', title: 'Open full trace'});
  $.pillTrace.innerHTML = ICON.ext;
  $.x = h('button', 'x', null, {type: 'button'});
  btns.append($.pillTrace, $.x);
  $.main.append($.ico, $.t1, $.meta, btns);

  $.confirm = h('div', 'confirm', null, {role: 'alertdialog', 'aria-modal': 'false', tabindex: '-1', hidden: ''});
  const cIco = h('span', 'ico'); cIco.innerHTML = ICON.warn;
  const cTxt = h('div');
  $.cTitle = h('h2', null, null, {id: 'ra-ct'}); $.cWhy = h('p', null, null, {id: 'ra-cw'});
  cTxt.append($.cTitle, $.cWhy);
  $.confirm.setAttribute('aria-labelledby', 'ra-ct'); $.confirm.setAttribute('aria-describedby', 'ra-cw');
  const acts = h('div', 'acts');
  $.deny = h('button', 'deny', null, {type: 'button'}); $.deny.append(h('span', null, 'Deny'), h('kbd', null, 'esc'));
  $.allow = h('button', 'allow', null, {type: 'button'}); $.allow.append(h('span', null, 'Allow'), h('kbd', null, `${MOD}↵`));
  acts.append($.deny, $.allow);
  $.confirm.append(cIco, cTxt, acts);
  $.pill.append($.main, $.confirm);

  ui.append($.bar, $.pill);
  root.append(ui);
  wire();
  reattach();
  new MutationObserver(() => { if (!host.isConnected && !life.signal.aborted) reattach(); })
    .observe(document.documentElement, {childList: true});
}

function reattach() {
  if (PANEL) { if (!host.isConnected) document.body.append(host); return; }
  if (!host.isConnected) (document.documentElement || document).append(host);
  raise();
}
function raise() {
  if (PANEL || !host || !host.showPopover) return;
  try { if (host.matches(':popover-open')) host.hidePopover(); host.showPopover(); } catch (_) {}
}

function h(tag, cls, text, attrs) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  if (attrs) for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  return e;
}

// ------------------------------------------------------------------------------------------- show / hide
function fadeIn(el) {
  el.hidden = false;
  void el.offsetWidth;
  el.classList.remove('out');
}
function fadeOut(el, done) {
  el.classList.add('out');
  setTimeout(() => { if (el.classList.contains('out')) { el.hidden = true; if (done) done(); } }, reduced.matches ? 0 : 170);
}
function maybeIdle() {
  if (!S.bar && !S.pill && host && !PANEL && host.matches(':popover-open')) setTimeout(() => {
    if (!S.bar && !S.pill) try { host.hidePopover(); } catch (_) {}
  }, 200);
}

function openBar(focusInput = true) {
  mount(); raise();
  if (!S.bar) {
    S.bar = true;
    S.lastFocus = document.activeElement;
    S.note = ''; S.menu = false; S.view = 'main';
    fadeIn($.bar);
  }
  bg({type: 'hello'});
  loadHistory(); loadModel();
  render();
  if (focusInput && $.q) {
    $.q.focus({preventScroll: true});
    $.q.select();
  }
}

function showConversationCard(shouldFocus = false) {
  mount(); raise();
  S.view = 'main'; S.menu = false; S.note = '';
  if (!S.bar) {
    S.bar = true;
    S.lastFocus = document.activeElement;
    fadeIn($.bar);
  }
  render();
  if (shouldFocus && $.q) {
    requestAnimationFrame(() => $.q.focus({preventScroll: true}));
  }
}

function closeBar(restore = true, dismissFinished = false) {
  if (PANEL) { S.menu = false; S.view = 'main'; render(); return; }
  if (!S.bar) return;
  if (dismissFinished && S.run && !S.run.running) {
    S.dismissedKey = `${S.run.id}:${turnsOf(S.run).length}`;
    S.run = null; S.m = null;
  }
  S.view = 'main';
  S.bar = false; S.menu = false;
  fadeOut($.bar, maybeIdle);
  if (restore && S.lastFocus && S.lastFocus.focus && root.activeElement) { try { S.lastFocus.focus({preventScroll: true}); } catch (_) {} }
  render();
}

function minimizeToPill() {
  if (PANEL || !S.run) return;
  closeBar(false);
  showPill();
  render();
}

function showPill() {
  if (PANEL && !(S.m && S.m.confirm)) return;
  mount(); raise();
  if (!S.pill) { S.pill = true; fadeIn($.pill); }
  bg({type: 'hello'});
}
function hidePill() {
  if (!S.pill) return;
  S.pill = false;
  if ($.pill.contains(root.activeElement) && S.lastFocus) { try { S.lastFocus.focus({preventScroll: true}); } catch (_) {} }
  fadeOut($.pill, maybeIdle);
}

function toggle() {
  if (PANEL) return openBar();
  if (S.run && S.run.running) {
    // Running task: toggle between floating conversation card and corner pill
    if (S.bar) { minimizeToPill(); } else { hidePill(); showConversationCard(true); }
    return;
  }
  if (S.bar) closeBar();
  else {
    hidePill();
    openBar(true);
  }
}

function startNewChat() {
  if (S.run && S.run.running) return;
  S.run = null; S.m = null; S.view = 'main'; S.menu = false; S.note = '';
  S.lastScrollSig = '';
  hidePill();
  bg({type: 'clear_run'});
  loadHistory();
  render();
  if ($.q) { $.q.value = ''; $.q.focus({preventScroll: true}); }
}

function showNote(text, err = false) {
  if (!S.bar && !PANEL) openBar();
  S.note = text; $.note.classList.toggle('err', err);
  render();
}

function focusConfirm() {
  if (!S.m || !S.m.confirm || document.visibilityState !== 'visible') return;
  if (!root.activeElement || !$.confirm.contains(root.activeElement)) {
    if (!S.lastFocus || !root.activeElement) S.lastFocus = document.activeElement;
    requestAnimationFrame(() => $.confirm.focus({preventScroll: true}));
  }
}

async function loadHistory() {
  try {
    const ids = ((await chrome.storage.local.get('runs')).runs || []).slice(0, 30);
    const data = await chrome.storage.local.get(ids.map(i => 'run:' + i));
    S.hist = ids.map(i => data['run:' + i]).filter(Boolean).map(r => {
      const turns = turnsOf(r);
      const latest = turns[turns.length - 1];
      const m = reduce({...latest, running: false});
      const state = r.running ? 'working' : m.blocked ? 'blocked' : (m.error && !m.answer) ? 'error' : 'done';
      return {
        id: r.id, text: r.text, t0: r.updatedAt || latest.t0 || r.t0, state, recalled: m.recalled,
        answer: m.answer, turnsCount: turns.length,
      };
    });
  } catch (_) { S.hist = []; }
  render();
}
async function loadModel() {
  try { const r = await chrome.storage.local.get('model_sel'); if (r.model_sel) S.sel = r.model_sel; } catch (_) {}
}

// ------------------------------------------------------------------------------------------- render
function render() {
  if (!host) return;
  const hasConv = !!(S.run && turnsOf(S.run).length);
  const running = !!(S.run && S.run.running);

  // Surface mode classes
  $.bar.classList.toggle('conv', hasConv);
  $.bar.classList.toggle('idle', !hasConv);
  if (PANEL) { $.bar.hidden = false; $.bar.classList.remove('out'); S.bar = true; }

  // Header + Thread (conversation mode)
  $.head.hidden = !hasConv;
  $.thread.hidden = !hasConv || S.view === 'models';
  if (hasConv) {
    renderConvHeader();
    if (S.view !== 'models') renderThread();
  }

  // Composer
  $.q.placeholder = hasConv
    ? (running ? 'Wait for the answer to finish, or click Stop…' : 'Ask a follow-up question…')
    : 'Ask Browser Recall…';
  $.q.disabled = running;
  if (running) {
    $.hint.disabled = false;
    $.hint.classList.add('stop-mode');
    $.hint.innerHTML = ICON.stop;
    $.hint.setAttribute('aria-label', 'Stop task');
    $.hint.title = 'Stop task';
  } else {
    $.hint.classList.remove('stop-mode');
    $.hint.innerHTML = ICON.go;
    $.hint.setAttribute('aria-label', hasConv ? 'Send follow-up' : 'Run task');
    $.hint.title = hasConv ? 'Send follow-up  ↵' : 'Run task  ↵';
    $.hint.disabled = !$.q.value.trim() || S.connected === false;
  }
  $.btnNew.disabled = running;

  // Footer & Menu
  $.off.hidden = S.connected !== false;
  $.note.hidden = !S.note; $.note.textContent = S.note;
  $.menu.hidden = !S.menu; $.more.setAttribute('aria-expanded', String(S.menu));
  $.mPause.replaceChildren(h('span', null, S.paused ? 'Resume recording' : 'Pause recording'), h('i', 'dot' + (S.paused ? ' paused' : '')));
  $.mPause.title = S.paused ? 'Browsing is not being recorded' : 'Capturing your browsing traffic to the local database';
  $.chip.classList.toggle('off', S.connected === false);
  $.chip.setAttribute('aria-expanded', String(S.view === 'models'));
  $.chipTxt.textContent = S.sel ? S.sel.name : 'Choose model';

  // Live one-click recording indicator / toggle in footer
  if (!S.connected) {
    $.recBtn.hidden = true;
  } else {
    $.recBtn.hidden = false;
    const cdpOn = !!(S.cdp && S.cdp.connected);
    if (S.paused) {
      $.recBtn.className = 'rec-btn paused';
      $.recTxt.textContent = 'Paused';
      $.recBtn.title = 'Recording is disabled (no DB writes) — click to enable';
    } else if (cdpOn) {
      $.recBtn.className = 'rec-btn rec';
      $.recTxt.textContent = 'Recording';
      $.recBtn.title = `Recording active (${S.cdp.tabs || 0} tabs) — click to stop`;
    } else {
      $.recBtn.className = 'rec-btn nocdp';
      $.recTxt.textContent = 'No CDP';
      $.recBtn.title = 'CDP not connected — click to open Settings';
    }
  }

  renderSheet(hasConv);
  renderPill();
}

function renderConvHeader() {
  const hl = headline();
  const state = hl ? hl.state : 'done';
  const turns = turnsOf(S.run);
  const icon = {working: '<span class="spin"></span>', recalling: ICON.bolt, recalled: ICON.bolt, done: ICON.check,
                error: ICON.warn, blocked: ICON.stopped, confirm: ICON.warn}[state] || ICON.check;
  if ($.headIco.dataset.s !== state) { $.headIco.innerHTML = icon; $.headIco.dataset.s = state; }
  $.headIco.className = 'head-ico s-' + state;
  $.headTitle.textContent = state === 'working' ? 'Working…'
    : state === 'recalling' ? 'Replaying…'
    : state === 'error' ? 'Failed'
    : state === 'blocked' ? 'Declined'
    : state === 'recalled' ? 'From memory'
    : 'Browser Recall';
  const parts = [];
  if (turns.length > 1) parts.push(`${turns.length} turns`);
  if (S.m && S.m.wall != null && S.m.ended) parts.push(fmtDur(S.m.wall));
  else if (S.run && S.run.t0) parts.push(fmtTime12(S.run.updatedAt || S.run.t0));
  $.headMeta.textContent = parts.join(' · ');
}

function renderThread() {
  const turns = turnsOf(S.run);
  const frag = document.createDocumentFragment();

  turns.forEach((turn, idx) => {
    const m = reduce(turn);
    const wrap = h('div', 'turn');

    // User question row
    const qRow = h('div', 'q-row');
    qRow.append(h('div', 'q-bubble', turn.text), h('span', 'q-time', fmtTime12(turn.t0)));
    wrap.append(qRow);

    // Assistant response or live working state
    const aWrap = h('div', 'a-wrap');
    if (!m.ended) {
      const box = h('div', 'work-box');
      const top = h('div', 'work-top');
      const left = h('div', 'work-left');
      const sp = h('span', 'ico'); sp.innerHTML = m.tool === 'recall_replay' ? ICON.bolt : '<span class="spin"></span>';
      const stepLabel = TOOL_LABEL[m.tool] || 'Thinking…';
      const txt = h('div');
      txt.append(h('div', 'work-label', stepLabel));
      const sub = h('div', 'work-sub');
      const elapsed = h('span', 'live-elapsed', fmtDur(Math.max(0, (Date.now() - (turn.t0 || Date.now())) / 1000)));
      sub.append(elapsed);
      if (m.toolCalls > 0) sub.append(document.createTextNode(` · ${m.toolCalls} ${m.toolCalls === 1 ? 'step' : 'steps'}`));
      txt.append(sub);
      left.append(sp, txt);
      const stopBtn = h('button', 'stop-btn', null, {type: 'button'});
      stopBtn.innerHTML = ICON.stop;
      stopBtn.append(h('span', null, 'Stop'));
      stopBtn.onclick = () => bg({type: 'stop'});
      top.append(left, stopBtn);
      box.append(top);

      if (m.steps.length) {
        const list = h('div', 'work-steps');
        const recent = m.steps.slice(-4);
        for (const st of recent) {
          const stEl = h('div', 'work-step ' + (st.done ? 'done' : 'cur'));
          stEl.append(h('i', 'dot'), h('span', null, TOOL_LABEL[st.name] || st.name));
          list.append(stEl);
        }
        box.append(list);
      }
      aWrap.append(box);
    } else {
      const isErr = !!(m.error && (!m.answer || /^Stopped/.test(m.answer)));
      const ansText = isErr
        ? (m.error === 'Stopped' ? 'Stopped before finishing.' : `Failed: ${m.error}`)
        : (m.answer || 'Done.');
      const body = h('div', 'a-body' + (isErr ? ' err' : ''));
      body.append(renderMarkdown(ansText));
      aWrap.append(body);

      const foot = h('div', 'a-foot');
      const meta = h('div', 'a-meta');
      if (m.recalled) meta.append(h('span', 'mem', 'From memory'));
      const bits = [];
      if (m.wall != null) bits.push(fmtDur(m.wall));
      if (m.toolCalls > 0) bits.push(`${m.toolCalls} ${m.toolCalls === 1 ? 'step' : 'steps'}`);
      if (bits.length) meta.append(h('span', null, (m.recalled ? '· ' : '') + bits.join(' · ')));

      const acts = h('div', 'a-acts');
      const copyBtn = h('button', 'abtn', null, {type: 'button', title: 'Copy answer'});
      copyBtn.innerHTML = ICON.copy;
      copyBtn.append(h('span', null, 'Copy'));
      copyBtn.onclick = async () => {
        try {
          await navigator.clipboard.writeText(ansText);
          copyBtn.classList.add('ok');
          copyBtn.lastChild.textContent = 'Copied';
          setTimeout(() => { copyBtn.classList.remove('ok'); copyBtn.lastChild.textContent = 'Copy'; }, 1400);
        } catch (_) {}
      };
      acts.append(copyBtn);
      if (idx === turns.length - 1) {
        const detBtn = h('button', 'abtn', null, {type: 'button', title: 'Inspect all tool calls and timings'});
        detBtn.append(h('span', null, 'Details'));
        detBtn.insertAdjacentHTML('beforeend', ICON.ext);
        detBtn.onclick = () => openDetails();
        acts.append(detBtn);
      }
      foot.append(meta, acts);
      aWrap.append(foot);
    }
    wrap.append(aWrap);
    frag.append(wrap);
  });

  $.thread.replaceChildren(frag);
  const sig = `${S.run.id}|${turns.length}|${S.m ? S.m.ended : ''}|${S.m ? (S.m.answer || '').length : 0}|${S.m ? S.m.toolCalls : 0}`;
  if (sig !== S.lastScrollSig) {
    S.lastScrollSig = sig;
    requestAnimationFrame(() => { $.thread.scrollTop = $.thread.scrollHeight; });
  }
}

function renderPill() {
  const hl = headline();
  if (!hl) { $.pill.hidden = true; return; }
  const confirm = hl.state === 'confirm';
  if (PANEL && !confirm) { $.pill.hidden = true; S.pill = false; return; }
  if (!S.pill && !confirm) { $.pill.hidden = true; return; }
  if (S.pill && $.pill.hidden) { $.pill.hidden = false; $.pill.classList.add('out'); void $.pill.offsetWidth; }
  $.pill.className = `pill glass fx ${S.pill ? '' : 'out'} ${S.dock} s-${hl.state}`.replace(/\s+/g, ' ');
  $.main.hidden = confirm; $.confirm.hidden = !confirm;
  if (confirm) {
    const c = S.m.confirm;
    const mm = /^(.*?)\s*\(looks like '([^']+)'\)\??$/.exec(c.text || '');
    const raw = mm ? mm[1] : (c.text || '').replace(/\?$/, '');
    const label = /^(Click|Submit)\b[^"]*"([^"]+)"/.exec(raw);
    $.cTitle.textContent = label ? `${label[1]} “${short(label[2], 60)}”?` : `${short(raw.replace(/"([^"]+)"/g, '“$1”'), 120)}?`;
    $.cWhy.textContent = mm ? `Looks like a ${mm[2].toLowerCase()}. It only happens if you allow it.` : 'It only happens if you allow it.';
    $.confirm.title = c.text || '';
    return;
  }
  const icon = {working: '<span class="spin"></span>', recalling: ICON.bolt, recalled: ICON.bolt, done: ICON.check,
                error: ICON.warn, blocked: ICON.stopped}[hl.state];
  if ($.ico.dataset.s !== hl.state) { $.ico.innerHTML = icon; $.ico.dataset.s = hl.state; }
  $.t1.textContent = hl.text;
  $.main.title = (hl.state === 'working' ? S.run.text : hl.text) + ' (click to expand answer)';
  const running = !S.m.ended;
  const elapsed = running ? fmtDur(activeTurnElapsedSec()) : '';
  const metaTxt = running ? [hl.meta, elapsed].filter(Boolean).join(' · ')
    : hl.state === 'recalled' ? `from memory · ${hl.meta}` : (hl.meta || '');
  $.meta.textContent = metaTxt;
  $.meta.hidden = !metaTxt;
  $.x.innerHTML = running ? ICON.stop : ICON.close;
  $.x.setAttribute('aria-label', running ? 'Stop the task' : 'Dismiss');
  $.x.title = running ? 'Stop' : 'Dismiss';
}

const GLYPH = {done: 'check', error: 'warn', blocked: 'stopped', working: 'dot'};
function renderSheet(hasConv) {
  const sh = $.sheet;
  const typing = S.view === 'main' && $.q.value.trim();
  const showModels = S.bar && S.view === 'models';
  const showRecent = S.bar && !hasConv && !typing && S.view === 'main' && S.hist.length > 0;
  const show = showModels || showRecent;
  sh.hidden = !show;
  const key = `${S.view}|${hasConv}|${$.q.value.trim()}|${S.hist.length}|${S.hist[0] ? S.hist[0].id + ':' + S.hist[0].state + ':' + S.hist[0].turnsCount : ''}|${S.provs ? S.provs.length : -1}|${S.sel ? S.sel.model : ''}|${S.connected}`;
  if (!show || sh.dataset.key === key) return;
  sh.dataset.key = key;
  const out = [];
  if (showModels) {
    if (S.connected === false) out.push(h('div', 'empty', 'Start the server to choose a model.'));
    else if (!S.provs) out.push(h('div', 'empty', 'Loading models…'));
    else for (const p of S.provs) {
      const hd = h('div', 'prov'); hd.append(h('span', null, p.name));
      if (!p.connected) { const c = h('button', 'link', p.login ? 'Sign in' : 'Set up', {type: 'button'}); c.onclick = () => { bg({type: 'open', what: 'models'}); closeBar(false); }; hd.append(c); }
      else hd.append(h('small', null, p.detail && p.login ? 'Signed in' : ''));
      out.push(hd);
      if (p.connected) for (const m of p.models) {
        const sel = S.sel && S.sel.provider === p.id && S.sel.model === m.id;
        const b = h('button', 'item' + (sel ? ' sel' : ''), null, {type: 'button', role: 'option', 'aria-selected': String(!!sel)});
        b.append(h('span', 't', m.name), h('span', 'ck')); b.lastChild.innerHTML = ICON.tick;
        b.onclick = () => pickModel(p, m);
        out.push(b);
      }
      else out.push(h('div', 'empty', p.subtitle));
    }
  } else {
    const cap = h('div', 'cap'); cap.append(h('span', null, 'Recent conversations'));
    const all = h('button', null, 'All tasks →', {type: 'button'}); all.onclick = () => { bg({type: 'open', what: 'run', id: ''}); closeBar(false); };
    cap.append(all); out.push(cap);
    for (const r of S.hist.slice(0, PANEL ? 12 : 6)) {
      const b = h('div', 'item ' + ({done: 'ok', error: 'bad', blocked: 'mid'}[r.state] || ''), null, {role: 'button', tabindex: '0', title: r.answer || r.text});
      const g = h('span', 'g'); g.innerHTML = ICON[GLYPH[r.state]] || ICON.dot;
      const tc = h('div', 'tc');
      tc.append(h('span', 't', r.text));
      if (r.answer) tc.append(h('span', 'ans-prev', short(r.answer, 92)));
      const d = h('button', 'd', null, {type: 'button', 'aria-label': 'Open full trace', title: 'Open full trace'}); d.innerHTML = ICON.ext;
      d.onclick = e => { e.stopPropagation(); bg({type: 'open', what: 'run', id: r.id}); closeBar(false); };
      const stamp = (r.turnsCount > 1 ? `${r.turnsCount} turns · ` : '') + fmtDateTime12(r.t0);
      b.append(g, tc, h('span', 's', stamp), d);
      const openConv = () => { S.dismissedKey = null; S.note = ''; S.view = 'main'; bg({type: 'load_run', id: r.id}); };
      b.onclick = openConv;
      b.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openConv(); } };
      out.push(b);
    }
  }
  sh.replaceChildren(...out);
}

function pickModel(p, m) {
  S.sel = {provider: p.id, model: m.id, name: m.name};
  try { chrome.storage.local.set({model_sel: S.sel}); } catch (_) {}
  bg({type: 'select_model', provider: p.id, model: m.id});
  S.view = 'main'; render(); if ($.q && !$.q.disabled) $.q.focus();
}
function toggleModels() {
  S.view = S.view === 'models' ? 'main' : 'models'; S.menu = false;
  if (S.view === 'models') bg({type: 'models'});
  render();
}
function openDetails() { if (S.run && S.run.id) bg({type: 'open', what: 'run', id: S.run.id}); }

// ------------------------------------------------------------------------------------------- input
function submit(text) {
  text = (text || '').trim();
  if (!text || S.submitting) return;
  if (S.run && S.run.running) return;
  if (S.connected === false) return showNote('The server is offline. Start it: cd demo/bridge && uv run python server.py', true);
  S.submitting = true; S.note = '';
  const isFollowup = !!(S.run && turnsOf(S.run).length);
  if (isFollowup) {
    bg({type: 'followup', text, threadId: S.run.id, voice: false});
  } else {
    bg({type: 'task', text, voice: false});
  }
  setTimeout(() => { S.submitting = false; }, 4000);
}

// ------------------------------------------------------------------------------------------- events
function wire() {
  $.hint.addEventListener('click', () => {
    if (S.run && S.run.running) bg({type: 'stop'});
    else submit($.q.value);
  });
  $.q.addEventListener('input', () => { if (S.note && !S.submitting) S.note = ''; render(); });
  $.chip.addEventListener('click', toggleModels);
  $.recBtn.addEventListener('click', () => {
    if (!S.connected) return;
    if (!S.paused && !(S.cdp && S.cdp.connected)) { bg({type: 'open', what: 'options'}); closeBar(false); return; }
    bg({type: 'pause', paused: !S.paused});
  });
  $.btnNew.addEventListener('click', startNewChat);
  $.btnTrace.addEventListener('click', openDetails);
  $.btnMin.addEventListener('click', minimizeToPill);
  $.btnClose.addEventListener('click', () => closeBar(true, true));
  $.btnHist.addEventListener('click', () => { bg({type: 'open', what: 'history'}); closeBar(false); });
  $.btnTasks.addEventListener('click', () => { bg({type: 'open', what: 'run', id: S.run ? S.run.id : ''}); closeBar(false); });
  $.mHistory.addEventListener('click', () => { bg({type: 'open', what: 'history'}); S.menu = false; closeBar(false); });
  $.mTasks.addEventListener('click', () => { bg({type: 'open', what: 'run', id: S.run ? S.run.id : ''}); S.menu = false; closeBar(false); });
  $.mModels.addEventListener('click', () => { bg({type: 'open', what: 'models'}); S.menu = false; closeBar(false); });
  $.more.addEventListener('click', () => { S.menu = !S.menu; render(); if (S.menu) $.mPause.focus(); });
  $.mPause.addEventListener('click', () => { bg({type: 'pause', paused: !S.paused}); S.menu = false; render(); if ($.q && !$.q.disabled) $.q.focus(); });
  $.mSettings.addEventListener('click', () => { bg({type: 'open', what: 'options'}); S.menu = false; closeBar(false); });
  $.mKeys.addEventListener('click', () => { bg({type: 'open', what: 'shortcuts'}); S.menu = false; closeBar(false); });

  $.pillTrace.addEventListener('click', e => { e.stopPropagation(); openDetails(); });
  $.x.addEventListener('click', e => { e.stopPropagation(); if (S.m && !S.m.ended) bg({type: 'stop'}); else hidePill(); });
  $.main.addEventListener('click', e => {
    if (e.target.closest('button') || dragMoved) return;
    // Clicking the pill expands the full conversation/answer card right here!
    hidePill();
    showConversationCard(true);
  });
  $.main.addEventListener('keydown', e => {
    if ((e.key === 'Enter' || e.key === ' ') && e.target === $.main) {
      e.preventDefault(); hidePill(); showConversationCard(true);
    }
  });
  $.deny.addEventListener('click', () => answer(false));
  $.allow.addEventListener('click', e => { if (e.isTrusted) answer(true); });
  wireDrag();

  // Click outside closes the IDLE command bar, but NEVER auto-dismisses an open conversation/answer!
  on(document, 'pointerdown', e => {
    if (!S.bar || PANEL || e.composedPath().includes(host)) return;
    if (S.menu) { S.menu = false; render(); return; }
    if (!S.run) closeBar(false);
  }, {capture: true});
}

function answer(ok) {
  const c = S.m && S.m.confirm;
  if (!c) return;
  bg({type: 'confirm_reply', id: c.id, ok});
  S.m.confirm = null;
  render();
  if (S.lastFocus) { try { S.lastFocus.focus({preventScroll: true}); } catch (_) {} }
}

function onKey(e) {
  const a = root.activeElement;
  const inPill = a && $.pill.contains(a), inBar = a && $.bar.contains(a);
  if (S.m && S.m.confirm && (inPill || inBar)) {
    if (e.key === 'Escape') { e.preventDefault(); return answer(false); }
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); if (e.isTrusted) answer(true); return; }
    if (e.key === 'Enter') { e.preventDefault(); return; }
    return;
  }
  if (inBar) {
    if (S.menu && e.key === 'Escape') { e.preventDefault(); S.menu = false; render(); return $.more.focus(); }
    if (S.menu && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault();
      const items = [...$.menu.querySelectorAll('button')], i = items.indexOf(a);
      return items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length].focus();
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      if (S.view === 'models') { S.view = 'main'; render(); return $.q && !$.q.disabled ? $.q.focus() : undefined; }
      return closeBar(true, true);
    }
    if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && !$.sheet.hidden) {
      const items = [...$.sheet.querySelectorAll('.item')];
      if (items.length) {
        e.preventDefault();
        const i = items.indexOf(a), n = e.key === 'ArrowDown' ? i + 1 : i - 1;
        if (n < 0 || n >= items.length) return n < 0 ? $.q.focus() : undefined;
        return items[n].focus();
      }
    }
    if (e.key === 'Enter' && a === $.q && !e.isComposing && !e.shiftKey) { e.preventDefault(); return submit($.q.value); }
    return;
  }
  if (inPill && e.key === 'Escape') {
    e.preventDefault();
    hidePill();
  }
}

for (const t of ['keydown', 'keyup', 'keypress']) {
  on(window, t, e => {
    if (!host || e.target !== host) return;
    e.stopImmediatePropagation();
    if (t === 'keydown') onKey(e);
  }, {capture: true});
}

// Drag the pill; snaps to the nearest corner (remembered).
let dragMoved = false;
function wireDrag() {
  if (PANEL) return;
  let start = null;
  $.main.addEventListener('pointerdown', e => {
    if (e.button !== 0 || e.target.closest('button')) return;
    const r = $.pill.getBoundingClientRect();
    start = {x: e.clientX, y: e.clientY, r}; dragMoved = false;
    $.main.setPointerCapture(e.pointerId);
  });
  $.main.addEventListener('pointermove', e => {
    if (!start) return;
    const dx = e.clientX - start.x, dy = e.clientY - start.y;
    if (!dragMoved && Math.hypot(dx, dy) < 5) return;
    dragMoved = true;
    $.pill.classList.add('dragging');
    $.pill.style.transform = `translate(${dx}px, ${dy}px)`;
  });
  const end = e => {
    if (!start) return;
    const s = start; start = null;
    if (!dragMoved) return;
    const cx = s.r.left + s.r.width / 2 + (e.clientX - s.x), cy = s.r.top + s.r.height / 2 + (e.clientY - s.y);
    const dock = (cy < innerHeight / 2 ? 't' : 'b') + (cx < innerWidth / 2 ? 'l' : 'r');
    const before = $.pill.getBoundingClientRect();
    $.pill.style.transform = '';
    $.pill.classList.remove(S.dock); S.dock = dock; $.pill.classList.add(dock);
    const after = $.pill.getBoundingClientRect();
    $.pill.style.transform = `translate(${before.left - after.left}px, ${before.top - after.top}px)`;
    void $.pill.offsetWidth;
    $.pill.classList.remove('dragging');
    $.pill.style.transform = '';
    try { chrome.storage.local.set({uiDock: dock}); } catch (_) {}
    setTimeout(() => { dragMoved = false; }, 0);
  };
  $.main.addEventListener('pointerup', end);
  $.main.addEventListener('pointercancel', end);
}

// ------------------------------------------------------------------------------------------- boot / teardown
function teardown() {
  life.abort();
  clearInterval(tickTimer); tickTimer = null;
  try { rt.onMessage.removeListener(onMsg); } catch (_) {}
  if (host) host.remove();
  host = null;
  if (globalThis.__recallUI === api) delete globalThis.__recallUI;
}

const api = globalThis.__recallUI = {alive, teardown, open: openBar, root: () => root, state: S};

try { chrome.storage.local.get('uiDock').then(r => { if (r && /^[tb][lr]$/.test(r.uiDock || '')) S.dock = r.uiDock; }).catch(() => {}); } catch (_) {}
if (PANEL) {
  const go = () => { mount(); openBar(true); };
  if (document.body) go(); else on(document, 'DOMContentLoaded', go);
} else {
  const boot = () => rt.sendMessage({type: 'ui_boot'}).then(r => { if (r && r.show) { showPill(); render(); } }).catch(() => {});
  if (document.readyState === 'loading') on(document, 'DOMContentLoaded', boot); else boot();
}
})();
