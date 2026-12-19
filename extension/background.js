// Thin UI hub (service worker): connects the Browser Recall UI (floating overlay, History, Tasks, Settings, mic)
// to the local Browser Recall server over WebSocket.
// ZERO recording hooks, ZERO webRequest, ZERO tool execution — Chrome/Brave built-in CDP handles all recording
// and live execution directly from the server.
(() => {
'use strict';

const DEFAULT_SERVER = 'ws://127.0.0.1:8765/ws';
const isWeb = u => /^https?:/.test(u || '');
const UNSCRIPTABLE = /^https:\/\/(chrome\.google\.com\/webstore|chromewebstore\.google\.com)/;
const isExtPage = s => (s.url || '').startsWith(chrome.runtime.getURL(''));

// ------------------------------------------------------------------------------------------- state + overlay hub
let run = null;           // {id, tabId, url, title, text, voice, running, events: [], turns: [], t0, updatedAt}
let cdpStatus = {connected: false, browser: '', tabs: 0, paused: false, hint: ''};
let selectedModel = null; // {provider, model}
const ports = new Set();
let voiceOwner = null;

function normalizeRun(r) {
  if (!r) return null;
  if (!Array.isArray(r.turns) || !r.turns.length) {
    r.turns = [{
      id: r.id + '_0', text: r.text || '', url: r.url || '', title: r.title || '',
      voice: !!r.voice, t0: r.t0 || Date.now(), running: !!r.running, events: Array.isArray(r.events) ? r.events : [],
    }];
  }
  const active = r.turns[r.turns.length - 1];
  r.events = active.events;
  if (!r.updatedAt) r.updatedAt = active.t0 || r.t0 || Date.now();
  return r;
}

function extractAnswer(events) {
  let ans = null, lastThought = null;
  for (const ev of events || []) {
    if (ev.kind === 'answer' && ev.text) ans = ev.text;
    else if (ev.kind === 'thinking' && ev.text) lastThought = ev.text;
  }
  return ans || lastThought || '';
}

const post = (p, m) => { try { p.postMessage(m); } catch (_) {} };
const broadcast = m => { for (const p of ports) post(p, m); };
const pushEvent = ev => {
  if (run) {
    normalizeRun(run);
    const active = run.turns[run.turns.length - 1];
    active.events.push(ev);
    run.events = active.events;
    if (ev.kind === 'start') { active.running = true; run.running = true; }
    if (ev.kind === 'end') { active.running = false; run.running = false; }
    saveRun(ev.kind === 'end');
  }
  broadcast({type: 'event', ev, runId: run ? run.id : null, turnIndex: run && run.turns ? run.turns.length - 1 : 0});
};

// Keep newest 30 task runs in chrome.storage.local for the Tasks page (run.html).
const MAX_RUNS = 30, MAX_OUT = 4000;
let saveT = null, flushing = false, flushAgain = false;
const dirty = new Set();
const capEvents = evs => (evs || []).map(e => (e.kind === 'tool_result' && (e.text || '').length > MAX_OUT
  ? {...e, text: e.text.slice(0, MAX_OUT) + `\n… (${e.text.length - MAX_OUT} more characters)`} : e));

async function flushRuns() {
  saveT = null;
  if (flushing) { flushAgain = true; return; }
  flushing = true;
  try {
    do {
      flushAgain = false;
      if (!dirty.size) break;
      let ids = (await chrome.storage.local.get('runs')).runs || [];
      const batch = [...dirty]; dirty.clear();
      if (!batch.length) continue;
      const out = {};
      for (const r of batch) {
        normalizeRun(r);
        const turns = r.turns.map(t => ({
          id: t.id, text: t.text, url: t.url, title: t.title, voice: !!t.voice, t0: t.t0, running: !!t.running,
          events: capEvents(t.events),
        }));
        out['run:' + r.id] = {
          id: r.id, text: r.text, url: r.url, title: r.title, t0: r.t0, updatedAt: r.updatedAt || r.t0,
          running: !!r.running, voice: r.voice,
          events: turns[turns.length - 1].events,
          turns,
        };
        ids = [r.id, ...ids.filter(x => x !== r.id)];
      }
      await chrome.storage.local.set({...out, runs: ids.slice(0, MAX_RUNS)});
      if (ids.length > MAX_RUNS) await chrome.storage.local.remove(ids.slice(MAX_RUNS).map(x => 'run:' + x));
    } while (dirty.size || flushAgain);
  } finally {
    flushing = false;
  }
}

function saveRun(immediate = false) {
  if (run) dirty.add(run);
  if (immediate) {
    clearTimeout(saveT);
    saveT = null;
    flushRuns();
    return;
  }
  if (saveT) return;
  saveT = setTimeout(flushRuns, 200);
}

// Clear stale `running: true` markers left in storage if the service worker restarted or a previous run lost `end`.
async function reconcileStaleRuns(targetId = null) {
  const ids = targetId ? [targetId] : ((await chrome.storage.local.get('runs')).runs || []);
  if (!ids.length) return;
  const keys = ids.map(id => 'run:' + id);
  const docs = await chrome.storage.local.get(keys);
  const patch = {};
  for (const id of ids) {
    if (run && run.id === id && run.running) continue;
    const r = docs['run:' + id];
    if (!r) continue;
    normalizeRun(r);
    const hasRunning = !!r.running || r.turns.some(t => t.running);
    if (!hasRunning) continue;
    r.running = false;
    for (const t of r.turns) {
      if (t.running) {
        t.running = false;
        if (!(t.events || []).some(e => e.kind === 'end')) {
          t.events = [...(t.events || []), {kind: 'end'}];
        }
      }
    }
    r.events = r.turns[r.turns.length - 1].events;
    patch['run:' + id] = r;
  }
  if (Object.keys(patch).length) await chrome.storage.local.set(patch);
}

function snapshotState() {
  const r = run ? normalizeRun(run) : null;
  return {
    type: 'state',
    connected: !!(ws && ws.readyState === 1),
    paused: !!cdpStatus.paused,
    cdp: cdpStatus,
    selected: selectedModel,
    run: r && {
      id: r.id, text: r.text, url: r.url, title: r.title, running: r.running, voice: r.voice,
      t0: r.t0, updatedAt: r.updatedAt, events: r.events, turns: r.turns,
    },
  };
}

chrome.runtime.onConnect.addListener(port => {
  if (port.name !== 'ui') return;
  ports.add(port);
  port.onDisconnect.addListener(() => { ports.delete(port); if (voiceOwner === port) voiceStop(); });
  port.onMessage.addListener(m => onUi(port, m).catch(e => post(port, {type: 'event', ev: {kind: 'error', text: String(e.message || e)}})));
});

async function onUi(port, m) {
  const tabId = port.sender && port.sender.tab ? port.sender.tab.id : null;
  switch (m.type) {
    case 'hello': if (!ws || ws.readyState > 1) connect(); post(port, snapshotState()); break;
    case 'task': await submitTask(m.text, !!m.voice, tabId); break;
    case 'followup': await submitTask(m.text, !!m.voice, tabId, {followup: true, threadId: m.threadId || (run && run.id)}); break;
    case 'load_run': {
      if (run && run.running) { post(port, snapshotState()); break; }
      const id = m.id;
      if (id) {
        const stored = (await chrome.storage.local.get('run:' + id))['run:' + id];
        if (stored) {
          stored.running = false;
          normalizeRun(stored);
          for (const t of stored.turns) t.running = false;
          run = stored;
        }
      }
      post(port, snapshotState());
      break;
    }
    case 'clear_run':
      if (!run || !run.running) { run = null; broadcast(snapshotState()); }
      break;
    case 'stop': {
      if (ws && ws.readyState === 1) send({type: 'stop'});
      if (!run || !run.running || !ws || ws.readyState !== 1) {
        if (run && run.running) {
          pushEvent({kind: 'error', text: 'Stopped.'});
          pushEvent({kind: 'end'});
        }
        await reconcileStaleRuns(m.threadId || null);
        broadcast(snapshotState());
      }
      break;
    }
    case 'reconcile':
      await reconcileStaleRuns(m.threadId || null);
      post(port, snapshotState());
      break;
    case 'voice': if (m.action === 'start') voiceStart(port); else if (m.action === 'cancel') voiceStop(); else voiceStopAndKeep(); break;
    case 'models': {
      try { const r = await ask({type: 'models'}, 15000); post(port, {type: 'models', providers: r.providers, selected: r.selected}); }
      catch (_) { post(port, {type: 'models', error: 'Could not reach Browser Recall server.'}); }
      break;
    }
    case 'select_model':
      selectedModel = {provider: m.provider, model: m.model};
      broadcastStatus();
      ask({type: 'select_model', provider: m.provider, model: m.model}, 10000).catch(() => {});
      break;
    case 'pause': {
      try {
        const r = await ask({type: 'pause', paused: !!m.paused}, 5000);
        if (r.cdp) cdpStatus = r.cdp;
        broadcastStatus();
      } catch (_) {}
      break;
    }
    case 'open': {
      const url = m.what === 'shortcuts' ? 'chrome://extensions/shortcuts'
        : m.what === 'run' ? chrome.runtime.getURL('run.html' + (m.id ? '?id=' + encodeURIComponent(m.id) : ''))
        : m.what === 'history' ? chrome.runtime.getURL('history.html')
        : m.what === 'models' ? chrome.runtime.getURL('options.html#models')
        : chrome.runtime.getURL('options.html');
      const from = port.sender && port.sender.tab;
      chrome.tabs.create(from ? {url, index: from.index + 1, openerTabId: from.id} : {url});
      break;
    }
  }
}

chrome.storage.onChanged.addListener((ch, area) => {
  if (area === 'local' && ch.bridgeUrl && ws) ws.close();
});

chrome.runtime.onMessage.addListener((m, sender, reply) => {
  if (m && m.type === 'ui_boot' && sender.tab) { reply({show: !!(run && run.running && run.tabId === sender.tab.id)}); return; }
  if (m && m.type === 'bridge_status' && isExtPage(sender)) {
    if (!ws || ws.readyState > 1) connect();
    else if (ws.readyState === 1 && !cdpStatus.connected) send({type: 'ping'});
    reply({connected: !!(ws && ws.readyState === 1), url: wsUrl, cdp: cdpStatus, selected: selectedModel});
    return;
  }
  if (m && m.type === 'bridge_req' && isExtPage(sender)) {
    ask(m.req, m.timeout || 20000).then(r => {
      if (r.cdp) { cdpStatus = r.cdp; broadcastStatus(); }
      reply({ok: true, ...r});
    }, e => reply({ok: false, error: e.message}));
    return true;
  }
});

// Summon: toolbar button and shortcuts open the centered floating overlay on any web page (or a small centered window
// on chrome:// / new tab pages — never a side panel).
async function summonWindow(tab) {
  const url = chrome.runtime.getURL('panel.html');
  const open = (await chrome.tabs.query({url})).find(Boolean);
  if (open) { chrome.windows.update(open.windowId, {focused: true}).catch(() => {}); return; }
  const w = 740, h = 580;
  let left, top;
  try {
    const cur = await chrome.windows.get(tab.windowId);
    left = Math.round(cur.left + (cur.width - w) / 2); top = Math.round(cur.top + Math.max(60, cur.height * 0.18));
  } catch (_) {}
  chrome.windows.create({url, type: 'popup', width: w, height: h, left, top, focused: true}).catch(() => {});
}
async function summon(tab, voice = false) {
  if (!tab) return;
  if (!isWeb(tab.url) || UNSCRIPTABLE.test(tab.url)) return summonWindow(tab);
  const msg = {type: 'toggle', voice};
  try { await chrome.tabs.sendMessage(tab.id, msg); return; } catch (_) {}
  try {
    await chrome.scripting.executeScript({target: {tabId: tab.id}, files: ['ui.js']});
    await chrome.tabs.sendMessage(tab.id, msg);
  } catch (_) { summonWindow(tab); }
}
chrome.action.onClicked.addListener(tab => summon(tab));
chrome.commands.onCommand.addListener((cmd, tab) => {
  if (cmd === 'toggle-overlay' || cmd === 'voice') summon(tab, cmd === 'voice');
});

// ------------------------------------------------------------------------------------------- toolbar recording indicator
let baseIconPromise = null;
const iconCache = new Map();
let lastIndicatorKey = '';

function loadBaseIcon() {
  if (!baseIconPromise) {
    baseIconPromise = fetch(chrome.runtime.getURL('icon32.png'))
      .then(r => r.blob())
      .then(b => createImageBitmap(b))
      .catch(() => null);
  }
  return baseIconPromise;
}

async function renderStateIcon(mode) {
  if (iconCache.has(mode)) return iconCache.get(mode);
  if (typeof OffscreenCanvas === 'undefined') return null;
  const bmp = await loadBaseIcon();
  if (!bmp) return null;
  const size = 32;
  const cv = new OffscreenCanvas(size, size);
  const ctx = cv.getContext('2d');
  ctx.clearRect(0, 0, size, size);
  ctx.save();
  if (mode === 'paused') ctx.globalAlpha = 0.48;
  ctx.drawImage(bmp, 0, 0, size, size);
  ctx.restore();
  if (mode === 'rec' || mode === 'off') {
    const cx = size - 6.5, cy = 6.5, r = 5.2;
    ctx.beginPath();
    ctx.arc(cx, cy, r + 1.6, 0, Math.PI * 2);
    ctx.fillStyle = '#141416';
    ctx.fill();
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fillStyle = mode === 'rec' ? '#ef4444' : '#f59e0b';
    ctx.fill();
  }
  const img = ctx.getImageData(0, 0, size, size);
  iconCache.set(mode, img);
  return img;
}

function updateActionIndicator() {
  const connected = !!(ws && ws.readyState === 1);
  const cdpOn = connected && !!cdpStatus.connected;
  const paused = !!cdpStatus.paused;
  const mode = !connected ? 'off' : paused ? 'paused' : cdpOn ? 'rec' : 'off';
  const tabs = cdpStatus.tabs || 0;
  const key = `${mode}|${connected}|${cdpOn}|${tabs}`;
  if (key === lastIndicatorKey) return;
  lastIndicatorKey = key;

  const badge = mode === 'rec' ? 'REC' : mode === 'paused' ? 'OFF' : '!';
  const bgColor = mode === 'rec' ? '#dc2626' : mode === 'paused' ? '#52525b' : '#d97706';
  const title = mode === 'rec'
    ? `Browser Recall · Recording active (${tabs} ${tabs === 1 ? 'tab' : 'tabs'})`
    : mode === 'paused'
      ? 'Browser Recall · Recording paused (not saving to database)'
      : !connected
        ? 'Browser Recall · Server offline (not recording)'
        : 'Browser Recall · CDP not connected (not recording)';

  chrome.action.setBadgeText({text: badge}).catch(() => {});
  chrome.action.setBadgeBackgroundColor({color: bgColor}).catch(() => {});
  if (chrome.action.setBadgeTextColor) chrome.action.setBadgeTextColor({color: '#ffffff'}).catch(() => {});
  chrome.action.setTitle({title}).catch(() => {});
  renderStateIcon(mode).then(imageData => {
    if (imageData) chrome.action.setIcon({imageData: {32: imageData}}).catch(() => {});
  }).catch(() => {});
}

// ------------------------------------------------------------------------------------------- server WebSocket
let ws = null, wsUrl = '', pinger = null, retry = null, connectP = null;
const wsWaiters = new Set();
const notifyWsWaiters = ok => { for (const fn of [...wsWaiters]) { wsWaiters.delete(fn); fn(ok); } };
const send = m => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(m)); };
const broadcastStatus = () => {
  const connected = !!(ws && ws.readyState === 1);
  updateActionIndicator();
  if (connected || cdpStatus.connected || selectedModel) {
    chrome.storage.local.set({
      ui_status_cache: {connected, cdp: cdpStatus, selected: selectedModel, ts: Date.now()},
    }).catch(() => {});
  }
  broadcast({type: 'status', connected, paused: !!cdpStatus.paused, cdp: cdpStatus, selected: selectedModel});
};

