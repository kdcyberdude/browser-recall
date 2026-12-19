// Task & conversation details page (run.html?id=<id>): shows every turn of a conversation, full formatted answers,
// timings, comparisons, replayed requests, every tool step with output, and an inline follow-up composer.
// Updates live while a task runs. Runs are stored by background.js (run:<id>, newest 30 in `runs`).
'use strict';
const $ = s => document.querySelector(s);
const params = new URLSearchParams(location.search);
let current = params.get('id');
let currentRunRunning = false;
let pendingFollowup = null;
let reconciledFor = null;
let lastBgState = null;

const fmtS = s => {
  if (s === 0) return '0 ms';
  if (s < .0005) return '<1 ms';
  if (s < 1) return `${Math.round(s * 1000)} ms`;
  if (s < 10) return `${(Math.round(s * 10) / 10).toFixed(1)} s`;
  if (s < 60) return `${Math.round(s)} s`;
  const m = Math.floor(s / 60), rem = Math.round(s % 60);
  return rem ? `${m}m ${rem}s` : `${m}m`;
};
const cleanErr = t => {
  t = String(t || '');
  const k = Math.max(t.lastIndexOf('Error: '), t.lastIndexOf('Exception: '));
  return (k >= 0 ? t.slice(t.indexOf(': ', k) + 2) : t).trim();
};
const fmtMs = ms => (ms == null ? '' : ms < 1000 ? `${ms} ms` : fmtS(ms / 1000));
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const short = (s, n) => { s = String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
const quoted = s => { const q = /"([^"]{1,80})"/.exec(String(s || '')); return q ? q[1] : String(s || ''); };
const host = u => { try { return new URL(u).host; } catch (_) { return ''; } };

// Explicit 12-hour AM/PM formatting everywhere
const when = t => {
  if (!t) return '';
  return new Date(t).toLocaleString('en-US', {month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true});
};
const shortTime12 = t => {
  if (!t) return '';
  const d = new Date(t), now = new Date();
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  if (sameDay) return d.toLocaleTimeString('en-US', {hour: 'numeric', minute: '2-digit', hour12: true});
  return when(t);
};

function el(tag, cls, text, attrs) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  if (attrs) for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  return e;
}

function turnsOf(run) {
  if (!run) return [];
  if (Array.isArray(run.turns) && run.turns.length) return run.turns;
  return [{id: run.id + '_0', text: run.text || '', url: run.url || '', t0: run.t0, running: !!run.running, events: run.events || [], voice: !!run.voice}];
}

