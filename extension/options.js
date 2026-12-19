'use strict';
const $ = s => document.querySelector(s);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const bridge = (req, timeout) => chrome.runtime.sendMessage({type: 'bridge_req', req, timeout}).catch(e => ({ok: false, error: e.message}));
const fmtBytes = n => { n = Number(n || 0); return n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(2)} MB`; };

let wasConnected = null, wasCdpConnected = null;
let curPaused = false, curConnected = false, curCdp = {};

function applyStatusUI(r, url) {
  if (url && document.activeElement !== $('#bridge-url')) $('#bridge-url').value = url;
  const connected = !!(r && r.connected);
  curConnected = connected;
  $('#status').className = 'status ' + (connected ? 'on' : 'off');
  $('#status').textContent = connected ? '● connected' : '● offline';

  const cdp = (r && r.cdp) || {};
  curCdp = cdp;
  const cdpOn = connected && !!cdp.connected;
  const paused = !!cdp.paused;
  curPaused = paused;

  if (!connected) {
    $('#cdp-status').className = 'status off';
    $('#cdp-status').textContent = '● Server offline';
  } else if (paused) {
    $('#cdp-status').className = 'status paused';
    $('#cdp-status').textContent = cdp.connected
      ? `○ Paused · ${cdp.browser || 'CDP'} (${cdp.tabs || 0} tabs)`
      : '○ Recording paused';
  } else if (cdpOn) {
    $('#cdp-status').className = 'status rec';
    $('#cdp-status').textContent = `● Recording · ${cdp.browser || 'CDP'} (${cdp.tabs || 0} tabs)`;
  } else {
    $('#cdp-status').className = 'status off';
    $('#cdp-status').textContent = '● CDP not connected';
  }

  $('#cdp-hint').textContent = !connected
    ? 'Start the Recall Server first (run `browser-recall start`; it also starts by itself at login) to connect to Brave/Chrome CDP.'
    : paused
      ? 'Recording is disabled — no browsing activity, requests, or cookies are being written to the database.'
      : cdpOn
        ? 'Recording all active tabs automatically to your local SQLite database.'
        : (cdp.hint || 'Enable remote debugging at brave://inspect/#remote-debugging or chrome://inspect/#remote-debugging, then click Reconnect.');

  const recBtn = $('#rec-toggle');
  recBtn.disabled = !connected;
  if (paused) {
    recBtn.className = 'rec-action enable';
    recBtn.textContent = '● Enable Recording';
    recBtn.title = 'Resume saving browsing activity to the database';
  } else {
    recBtn.className = 'rec-action stop';
    recBtn.textContent = '■ Stop Recording';
    recBtn.title = 'Pause recording so no database entries are written';
  }

  const topBtn = $('#top-rec-btn');
  topBtn.hidden = false;
  topBtn.disabled = !connected;
  if (!connected) {
    topBtn.className = 'rec-pill off';
    topBtn.lastElementChild.textContent = 'Offline';
    topBtn.title = 'Browser Recall server is offline';
  } else if (paused) {
    topBtn.className = 'rec-pill paused';
    topBtn.lastElementChild.textContent = 'Paused · Enable';
    topBtn.title = 'Recording is disabled — click to enable';
  } else if (cdpOn) {
    topBtn.className = 'rec-pill recording';
    topBtn.lastElementChild.textContent = 'Recording · Stop';
    topBtn.title = `Recording active (${cdp.tabs || 0} tabs) — click to stop`;
  } else {
    topBtn.className = 'rec-pill off';
    topBtn.lastElementChild.textContent = 'No CDP';
    topBtn.title = 'CDP is not connected — not recording';
  }

  $('#cdp-reconnect').disabled = !connected;
  $('#rec-incognito').checked = !!cdp.record_incognito;
  $('#rec-incognito').disabled = !connected || paused;

  if (r && r.selected && !catalog) {
    $('#models-current').textContent = `${r.selected.provider} · ${r.selected.model}`;
  }
  return {connected, cdpOn};
}

async function toggleRecording() {
  if (!curConnected) return;
  const nextPaused = !curPaused;
  // Optimistic immediate UI update
  applyStatusUI({connected: curConnected, cdp: {...curCdp, paused: nextPaused}});
  const r = await bridge({type: 'pause', paused: nextPaused});
  if (r && r.ok && r.cdp) applyStatusUI({connected: true, cdp: r.cdp});
  else await renderStatus();
}

async function renderStatus() {
  const [r, stored] = await Promise.all([
    chrome.runtime.sendMessage({type: 'bridge_status'}).catch(() => null),
    chrome.storage.local.get('bridgeUrl').catch(() => ({})),
  ]);
  const url = (stored && stored.bridgeUrl) || 'ws://127.0.0.1:8765/ws';
  const {connected, cdpOn} = applyStatusUI(r, url);

  if (connected && wasConnected === false) {
    loadModels();
    loadDb();
  } else if (cdpOn && wasCdpConnected === false) {
    loadDb();
  }
  wasConnected = connected;
  wasCdpConnected = cdpOn;
}

$('#rec-toggle').onclick = toggleRecording;
$('#top-rec-btn').onclick = toggleRecording;

$('#bridge-url').addEventListener('change', async e => {
  await chrome.storage.local.set({bridgeUrl: e.target.value.trim()});
  setTimeout(() => { renderStatus(); loadModels(); loadDb(); }, 800);
});
$('#cdp-reconnect').onclick = async () => {
  $('#cdp-reconnect').textContent = 'Reconnecting…';
  $('#cdp-reconnect').disabled = true;
  const r = await bridge({type: 'cdp_reconnect'});
  $('#cdp-reconnect').textContent = 'Reconnect CDP';
  $('#cdp-reconnect').disabled = false;
  if (!r || !r.ok) $('#cdp-hint').textContent = (r && r.error) || 'Could not reach Browser Recall server.';
  renderStatus();
  loadDb();
};
$('#rec-incognito').onchange = async () => {
  await bridge({type: 'set_incognito', enabled: $('#rec-incognito').checked});
  renderStatus();
};
$('#open-history').onclick = () => { location.href = 'history.html'; };
$('#clear-db').onclick = async () => {
  if (!confirm('Delete ALL captured requests, events, pages, and cookies from capture.db?')) return;
  await bridge({type: 'history_clear'});
  await chrome.storage.local.remove(
    Object.keys(await chrome.storage.local.get(null))
      .filter(k => k.startsWith('run:') || k === 'runs' || k === 'history_cache' || k === 'db_stats_cache'),
  );
  loadDb();
};
$('#shortcuts').onclick = e => { e.preventDefault(); chrome.tabs.create({url: 'chrome://extensions/shortcuts'}); };
chrome.commands.getAll().then(cs => {
  const c = cs.find(c => c.name === 'toggle-overlay');
  if (c && c.shortcut) $('#key').textContent = c.shortcut;
}).catch(() => {});

function renderDbStats(st) {
  if (!st) return;
  $('#db-info').textContent = `${st.hosts} sites · ${st.requests} requests · ${st.events} events · ${st.pages} pages · ${st.cookies} cookies (${fmtBytes(st.bytes)}) — ${st.path}`;
}

async function loadDb() {
  const r = await bridge({type: 'history_domains'});
  if (!r || !r.ok || !r.stats) {
    if (!$('#db-info').textContent) $('#db-info').textContent = 'Server offline.';
    return;
  }
  renderDbStats(r.stats);
  chrome.storage.local.set({db_stats_cache: r.stats}).catch(() => {});
}

// ------------------------------------------------------------------------------------------- models
let catalog = null, polling = null;

function updateModelsSummary() {
  if (!catalog || !catalog.selected) return;
  const sel = catalog.selected;
  const prov = (catalog.providers || []).find(p => p.id === sel.provider);
  const mod = prov && (prov.models || []).find(m => m.id === sel.model);
  const provName = prov ? prov.name : sel.provider;
  const modName = mod ? mod.name : sel.model;
  $('#models-current').textContent = `${provName} · ${modName}`;
  const b = $('#models-current-badge');
  if (prov) {
    b.hidden = false;
    b.className = 'badge' + (prov.connected ? ' ok' : '');
    b.textContent = prov.connected ? (prov.login ? 'Signed in' : 'Ready') : 'Not connected';
  } else {
    b.hidden = true;
  }
}

async function loadModels() {
  const r = await bridge({type: 'models'}, 25000);
  const box = $('#provs');
  if (!r || !r.ok) {
    if (!catalog) {
      $('#models-current').textContent = 'Server offline';
      $('#models-current-badge').hidden = true;
      box.replaceChildren(el('p', 'muted', 'Start the Browser Recall server to manage models.'));
    }
    return;
  }
  catalog = r;
  chrome.storage.local.set({models_cache: {providers: r.providers, selected: r.selected}}).catch(() => {});
  updateModelsSummary();
  drawModels();
}
function drawModels() {
  const sel = catalog.selected, cards = [];
  for (const p of catalog.providers) {
    const isDef = sel.provider === p.id;
    const card = el('div', 'prov' + (isDef ? ' default' : ''));
    const top = el('div', 'top'), who = el('div', 'grow');
    who.append(el('div', 'name', p.name), el('div', 'sub', p.subtitle));
    top.append(who);
    if (isDef) top.append(el('span', 'badge def', 'Default'));
    top.append(el('span', 'badge' + (p.connected ? ' ok' : ''), p.connected ? (p.login ? 'Signed in' : 'Ready') : 'Not connected'));
    card.append(top);
    const body = el('div', 'body');
    if (p.login) {
      if (!p.connected) {
        const b = el('button', 'primary', 'Sign in…'); b.style.alignSelf = 'flex-start';
        b.onclick = async () => {
          b.disabled = true; b.textContent = 'Waiting for sign-in…';
          const r = await bridge({type: 'login', provider: p.id});
          if (!r.ok) { b.disabled = false; b.textContent = 'Sign in…'; body.append(el('p', 'hint-line', r.error)); return; }
          clearInterval(polling); let n = 0;
          polling = setInterval(async () => {
            if (++n > 60) return clearInterval(polling);
            const s = await bridge({type: 'models'}, 25000);
            if (s.ok && s.providers.find(x => x.id === p.id).connected) { clearInterval(polling); catalog = s; updateModelsSummary(); drawModels(); }
          }, 3000);
        };
        body.append(b, el('p', 'hint-line', p.id === 'codex'
          ? 'Uses your ChatGPT account through the official Codex CLI.'
          : 'Uses your Antigravity account through the official agy CLI.'));
      } else {
        body.append(modelLine(p, isDef, sel));
        const o = el('button', 'quiet', 'Sign out'); o.style.alignSelf = 'flex-start';
        o.onclick = async () => { await bridge({type: 'logout', provider: p.id}); loadModels(); };
        body.append(o);
      }
    } else {
      const url = el('input'); url.placeholder = 'Base URL'; url.value = p.base_url || ''; url.spellcheck = false;
      body.append(url);
      let key = null;
      if (p.needs_key) {
        key = el('input'); key.type = 'password';
        key.placeholder = p.key_source === 'env'
          ? 'Using API key from .env (enter one to override)'
          : p.has_key
            ? 'API key saved (enter a new one to replace)'
            : 'API key';
        key.autocomplete = 'off'; body.append(key);
      }
      body.append(modelLine(p, isDef, sel, true));
      const saveRow = el('div', 'line');
      const save = el('button', null, 'Save');
      const errNote = el('span', 'hint-line');
      save.onclick = async () => {
        const m = body.querySelector('input.model');
        errNote.textContent = '';
        const r = await bridge({type: 'save_endpoint', provider: p.id, base_url: url.value, api_key: key ? key.value : undefined, model: m ? m.value : undefined});
        if (!r || !r.ok) { errNote.textContent = (r && r.error) || 'Could not save.'; return; }
        save.textContent = 'Saved'; setTimeout(loadModels, 500);
      };
      saveRow.append(save, errNote);
      body.append(saveRow);
    }
    card.append(body); cards.push(card);
  }
  $('#provs').replaceChildren(...cards);
}
function modelLine(p, isDef, sel, free) {
  const line = el('div', 'line');
  let field;
  if (free) {
    field = el('input', 'model'); field.placeholder = 'Model name'; field.spellcheck = false;
    field.value = isDef ? sel.model : ((p.models[0] || {}).id || '');
    const dl = el('datalist'); dl.id = 'dl-' + p.id;
    for (const m of p.models) { const o = el('option'); o.value = m.id; dl.append(o); }
    field.setAttribute('list', dl.id); line.append(field, dl);
  } else {
    field = el('select');
    for (const m of p.models) { const o = el('option', null, m.name); o.value = m.id; field.append(o); }
    field.value = isDef ? sel.model : (p.models[0] || {}).id;
    line.append(field);
  }
  const use = el('button', isDef ? 'quiet' : 'primary', isDef ? 'Default' : 'Use as default');
  use.disabled = isDef && field.value === sel.model;
  field.addEventListener('input', () => { use.disabled = false; use.className = 'primary'; use.textContent = 'Use as default'; });
  use.onclick = async () => {
    if (!field.value) return;
    await bridge({type: 'select_model', provider: p.id, model: field.value});
    const name = (p.models.find(m => m.id === field.value) || {}).name || field.value;
    await chrome.storage.local.set({model_sel: {provider: p.id, model: field.value, name}});
    loadModels();
  };
  line.append(use);
  return line;
}

// Instant cache-first hydrate, then live async background refresh!
async function init() {
  const cached = await chrome.storage.local.get(['ui_status_cache', 'models_cache', 'db_stats_cache', 'bridgeUrl']).catch(() => ({}));
  const url = (cached && cached.bridgeUrl) || 'ws://127.0.0.1:8765/ws';
  if (cached && cached.ui_status_cache) applyStatusUI(cached.ui_status_cache, url);
  else $('#bridge-url').value = url;
  if (cached && cached.db_stats_cache) renderDbStats(cached.db_stats_cache);
  if (cached && cached.models_cache) {
    catalog = cached.models_cache;
    updateModelsSummary();
    drawModels();
  }
  // Fire live refreshes asynchronously in parallel
  renderStatus();
  loadDb();
  loadModels();
  setInterval(renderStatus, 2500);
}
init();
if (location.hash === '#models') {
  $('#models-details').open = true;
  setTimeout(() => $('#models').scrollIntoView(), 50);
}