async function connect() {
  clearTimeout(retry);
  if (ws && ws.readyState <= 1) return;
  if (connectP) return connectP;
  connectP = (async () => {
    try {
      wsUrl = (await chrome.storage.local.get('bridgeUrl')).bridgeUrl || DEFAULT_SERVER;
      if (ws && ws.readyState <= 1) return;
      const sock = ws = new WebSocket(wsUrl);
      sock.onopen = () => {
        if (ws !== sock) return;
        notifyWsWaiters(true);
        send({type: 'ping'});
        broadcastStatus();
        clearInterval(pinger);
        pinger = setInterval(() => send({type: 'ping'}), 15000);
      };
      sock.onclose = () => {
        if (ws !== sock) return;
        notifyWsWaiters(false);
        clearInterval(pinger);
        broadcastStatus();
        if (run && run.running) { run.running = false; pushEvent({kind: 'error', text: 'Lost connection to Browser Recall server.'}); pushEvent({kind: 'end'}); }
        retry = setTimeout(connect, 1500);
      };
      sock.onerror = () => {};
      sock.onmessage = ev => { if (ws === sock) onServer(JSON.parse(ev.data)); };
    } finally {
      connectP = null;
    }
  })();
  return connectP;
}

async function ensureWsOpen(timeoutMs = 3000) {
  if (ws && ws.readyState === 1) return true;
  await connect();
  if (ws && ws.readyState === 1) return true;
  return await new Promise(resolve => {
    const done = ok => { clearTimeout(t); wsWaiters.delete(done); resolve(!!ok && !!(ws && ws.readyState === 1)); };
    const t = setTimeout(() => done(!!(ws && ws.readyState === 1)), timeoutMs);
    wsWaiters.add(done);
  });
}