// Safe DOM-only markdown renderer (zero innerHTML on untrusted text)
function renderInline(parent, text) {
  const re = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*\n]+\*|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|https?:\/\/[^\s<>()]+[^\s<>().,;:!?"'])/g;
  let last = 0, match;
  while ((match = re.exec(text)) !== null) {
    if (match.index > last) parent.append(document.createTextNode(text.slice(last, match.index)));
    const tok = match[0];
    if (tok.startsWith('`') && tok.endsWith('`')) parent.append(el('code', null, tok.slice(1, -1)));
    else if (tok.startsWith('**') && tok.endsWith('**')) parent.append(el('strong', null, tok.slice(2, -2)));
    else if (tok.startsWith('*') && tok.endsWith('*')) parent.append(el('em', null, tok.slice(1, -1)));
    else if (match[2] && match[3]) parent.append(el('a', 'md-link', match[2], {href: match[3], target: '_blank', rel: 'noopener noreferrer'}));
    else if (/^https?:\/\//.test(tok)) parent.append(el('a', 'md-link', tok, {href: tok, target: '_blank', rel: 'noopener noreferrer'}));
    else parent.append(document.createTextNode(tok));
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
      const pre = el('pre', 'md-pre');
      pre.append(el('code', null, codeLines.join('\n')));
      frag.append(pre);
      continue;
    }
    const trimmed = line.trim();
    if (!trimmed) { i++; continue; }
    const heading = /^(#{1,3})\s+(.+)$/.exec(trimmed);
    if (heading) {
      const hd = el('div', 'md-h md-h' + heading[1].length);
      renderInline(hd, heading[2]);
      frag.append(hd);
      i++;
      continue;
    }
    const ordered = /^(\d+\.)\s+(.+)$/.exec(trimmed);
    if (ordered) {
      const row = el('div', 'md-li');
      row.append(el('span', 'md-num', ordered[1]));
      const body = el('span', 'md-litxt');
      renderInline(body, ordered[2]);
      row.append(body);
      frag.append(row);
      i++;
      continue;
    }
    const bullet = /^[-*•]\s+(.+)$/.exec(trimmed);
    if (bullet) {
      const row = el('div', 'md-li');
      row.append(el('span', 'md-bul', '•'));
      const body = el('span', 'md-litxt');
      renderInline(body, bullet[1]);
      row.append(body);
      frag.append(row);
      i++;
      continue;
    }
    const p = el('p', 'md-p');
    renderInline(p, trimmed);
    frag.append(p);
    i++;
  }
  return frag;
}

const TITLE = {
  recall_query: () => 'Queried recordings database',
  recall_request: a => `Sent ${(a.method || 'GET').toUpperCase()} ${a.url || ''}`,
  bash: () => 'Ran shell command',
  recall_lookup: () => 'Checked memory for a recorded request',
  recall_replay: () => 'Replayed a recorded request',
  browser_open: a => `Opened ${a.url}`,
  browser_click: a => (a.label ? `Clicked “${short(quoted(a.label), 60)}”` : 'Clicked'),
  browser_type: a => `Typed “${short(a.text, 60)}”${a.submit ? ' and pressed Enter' : ''}`,
  browser_select: a => `Chose “${short(a.value, 60)}”`,
  browser_snapshot: () => 'Read the page',
  python: () => 'Ran code',
};
function args(name, a) {
  switch (name) {
    case 'recall_query': return (a.sql || '').slice(0, 220);
    case 'recall_request': return a.body ? JSON.stringify(a.body).slice(0, 200) : '';
    case 'bash': return (a.command || '').slice(0, 220);
    case 'recall_lookup': return a.intent ? `intent: ${a.intent}` : '';
    case 'recall_replay': return `${a.card_id}  ${JSON.stringify(a.params || {})}`;
    case 'browser_click': case 'browser_type': case 'browser_select': return a.ref ? `element ${a.ref}` : '';
    case 'browser_open': case 'browser_snapshot': return '';
    default: return JSON.stringify(a).slice(0, 300);
  }
}

function prettyOutput(raw) {
  const s = String(raw || '');
  const idx = s.indexOf('response: ');
  if (idx < 0) return s;
  const head = s.slice(0, idx).trim();
  const tail = s.slice(idx + 10).trim();
  if (tail.startsWith('{') || tail.startsWith('[')) {
    try {
      const parsed = JSON.parse(tail);
      return (head ? head + '\n\n' : '') + JSON.stringify(parsed, null, 2);
    } catch (_) {}
  }
  return s;
}

function buildFetchSnippet(c, replayArgs) {
  const params = (replayArgs && replayArgs.params) || {};
  let path = c.url_pattern || '/';
  const qs = [];
  for (const p of (c.params || [])) {
    const val = params[p.name] != null ? String(params[p.name]) : `<${p.name}>`;
    if (p.source === 'path') path = path.replace(`{${p.name}}`, encodeURIComponent(val));
    else if (p.source === 'query') qs.push(`${encodeURIComponent(p.name)}=${encodeURIComponent(val)}`);
  }
  const url = `${c.origin || ''}${path}${qs.length ? (path.includes('?') ? '&' : '?') + qs.join('&') : ''}`;
  if ((c.method || 'GET').toUpperCase() === 'GET') {
    return `await fetch(${JSON.stringify(url)}, { credentials: 'include' }).then(r => r.json());`;
  }
  const bodyObj = {};
  for (const p of (c.params || [])) if (p.source === 'json' || p.source === 'form') bodyObj[p.name] = params[p.name] ?? `<${p.name}>`;
  return `await fetch(${JSON.stringify(url)}, {\n  method: ${JSON.stringify(c.method)},\n  credentials: 'include',\n  headers: { 'content-type': 'application/json' },\n  body: JSON.stringify(${JSON.stringify(bodyObj, null, 2)})\n}).then(r => r.json());`;
}

function digest(turn) {
  const d = {steps: [], byId: new Map(), answer: null, errors: [], summary: null, recalled: null, blocked: false,
             running: !!turn.running, ended: false};
  for (const ev of turn.events || []) {
    switch (ev.kind) {
      case 'thinking': if (ev.text && ev.text.trim()) d.steps.push({type: 'thought', text: ev.text.trim()}); break;
      case 'tool_call': {
        if (ev.name === 'done') break;
        const s = {type: 'tool', name: ev.name, args: ev.args || {}, ms: null, out: null, err: false,
                   cls: ev.name.startsWith('recall') ? 'recall' : ev.name.startsWith('browser') ? 'browser' : 'other'};
        d.byId.set(ev.id, s); d.steps.push(s); break;
      }
      case 'tool_result': { const s = d.byId.get(ev.id); if (s) { s.ms = ev.ms; s.out = ev.text || ''; s.err = !!ev.error; } break; }
      case 'recalled': { const s = d.byId.get(ev.id); if (s) s.recalled = true; d.recalled = ev; break; }
      case 'blocked': { const s = d.byId.get(ev.id); if (s) s.blocked = true; d.blocked = true; break; }
      case 'confirm': d.steps.push({type: 'ask', id: ev.id, text: ev.text, ok: null}); break;
      case 'confirm_done': { const a = d.steps.find(x => x.type === 'ask' && x.id === ev.id); if (a) a.ok = ev.ok; break; }
      case 'answer': d.answer = ev.text; break;
      case 'error': d.errors.push(ev.text); d.steps.push({type: 'error', text: ev.text}); break;
      case 'summary': d.summary = ev; break;
      case 'end': d.ended = true; break;
    }
  }
  if (d.ended) d.running = false;
  d.status = d.running ? 'running' : d.blocked ? 'blocked' : d.errors.length ? 'error' : d.recalled ? 'recalled' : 'done';
  return d;
}
const STATUS = {running: 'Running', blocked: 'Declined', error: 'Failed', recalled: 'From memory', done: 'Done'};

// ------------------------------------------------------------------------------------------- render
function buildStepsList(d) {
  const ol = el('ol', 'steps');
  let n = 0;
  for (const s of d.steps) {
    if (s.type === 'thought') { ol.append(el('li', 'note', s.text)); continue; }
    if (s.type === 'ask') {
      const v = s.ok == null ? 'waiting for you' : s.ok ? 'you allowed it' : 'you denied it';
      ol.append(el('li', 'note ask-row', `Asked before: ${s.text.replace(/\s*\(looks like.*$/, '')} (${v})`)); continue;
    }
    if (s.type === 'error') { ol.append(el('li', 'note errrow', s.text)); continue; }
    n++;
    const li = el('li', `step ${s.cls}${s.recalled ? ' recalled' : ''}${s.err ? ' err' : ''}${s.blocked ? ' blocked' : ''}`);
    const body = el('div');
    const title = el('div', 'title', (TITLE[s.name] || (() => s.name))(s.args));
    if (s.recalled) title.append(el('span', 'tag', 'from memory'));
    if (s.blocked) title.append(el('span', 'tag', 'declined'));
    body.append(title);
    const a = args(s.name, s.args);
    if (a) body.append(el('div', 'args', a));
    li.append(el('span', 'num', String(n)), body, el('span', 'ms', s.ms == null ? (d.running ? '…' : '') : fmtMs(s.ms)));
    if (s.out) {
      const det = el('details'), sum = el('summary', null, s.err ? 'Error output' : 'Output');
      det.append(sum, el('pre', null, prettyOutput(s.out)));
      li.append(det);
    }
    ol.append(li);
  }
  if (!n && !d.steps.length) ol.append(el('li', 'note', d.running ? 'Starting…' : 'No steps.'));
  return {ol, count: n};
}

function renderTurn(turn, idx, totalTurns) {
  const d = digest(turn);
  const sec = el('section', 'turn-block');
  const isLatest = idx === totalTurns - 1;

  const eye = el('div', 'eyebrow');
  const badge = el('span', 'badge ' + d.status);
  if (d.status === 'running') badge.append(el('i', 'spin'));
  badge.append(document.createTextNode(STATUS[d.status]));
  const metaParts = [];
  if (totalTurns > 1) metaParts.push(`Turn ${idx + 1}`);
  if (host(turn.url)) metaParts.push(host(turn.url));
  if (turn.t0) metaParts.push(when(turn.t0));
  eye.append(badge, el('span', null, metaParts.join(' · ')));
  sec.append(eye);

  sec.append(el('h1', null, turn.text || '(No prompt)'));

  const outcome = d.running ? 'Working on it…'
    : d.status === 'error' ? (/^Stopped/.test(d.errors[0]) ? 'Stopped.' : `Failed: ${cleanErr(d.errors[0])}`)
    : d.answer || 'Done.';

  const reply = el('div', 'card response');
  const ansHead = el('div', 'ans-head');
  ansHead.append(el('span', 'ans-lbl', d.running ? 'Working' : d.status === 'error' ? 'Error' : 'Answer'));
  if (!d.running && outcome) {
    const copyAns = el('button', 'copy-btn', 'Copy answer', {type: 'button'});
    copyAns.onclick = async () => {
      try {
        await navigator.clipboard.writeText(outcome);
        copyAns.textContent = '✓ Copied'; copyAns.classList.add('copied');
        setTimeout(() => { copyAns.textContent = 'Copy answer'; copyAns.classList.remove('copied'); }, 1500);
      } catch (_) {}
    };
    ansHead.append(copyAns);
  }
  reply.append(ansHead, renderMarkdown(outcome));
  sec.append(reply);

  const st = d.summary && d.summary.stats;
  if (st) {
    const stats = el('div', 'stats');
    const tile = (v, l) => { const t = el('div', 'stat'); t.append(el('b', null, v), el('span', null, l)); stats.append(t); };
    tile(fmtS(st.wall_s), 'total time');
    tile(String(st.tool_calls), plural(st.tool_calls, 'tool call').replace(/^\d+ /, ''));
    tile(String(st.browser_actions), st.browser_actions === 1 ? 'browser action' : 'browser actions');
    tile(String(st.replays), st.replays === 1 ? 'replay' : 'replays');
    if (st.model_s != null) tile(fmtS(st.model_s), 'model time');
    if (st.tokens) tile(st.tokens >= 1000 ? `${(st.tokens / 1000).toFixed(1)}k` : String(st.tokens), 'tokens');
    sec.append(stats);
  }

  const b = d.summary && d.summary.baseline;
  if (st && b) {
    sec.append(el('h2', null, b.source === 'browsing' ? 'Compared with doing it by hand' : 'Compared with the first time'));
    const card = el('div', 'card'), cmp = el('div', 'cmp');
    const row = (label, then, now, fmt) => {
      const max = Math.max(then, now) || 1;
      for (const [lbl, v, cls] of [[`${label}, then`, then, ''], [`${label}, now`, now, 'now']]) {
        const bar = el('div', 'bar ' + cls), i = el('i'); i.style.width = `${(v / max) * 100}%`; bar.append(i);
        cmp.append(el('span', 'lbl', lbl), bar, el('span', 'v', fmt(v)));
      }
    };
    row('Time', b.wall_s, st.wall_s, fmtS);
    if (b.source !== 'browsing' && b.tool_calls != null) row('Steps', b.tool_calls, st.tool_calls, String);
    card.append(cmp);
    const saved = b.wall_s - st.wall_s;
    const fewer = b.source !== 'browsing' && b.tool_calls != null ? b.tool_calls - st.tool_calls : 0;
    const time = saved ? `${fmtS(Math.abs(saved))} ${saved > 0 ? 'faster' : 'slower'}` : 'Same time';
    const steps = fewer ? ' · ' + plural(Math.abs(fewer), fewer > 0 ? 'fewer step' : 'more step') : '';
    card.append(el('div', saved > 0 ? 'win' : 'delta', time + steps +
                                 (d.summary.total_saved_s ? ` · ${fmtS(d.summary.total_saved_s)} saved in total` : '')));
    sec.append(card);
  }

  const c = d.recalled && d.recalled.card;
  if (c) {
    sec.append(el('h2', null, 'Replayed request'));
    const card = el('div', 'card'), head = el('div', 'req-head'), req = el('div', 'req');
    const mLower = String(c.method || 'GET').toLowerCase();
    req.append(el('span', `method m-${mLower}`, c.method));
    const urlSpan = el('span');
    for (const part of String(c.url_pattern || '').split(/(\{[^}]+\})/g)) {
      if (/^\{[^}]+\}$/.test(part)) urlSpan.append(el('span', 'param-seg', part));
      else urlSpan.append(document.createTextNode(part));
    }
    req.append(urlSpan);
    const replayStep = d.steps.find(x => x.type === 'tool' && x.recalled);
    const copyBtn = el('button', 'copy-btn', 'Copy fetch()', {type: 'button'});
    copyBtn.onclick = async () => {
      try {
        await navigator.clipboard.writeText(buildFetchSnippet(c, replayStep && replayStep.args));
        copyBtn.textContent = '✓ Copied'; copyBtn.classList.add('copied');
        setTimeout(() => { copyBtn.textContent = 'Copy fetch()'; copyBtn.classList.remove('copied'); }, 1600);
      } catch (_) {}
    };
    head.append(req, copyBtn);
    card.append(head);
    if (c.params && c.params.length) {
      const chips = el('div', 'chips');
      for (const p of c.params) { const ch = el('span', 'chip', p.name); ch.append(el('em', null, ` · ${p.source}`)); chips.append(ch); }
      card.append(chips);
    }
    const kv = el('dl', 'kv');
    const add = (k, v) => { if (v) kv.append(el('dt', null, k), el('dd', null, v)); };
    const src = d.recalled.baseline && d.recalled.baseline.source === 'browsing' ? 'what you did by hand while browsing' : 'the first time this task ran';
    add('Recorded from', src);
    add('Site', c.origin);
    add('Body', c.body_type);
    add('CSRF token', c.csrf ? 'read fresh from the page' : 'none needed');
    add('Success check', c.success ? JSON.stringify(c.success) : '');
    add('Card', c.id);
    card.append(kv);
    sec.append(card);
  }

  const {ol, count} = buildStepsList(d);
  if (totalTurns > 1 && !isLatest) {
    const fold = el('details', 'steps-fold');
    fold.append(el('summary', null, `Show ${plural(count, 'step')}`), ol);
    sec.append(fold);
  } else {
    sec.append(el('h2', null, d.running ? 'Steps so far' : 'Steps'), ol);
  }

  if (d.summary && d.summary.cards_added) {
    sec.append(el('p', 'ask', `Learned ${plural(d.summary.cards_added, 'request')} from this task: next time it can be replayed.`));
  }
  return sec;
}