function onServer(m) {
  if ((m.type === 'pong' || m.type === 'cdp_status')) {
    if (m.cdp) cdpStatus = m.cdp;
    if (m.selected) selectedModel = m.selected;
    broadcastStatus();
  } else if (m.type === 'event') {
    const ev = {...m}; delete ev.type;
    if (ev.kind === 'end' && !run) {
      reconcileStaleRuns().then(() => broadcast(snapshotState())).catch(() => {});
    }
    pushEvent(ev);
  } else if (m.type === 'reply' && waiting.has(m.id)) {
    waiting.get(m.id)(m);
    waiting.delete(m.id);
  }
}

const waiting = new Map();
let reqN = 0;
function ask(msg, timeout = 60000) {
  return new Promise((resolve, reject) => {
    if (!ws || ws.readyState !== 1) return reject(new Error('server offline'));
    const id = 'p' + (++reqN);
    const t = setTimeout(() => { waiting.delete(id); reject(new Error('server did not answer')); }, timeout);
    waiting.set(id, r => { clearTimeout(t); r.ok ? resolve(r) : reject(new Error(r.error || 'failed')); });
    send({...msg, id});
  });
}

async function submitTask(text, voice, tabId, opts = {}) {
  text = (text || '').trim();
  if (!text) return;
  const fail = t => broadcast({type: 'event', ev: {kind: 'rejected', text: t, threadId: opts.threadId || null}});
  if (run && run.running) return fail('A task is already running.');
  if (!(await ensureWsOpen(3000))) return fail('Browser Recall server is offline.');
  if (run && run.running) return fail('A task is already running.');
  let tab = null;
  try {
    if (tabId != null) tab = await chrome.tabs.get(tabId);
    else { const [a] = await chrome.tabs.query({active: true, lastFocusedWindow: true}); tab = a || null; }
  } catch (_) {}
  const webTab = tab && isWeb(tab.url) ? tab : null;
  const now = Date.now();
  const tabUrl = webTab ? webTab.url : '';
  const tabTitle = webTab ? webTab.title : '';

  if (opts.followup) {
    let target = run && (!opts.threadId || run.id === opts.threadId) ? run : null;
    if (!target && opts.threadId) {
      const stored = (await chrome.storage.local.get('run:' + opts.threadId))['run:' + opts.threadId];
      if (stored) target = stored;
    }
    if (target) {
      normalizeRun(target);
      for (const t of target.turns) {
        if (t.running) {
          t.running = false;
          if (!(t.events || []).some(e => e.kind === 'end')) t.events = [...(t.events || []), {kind: 'end'}];
        }
      }
      const priorTurns = target.turns
        .map(t => ({question: t.text, answer: extractAnswer(t.events)}))
        .filter(x => x.question);
      const turn = {
        id: `${target.id}_${target.turns.length}`, text, url: tabUrl, title: tabTitle,
        voice: !!voice, t0: now, running: true, events: [],
      };
      target.turns.push(turn);
      target.events = turn.events;
      target.running = true;
      target.updatedAt = now;
      if (webTab) target.tabId = webTab.id;
      run = target;
      saveRun(true);
      broadcast(snapshotState());
      send({
        type: 'task', text, run_id: run.id, thread_id: run.id, followup: true,
        prior_turns: priorTurns, tab: webTab ? {url: webTab.url, title: webTab.title} : null,
      });
      return;
    }
  }

  const id = now.toString(36);
  const firstTurn = {id: id + '_0', text, url: tabUrl, title: tabTitle, voice: !!voice, t0: now, running: true, events: []};
  run = {
    id, tabId: webTab ? webTab.id : null, url: tabUrl, title: tabTitle, text, voice: !!voice,
    running: true, events: firstTurn.events, turns: [firstTurn], t0: now, updatedAt: now,
  };
  saveRun(true);
  broadcast(snapshotState());
  send({type: 'task', text, run_id: run.id, thread_id: run.id, followup: false, tab: webTab ? {url: webTab.url, title: webTab.title} : null});
}