function isRunRunning(run) {
  if (!run || !run.running) return false;
  const turns = turnsOf(run);
  const latest = turns[turns.length - 1];
  return latest ? digest(latest).running : false;
}

function setFollowupError(msg) {
  const errEl = $('#followup-err');
  if (!errEl) return;
  errEl.textContent = msg || '';
  errEl.hidden = !msg;
}

function clearPendingFollowup() {
  if (!pendingFollowup) return;
  clearTimeout(pendingFollowup.timer);
  pendingFollowup = null;
}

function renderRun(run) {
  const main = $('#main');
  const turns = turnsOf(run);
  const running = isRunRunning(run);
  const prevTurnCount = main.querySelectorAll('section.turn-block').length;
  currentRunRunning = running;
  if (pendingFollowup && (running || turns.length > pendingFollowup.prevTurns)) {
    clearPendingFollowup();
    setFollowupError('');
  }
  document.title = `${short(run.text, 50)} · Browser Recall`;

  const frag = document.createDocumentFragment();
  turns.forEach((t, idx) => frag.append(renderTurn(t, idx, turns.length)));

  const open = [...main.querySelectorAll('details')].map(x => x.open);
  main.replaceChildren(frag);
  main.querySelectorAll('details').forEach((x, i) => { if (open[i]) x.open = true; });

  updateFollowupBar(true, currentRunRunning);
  if (turns.length > prevTurnCount && prevTurnCount > 0) {
    requestAnimationFrame(() => { main.scrollTop = main.scrollHeight; });
  }
  maybeReconcileStale();
}

function updateFollowupBar(visible, running) {
  const form = $('#followup-form');
  const inp = $('#followup-input');
  const btn = $('#followup-btn');
  form.hidden = !visible;
  if (!visible) return;
  const sending = !!pendingFollowup && !running;
  inp.disabled = running || sending;
  inp.placeholder = sending ? 'Sending follow-up…'
    : running ? 'Wait for the current answer to finish…'
    : 'Ask a follow-up question in this conversation…';
  btn.classList.toggle('stop', running);
  btn.textContent = running ? 'Stop' : sending ? 'Sending…' : 'Ask follow-up';
  btn.disabled = sending || (!running && !inp.value.trim());
}

function maybeReconcileStale() {
  if (!current || !currentRunRunning || !lastBgState) return;
  const bgRun = lastBgState.run;
  const bgRunningCurrent = !!(bgRun && bgRun.id === current && isRunRunning(bgRun));
  if (!bgRunningCurrent && reconciledFor !== current) {
    reconciledFor = current;
    sendBg({type: 'reconcile', threadId: current});
  }
}

async function renderHistory() {
  const ids = (await chrome.storage.local.get('runs')).runs || [];
  const docs = await chrome.storage.local.get(ids.map(i => 'run:' + i));
  const nav = $('#history');
  nav.replaceChildren(...ids.map(id => docs['run:' + id]).filter(Boolean).map(r => {
    const turns = turnsOf(r);
    const latest = turns[turns.length - 1];
    const d = digest({...latest, running: isRunRunning(r)});
    const a = el('a', null, null, {href: `run.html?id=${encodeURIComponent(r.id)}`});
    if (r.id === current) a.setAttribute('aria-current', 'page');
    const bits = [];
    if (turns.length > 1) bits.push(`${turns.length} turns`);
    bits.push(shortTime12(r.updatedAt || latest.t0 || r.t0));
    if (d.summary && d.summary.stats) bits.push(fmtS(d.summary.stats.wall_s));
    a.append(el('span', 'dot ' + d.status), el('span', 't', r.text), el('span', 's', bits.join(' · ')));
    a.onclick = e => {
      e.preventDefault();
      current = r.id;
      reconciledFor = null;
      clearPendingFollowup();
      setFollowupError('');
      history.replaceState(null, '', a.href);
      load();
    };
    return a;
  }));
  return ids;
}