// ------------------------------------------------------------------------------------------- voice (offscreen mic)
async function ensureOffscreen() {
  const has = await chrome.offscreen.hasDocument().catch(() => false);
  if (!has) await chrome.offscreen.createDocument({url: 'offscreen.html', reasons: ['USER_MEDIA'], justification: 'Speak a task'});
}
async function voiceStart(port) {
  voiceOwner = port;
  post(port, {type: 'voice', state: 'listening'});
  try { await ensureOffscreen(); await chrome.runtime.sendMessage({target: 'offscreen', type: 'start'}); }
  catch (_) { post(port, {type: 'voice', state: 'error', text: 'Voice is not available here. Type instead.'}); voiceOwner = null; }
}
function voiceStopAndKeep() { chrome.runtime.sendMessage({target: 'offscreen', type: 'stop'}).catch(() => {}); }
function voiceStop() { voiceOwner = null; chrome.runtime.sendMessage({target: 'offscreen', type: 'cancel'}).catch(() => {}); }

chrome.runtime.onMessage.addListener(m => {
  if (!m || m.from !== 'offscreen') return;
  const to = voiceOwner;
  if (!to) return;
  if (m.type === 'level' || m.type === 'interim') post(to, {type: 'voice', state: 'listening', level: m.level, text: m.text});
  else if (m.type === 'final') { voiceOwner = null; post(to, {type: 'voice', state: 'final', text: m.text || ''}); }
  else if (m.type === 'need_permission' || m.type === 'blocked') {
    voiceOwner = null;
    post(to, {type: 'voice', state: 'error', text: 'Allow the microphone in the tab that just opened, then try again.'});
    chrome.tabs.create({url: chrome.runtime.getURL('mic.html')});
  } else if (m.type === 'error') { voiceOwner = null; post(to, {type: 'voice', state: 'error', text: m.text || 'Could not hear that. Type instead.'}); }
  else if (m.type === 'audio') {
    post(to, {type: 'voice', state: 'transcribing'});
    ask({type: 'transcribe', audio: m.audio, mime: m.mime}, 60000)
      .then(r => { voiceOwner = null; post(to, {type: 'voice', state: 'final', text: r.text || ''}); })
      .catch(e => { voiceOwner = null; post(to, {type: 'voice', state: 'error', text: `Could not transcribe (${e.message}). Type instead.`}); });
  }
});

chrome.storage.local.get('ui_status_cache').then(r => {
  const c = r && r.ui_status_cache;
  if (!c) return;
  if (!cdpStatus.connected && c.cdp) cdpStatus = c.cdp;
  if (!selectedModel && c.selected) selectedModel = c.selected;
  updateActionIndicator();
}).catch(() => {});
reconcileStaleRuns().catch(() => {});
updateActionIndicator();
connect();
})();