async function load() {
  const ids = await renderHistory();
  if (!current) current = ids[0];
  const run = current && (await chrome.storage.local.get('run:' + current))['run:' + current];
  if (!run) {
    const e = el('div', 'empty');
    e.append(document.createTextNode('No tasks yet. Press '), el('kbd', null, '⇧⌘K'), document.createTextNode(' on any page.'));
    $('#main').replaceChildren(e);
    updateFollowupBar(false, false);
    return;
  }
  renderRun(run);
}

// Connect a `ui` port so users can send follow-up questions and toggle recording directly from the Tasks page!
let port = null, recConnected = false, recCdp = {};
function renderTopRec() {
  const btn = $('#top-rec-btn');
  if (!btn) return;
  btn.hidden = false;
  btn.disabled = !recConnected;
  if (!recConnected) {
    btn.className = 'rec-pill off';
    btn.lastElementChild.textContent = 'Offline';
    btn.title = 'Browser Recall server is offline';
  } else if (recCdp.paused) {
    btn.className = 'rec-pill paused';
    btn.lastElementChild.textContent = 'Paused · Enable';
    btn.title = 'Recording is disabled (no DB writes) — click to enable';
  } else if (recCdp.connected) {
    btn.className = 'rec-pill recording';
    btn.lastElementChild.textContent = 'Recording · Stop';
    btn.title = `Recording active (${recCdp.tabs || 0} tabs) — click to stop`;
  } else {
    btn.className = 'rec-pill off';
    btn.lastElementChild.textContent = 'No CDP';
    btn.title = 'CDP is not connected — open Settings to reconnect';
  }
}
function failPendingFollowup(msg) {
  if (!pendingFollowup) return;
  const text = pendingFollowup.text;
  clearPendingFollowup();
  const inp = $('#followup-input');
  if (inp && !inp.value.trim()) inp.value = text;
  setFollowupError(msg || 'Could not send follow-up.');
  updateFollowupBar(true, currentRunRunning);
  if (inp && !inp.disabled) inp.focus();
}

function ensurePort() {
  if (port) return port;
  port = chrome.runtime.connect({name: 'ui'});
  port.onMessage.addListener(m => {
    if (!m) return;
    if (m.type === 'state' || m.type === 'status') {
      recConnected = !!m.connected;
      if (m.cdp) recCdp = m.cdp;
      renderTopRec();
    }
    if (m.type === 'state') {
      lastBgState = m;
      if (m.run && current && m.run.id === current) {
        renderRun(m.run);
      } else {
        maybeReconcileStale();
      }
    } else if (m.type === 'event' && m.ev && m.ev.kind === 'rejected') {
      if (!m.ev.threadId || m.ev.threadId === current) {
        failPendingFollowup(m.ev.text || 'Could not send follow-up.');
      }
    }
  });
  port.onDisconnect.addListener(() => {
    port = null;
    recConnected = false;
    renderTopRec();
    if (pendingFollowup) failPendingFollowup('Lost connection to extension worker. Try again.');
  });
  port.postMessage({type: 'hello'});
  return port;
}
function sendBg(msg) { ensurePort().postMessage(msg); }

$('#top-rec-btn').addEventListener('click', () => {
  if (!recConnected) return;
  if (!recCdp.paused && !recCdp.connected) { location.href = 'options.html'; return; }
  const nextPaused = !recCdp.paused;
  recCdp = {...recCdp, paused: nextPaused};
  renderTopRec();
  sendBg({type: 'pause', paused: nextPaused});
});

$('#followup-input').addEventListener('input', () => {
  setFollowupError('');
  if (!currentRunRunning && !pendingFollowup) $('#followup-btn').disabled = !$('#followup-input').value.trim();
});
$('#followup-form').addEventListener('submit', e => {
  e.preventDefault();
  if (currentRunRunning) { sendBg({type: 'stop', threadId: current}); return; }
  if (pendingFollowup) return;
  const text = $('#followup-input').value.trim();
  if (!text || !current) return;
  const prevTurns = $('#main').querySelectorAll('section.turn-block').length;
  $('#followup-input').value = '';
  setFollowupError('');
  pendingFollowup = {
    text,
    prevTurns,
    timer: setTimeout(() => failPendingFollowup('Browser Recall server did not respond. Check that the server is running and try again.'), 5000),
  };
  updateFollowupBar(true, false);
  sendBg({type: 'followup', text, threadId: current, voice: false});
});

chrome.storage.onChanged.addListener((ch, area) => {
  if (area !== 'local') return;
  if (!current && ch.runs && ch.runs.newValue && ch.runs.newValue.length) { load(); return; }
  if (current && ch['run:' + current] && ch['run:' + current].newValue) renderRun(ch['run:' + current].newValue);
  if (ch.runs || Object.keys(ch).some(k => k.startsWith('run:'))) renderHistory();
});
chrome.storage.local.get('ui_status_cache').then(r => {
  const c = r && r.ui_status_cache;
  if (!c) return;
  recConnected = !!c.connected;
  if (c.cdp) recCdp = c.cdp;
  renderTopRec();
}).catch(() => {});
ensurePort();
load();
