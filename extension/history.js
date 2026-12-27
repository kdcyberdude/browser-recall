'use strict';
const $ = s => document.querySelector(s);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const bridge = (req, timeout = 15000) => chrome.runtime.sendMessage({type: 'bridge_req', req, timeout}).catch(e => ({ok: false, error: e.message}));

const fmtBytes = n => {
  n = Number(n || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1048576).toFixed(2)} MB`;
};

// Always use 12-hour AM/PM format regardless of OS locale.
const clock12 = t => {
  if (!t) return '—';
  return new Date(t * 1000).toLocaleTimeString('en-US', {hour: 'numeric', minute: '2-digit', second: '2-digit', hour12: true});
};
const shortTime12 = t => {
  if (!t) return '';
  const d = new Date(t * 1000), now = new Date();
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  if (sameDay) return d.toLocaleTimeString('en-US', {hour: 'numeric', minute: '2-digit', hour12: true});
  return d.toLocaleString('en-US', {month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true});
};
const fullDateTime12 = t => {
  if (!t) return '—';
  return new Date(t * 1000).toLocaleString('en-US', {
    month: 'short', day: 'numeric', year: 'numeric',
    hour: 'numeric', minute: '2-digit', second: '2-digit', hour12: true,
  });
};
const dayKey = t => {
  const d = new Date((t || 0) * 1000);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
};
const dayLabel = t => {
  const d = new Date((t || 0) * 1000);
  const now = new Date();
  const startOfDay = x => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diffDays = Math.round((startOfDay(now) - startOfDay(d)) / 86400000);
  const formatted = d.toLocaleDateString('en-US', {weekday: 'short', month: 'short', day: 'numeric'});
  if (diffDays === 0) return `Today · ${formatted}`;
  if (diffDays === 1) return `Yesterday · ${formatted}`;
  if (d.getFullYear() !== now.getFullYear()) return `${formatted}, ${d.getFullYear()}`;
  return formatted;
};
const fmtGap = sec => {
  const m = Math.round(sec / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60), rem = m % 60;
  return rem ? `${h}h ${rem}m` : `${h}h`;
};

const pathOf = u => { try { const x = new URL(u); return x.pathname + x.search; } catch (_) { return u || ''; } };
const hostOf = u => { try { return new URL(u).host; } catch (_) { return ''; } };
const statusCls = s => (s >= 200 && s < 300 ? 'st-ok' : s >= 400 ? 'st-red' : 'st-mid');
const shortType = r => {
  const ct = String(r.resp_type || '').split(';')[0].trim().toLowerCase();
  if (!ct) return r.kind || '—';
  if (ct.includes('json')) return 'json';
  if (ct.includes('html')) return 'html';
  if (ct.includes('mpegurl') || ct.includes('dash')) return 'hls';
  if (ct.startsWith('video/')) return ct.slice(6);
  if (ct.startsWith('audio/')) return ct.slice(6);
  if (ct.includes('vtt')) return 'vtt';
  if (ct.includes('xml')) return 'xml';
  if (ct.includes('text/plain')) return 'text';
  if (ct.includes('yt-ump')) return 'yt-ump';
  return ct.split('/').pop() || r.kind || '—';
};

// Consistent subtle dot color per host so cross-site sequences are visually scannable.
const PALETTE = ['#0a84ff', '#30b350', '#ff9f0a', '#af52de', '#ff375f', '#5ac8fa', '#ff6b35', '#34c759', '#5856d6', '#00b4d8'];
function hostColor(h) {
  let hash = 0;
  const s = String(h || '');
  for (let i = 0; i < s.length; i++) hash = ((hash << 5) - hash + s.charCodeAt(i)) | 0;
  return PALETTE[Math.abs(hash) % PALETTE.length];
}

const TIMELINE_CHIPS = [
  ['all', 'All'],
  ['requests', 'Requests'],
  ['actions', 'Actions'],
  ['pages', 'Pages'],
  ['json', 'JSON'],
  ['write', 'Writes'],
  ['error', 'Errors'],
  ['agent', 'Agent'],
];
const REQUEST_CHIPS = [
  ['all', 'All'],
  ['json', 'JSON'],
  ['html', 'HTML'],
  ['write', 'Writes'],
  ['error', 'Errors'],
  ['agent', 'Agent'],
];

const PAGE_SIZE = 50;

const state = {
  domains: [], stats: null, cdp: null, connected: false,
  host: null,                   // null = All Activity (chronological across all sites)
  range: 'all',                 // all | 15m | 1h | today | 24h | 7d
  order: 'desc',                // desc (newest first) | asc (oldest first)
  tab: 'timeline',              // timeline | requests | cookies
  filter: 'all',
  requests: [], events: [], cookies: [],
  reqOffset: 0, eventOffset: 0,
  hasMoreReq: false, hasMoreEv: false, loadingMore: false,
  reqId: null, reqDetail: null, inspTab: 'response', respSearch: '',
};

let offlineRetry = null;

function rangeSince(range) {
  const now = Date.now() / 1000;
  if (range === '15m') return now - 900;
  if (range === '1h') return now - 3600;
  if (range === 'today') {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    return d.getTime() / 1000;
  }
  if (range === '24h') return now - 86400;
  if (range === '7d') return now - 7 * 86400;
  return 0;
}

const RANGE_LABEL = {
  all: 'All time', '15m': 'Last 15 min', '1h': 'Last hour',
  today: 'Today', '24h': 'Last 24 hours', '7d': 'Last 7 days',
};

async function fetchTimelineFallback(host, hostSearch, search, since) {
  const domRes = await bridge({type: 'history_domains', search: hostSearch}, 8000);
  if (!domRes || !domRes.ok) return domRes;
  const domains = domRes.domains || [];
  const targets = host ? [host] : domains.slice(0, 12).map(d => d.host);
  const details = await Promise.all(
    targets.map(h => bridge({type: 'history_domain_detail', host: h, search, limit: 80, event_limit: 80}, 8000)
      .then(d => ({host: h, d}))),
  );
  const requests = [], events = [], cookies = [];
  const seenCk = new Set();
  for (const {host: h, d} of details) {
    if (!d || !d.ok) continue;
    for (const r of d.requests || []) {
      if (since && (r.last_t || r.t || 0) < since) continue;
      requests.push(r.host ? r : {...r, host: h});
    }
    for (const ev of d.events || []) {
      if (since && (ev.t || 0) < since) continue;
      events.push(ev.host ? ev : {...ev, host: h});
    }
    for (const ck of d.cookies || []) {
      const k = `${ck.domain}|${ck.name}|${ck.path}`;
      if (!seenCk.has(k)) { seenCk.add(k); cookies.push(ck); }
    }
  }
  return {ok: true, stats: domRes.stats, domains, requests, events, cookies, cdp: domRes.cdp};
}

let timelineUnsupported = false;

function renderRecPill() {
  const btn = $('#top-rec-btn');
  if (!btn) return;
  const cdp = state.cdp || {};
  btn.hidden = false;
  btn.disabled = !state.connected;
  if (!state.connected) {
    btn.className = 'rec-pill off';
    btn.lastElementChild.textContent = 'Offline';
    btn.title = 'Browser Recall server is offline';
  } else if (cdp.paused) {
    btn.className = 'rec-pill paused';
    btn.lastElementChild.textContent = 'Paused · Enable';
    btn.title = 'Recording is disabled (no DB writes) — click to enable';
  } else if (cdp.connected) {
    btn.className = 'rec-pill recording';
    btn.lastElementChild.textContent = 'Recording · Stop';
    btn.title = `Recording active (${cdp.tabs || 0} tabs) — click to stop`;
  } else {
    btn.className = 'rec-pill off';
    btn.lastElementChild.textContent = 'No CDP';
    btn.title = 'CDP is not connected — open Settings to reconnect';
  }
}

let hasRenderedData = false;
let loadSeq = 0;

function applyHistoryPayload(r, {fromCache = false} = {}) {
  if (r.cdp) state.cdp = r.cdp;
  if (!fromCache) state.connected = true;
  renderRecPill();
  if (r.stats) {
    state.stats = r.stats;
    const st = r.stats;
    $('#db-stats').hidden = false;
    $('#db-stats').textContent = `${st.hosts} sites · ${st.requests} reqs · ${st.events} actions · ${fmtBytes(st.bytes)}`;
    $('#db-stats').title = st.path || '';
    $('#all-sub').textContent = `${st.requests} reqs · ${st.events} actions`;
  }
  state.domains = r.domains || [];
  state.requests = r.requests || [];
  state.events = r.events || [];
  state.cookies = r.cookies || [];
  state.reqOffset = state.requests.length;
  state.eventOffset = state.events.length;
  state.hasMoreReq = !!r.has_more_requests;
  state.hasMoreEv = !!r.has_more_events;
  state.loadingMore = false;

  const latestT = Math.max(
    ...state.domains.map(d => d.last_t || 0),
    ...state.requests.map(x => x.last_t || x.t || 0),
    ...state.events.map(x => x.t || 0),
    0,
  );
  $('#all-time').textContent = latestT ? shortTime12(latestT) : '';

  renderSidebar();

  const st = state.stats || {};
  const totalDb = (st.requests || 0) + (st.events || 0) + (st.cookies || 0);
  const search = $('#req-search').value.trim();
  if (!totalDb && !state.host && !search) {
    $('#detail-view').hidden = true;
    $('#empty-state').hidden = false;
    $('#empty-msg').textContent = 'No browsing traffic captured yet. Browse any website with the server running, then click Refresh.';
    return;
  }
  hasRenderedData = true;
  $('#empty-state').hidden = true;
  $('#detail-view').hidden = false;
  renderMain();
}

function saveHistoryCache(r) {
  if (!r || !r.ok) return;
  try {
    chrome.storage.local.set({
      history_cache: {
        stats: r.stats,
        cdp: r.cdp,
        domains: (r.domains || []).slice(0, 80),
        requests: (r.requests || []).slice(0, PAGE_SIZE),
        events: (r.events || []).slice(0, PAGE_SIZE),
        cookies: (r.cookies || []).slice(0, 100),
        has_more_requests: !!r.has_more_requests,
        has_more_events: !!r.has_more_events,
        ts: Date.now(),
      },
    }).catch(() => {});
  } catch (_) {}
}

async function loadData({manual = false} = {}) {
  const seq = ++loadSeq;
  const hostSearch = $('#host-search').value.trim();
  const search = $('#req-search').value.trim();
  const since = rangeSince(state.range);
  if (manual) { $('#refresh').textContent = 'Refreshing…'; }
  else if (hasRenderedData) { $('#refresh').textContent = 'Updating…'; }
  let r;
  if (timelineUnsupported) {
    r = await fetchTimelineFallback(state.host || '', hostSearch, search, since);
  } else {
    r = await bridge({
      type: 'history_timeline',
      host: state.host || '',
      host_search: hostSearch,
      search,
      since,
      order: state.order,
      limit: PAGE_SIZE,
      req_offset: 0,
      event_limit: PAGE_SIZE,
      event_offset: 0,
      include_meta: true,
    }, 20000);
    if (!r || !r.ok) {
      const err = String((r && r.error) || '');
      if (err.includes('unsupported message type')) {
        const fb = await fetchTimelineFallback(state.host || '', hostSearch, search, since);
        if (fb && fb.ok) { timelineUnsupported = true; r = fb; }
      }
    }
  }
  $('#refresh').textContent = 'Refresh';
  if (seq !== loadSeq) return;
  if (!r || !r.ok) {
    state.connected = false;
    state.cdp = null;
    renderRecPill();
    $('#db-stats').hidden = false;
    $('#db-stats').textContent = 'Server offline';
    if (!hasRenderedData) {
      $('#detail-view').hidden = true;
      $('#empty-state').hidden = false;
      $('#empty-msg').textContent = 'Start the Recall Server to inspect captured history: run `browser-recall start` (it also starts by itself at login).';
      $('#host-list').replaceChildren();
    }
    if (!offlineRetry) offlineRetry = setInterval(() => loadData(), 2500);
    return;
  }
  if (offlineRetry) { clearInterval(offlineRetry); offlineRetry = null; }
  applyHistoryPayload(r, {fromCache: false});
  if (!state.host && !search && !hostSearch && state.range === 'all' && state.order === 'desc') {
    saveHistoryCache(r);
  }
}

async function loadMore() {
  if (state.loadingMore || timelineUnsupported) return;
  const needReq = state.hasMoreReq;
  const needEv = state.tab === 'timeline' && state.hasMoreEv;
  if (!needReq && !needEv) return;
  const seq = loadSeq;
  state.loadingMore = true;
  renderMain();
  const r = await bridge({
    type: 'history_timeline',
    host: state.host || '',
    search: $('#req-search').value.trim(),
    since: rangeSince(state.range),
    order: state.order,
    limit: needReq ? PAGE_SIZE : 0,
    req_offset: state.reqOffset,
    event_limit: needEv ? PAGE_SIZE : 0,
    event_offset: state.eventOffset,
    include_meta: false,
  }, 8000);
  if (seq !== loadSeq) return;
  state.loadingMore = false;
  if (r && r.ok) {
    if (needReq) {
      const seenR = new Set(state.requests.map(x => x.id));
      for (const x of r.requests || []) if (!seenR.has(x.id)) state.requests.push(x);
      state.reqOffset += (r.requests || []).length;
      state.hasMoreReq = !!r.has_more_requests;
    }
    if (needEv) {
      const seenE = new Set(state.events.map(x => x.id));
      for (const x of r.events || []) if (!seenE.has(x.id)) state.events.push(x);
      state.eventOffset += (r.events || []).length;
      state.hasMoreEv = !!r.has_more_events;
    }
  }
  renderMain();
}

function buildPagerBar(shownCount, noun, canLoadMore) {
  const bar = el('div', 'pager-bar');
  bar.append(el('span', null, `Showing ${shownCount} ${shownCount === 1 ? noun : noun + 's'}${canLoadMore ? '' : ' (all loaded)'}`));
  if (canLoadMore) {
    const btn = el('button', 'btn', state.loadingMore ? 'Loading…' : 'Load more');
    btn.type = 'button';
    btn.disabled = state.loadingMore;
    btn.onclick = () => loadMore();
    bar.append(btn);
  }
  return bar;
}

function renderSidebar() {
  $('#all-activity').classList.toggle('sel', !state.host);
  for (const b of document.querySelectorAll('#range-pills .rpill')) {
    b.classList.toggle('active', b.dataset.range === state.range);
  }
  const out = [];
  for (const d of state.domains) {
    const b = el('button', 'host-item' + (d.host === state.host ? ' sel' : ''));
    b.type = 'button';
    const r1 = el('div', 'h-row');
    const left = el('span', 'h-left');
    const dot = el('i', 'h-dot'); dot.style.background = hostColor(d.host);
    left.append(dot, el('span', 'h-name', d.host));
    r1.append(left, el('span', 'h-time', shortTime12(d.last_t)));
    const sub = el('div', 'h-sub', `${d.visits} visits · ${d.requests} reqs · ${fmtBytes(d.bytes)}`);
    b.append(r1, sub);
    b.title = `${d.host} · Last active ${fullDateTime12(d.last_t)}`;
    b.onclick = () => selectHost(state.host === d.host ? null : d.host);
    out.push(b);
  }
  $('#host-list').replaceChildren(...out);
}

function selectHost(host) {
  state.host = host || null;
  state.reqId = null;
  state.reqDetail = null;
  state.respSearch = '';
  loadData();
}

function renderFilterChips() {
  const defs = state.tab === 'timeline' ? TIMELINE_CHIPS : REQUEST_CHIPS;
  if (!defs.some(([id]) => id === state.filter)) state.filter = 'all';
  const chips = defs.map(([id, label]) => {
    const b = el('button', 'chip' + (state.filter === id ? ' active' : ''), label);
    b.type = 'button';
    b.onclick = () => { state.filter = id; renderMain(); };
    return b;
  });
  $('#filter-chips').replaceChildren(...chips);
}

function renderMain() {
  $('#dom-title').textContent = state.host || 'Activity Timeline';
  $('#clear-host-filter').hidden = !state.host;
  $('#clear-host').hidden = !state.host;

  const shownReqs = state.requests.length;
  const shownEvs = state.events.length;
  const rangeTxt = RANGE_LABEL[state.range] || 'All time';
  if (state.host) {
    const info = state.domains.find(d => d.host === state.host);
    $('#dom-meta').textContent = info
      ? `${rangeTxt} · ${shownReqs} requests · ${shownEvs} actions · ${info.cookies} cookies · ${fmtBytes(info.bytes)}`
      : `${rangeTxt} · ${shownReqs} requests · ${shownEvs} actions`;
  } else {
    $('#dom-meta').textContent = `${rangeTxt} · ${shownReqs} requests · ${shownEvs} actions · ${state.domains.length} sites`;
  }

  for (const b of document.querySelectorAll('.seg button')) {
    b.setAttribute('aria-selected', String(b.dataset.tab === state.tab));
  }
  $('#sort-toggle').textContent = state.order === 'desc' ? 'Newest ↓' : 'Oldest ↑';
  $('#sort-toggle').hidden = state.tab === 'cookies';
  $('#filter-bar').hidden = false;
  $('#filter-chips').hidden = state.tab === 'cookies';
  if (state.tab !== 'cookies') renderFilterChips();

  $('#tab-timeline').hidden = state.tab !== 'timeline';
  $('#tab-requests').hidden = state.tab !== 'requests';
  $('#tab-cookies').hidden = state.tab !== 'cookies';

  const showInsp = !!(state.reqId && state.tab !== 'cookies');
  $('#main-split').classList.toggle('single', !showInsp);
  $('#req-inspector').hidden = !showInsp;

  if (state.tab === 'timeline') renderTimeline();
  else if (state.tab === 'requests') renderRequests();
  else renderCookies();
}

function matchesReqFilter(r, f) {
  if (f === 'all' || f === 'requests') return true;
  if (f === 'actions') return false;
  const ct = String(r.resp_type || '').toLowerCase();
  const m = String(r.method || '').toUpperCase();
  if (f === 'pages' || f === 'html') return ct.includes('html') || r.kind === 'document';
  if (f === 'json') return ct.includes('json');
  if (f === 'write') return m === 'POST' || m === 'PUT' || m === 'PATCH' || m === 'DELETE';
  if (f === 'error') return Number(r.status) >= 400;
  if (f === 'agent') return r.source === 'agent';
  return true;
}

function matchesEventFilter(ev, f) {
  if (f === 'all' || f === 'actions') return true;
  if (f === 'pages') return ev.type === 'navigate';
  if (f === 'agent') return ev.source === 'agent';
  return false;
}

function buildTimelineItems() {
  const f = state.filter;
  const items = [];
  for (const ev of state.events) {
    if (!matchesEventFilter(ev, f)) continue;
    const h = ev.host || hostOf(ev.url);
    const label = ev.type === 'navigate'
      ? (ev.target || pathOf(ev.url) || ev.url)
      : ev.type === 'click'
        ? `Clicked ${ev.target ? `"${ev.target}"` : pathOf(ev.url)}`
        : ev.type === 'input'
          ? `Typed ${ev.value ? `"${ev.value}"` : (ev.target || 'input')}`
          : ev.type === 'submit'
            ? `Submitted ${ev.target || pathOf(ev.url)}`
            : (ev.target || ev.url);
    items.push({
      kind: 'event',
      id: 'ev_' + ev.id,
      t: ev.t || 0,
      host: h,
      badge: ev.type || 'event',
      badgeCls: String(ev.type || '').toLowerCase(),
      title: label,
      sub: (ev.context && ev.context.row) || pathOf(ev.url),
      url: ev.url,
      source: ev.source || 'user',
    });
  }
  for (const r of state.requests) {
    if (!matchesReqFilter(r, f)) continue;
    const m = String(r.method || 'GET').toUpperCase();
    const h = r.host || hostOf(r.url);
    items.push({
      kind: 'req',
      reqId: r.id,
      t: r.last_t || r.t || 0,
      host: h,
      badge: m,
      badgeCls: m.toLowerCase(),
      title: pathOf(r.url) || '/',
      sub: '',
      status: r.status,
      typeLabel: shortType(r),
      size: r.resp_size,
      count: r.count || 1,
      url: r.url,
      source: r.source || 'user',
    });
  }
  const dir = state.order === 'desc' ? -1 : 1;
  items.sort((a, b) => (a.t - b.t) * dir);
  return items;
}

function renderTimeline() {
  const items = buildTimelineItems();
  const scroll = el('div', 'tl-scroll');
  if (!items.length) {
    scroll.append(el('div', 'tl-empty', 'No matching activity in this time range.'));
    $('#tab-timeline').replaceChildren(scroll);
    return;
  }

  // Count per day for clean sticky day headers
  const dayCounts = new Map();
  for (const it of items) {
    const dk = dayKey(it.t);
    dayCounts.set(dk, (dayCounts.get(dk) || 0) + 1);
  }

  let curDay = null;
  let prevT = null;
  const GAP_SEC = 300; // 5-minute pause separates browsing sessions

  for (const it of items) {
    const dk = dayKey(it.t);
    if (dk !== curDay) {
      curDay = dk;
      prevT = null;
      const hd = el('div', 'tl-day');
      hd.append(el('span', null, dayLabel(it.t)), el('span', 'cnt', `${dayCounts.get(dk)} items`));
      scroll.append(hd);
    } else if (prevT != null && Math.abs(prevT - it.t) >= GAP_SEC) {
      const gap = el('div', 'tl-gap', `${fmtGap(Math.abs(prevT - it.t))} gap · ${shortTime12(it.t)}`);
      scroll.append(gap);
    }
    prevT = it.t;

    const isReq = it.kind === 'req';
    const cls = 'tl-row'
      + (isReq ? ' clickable' : '')
      + (isReq && it.reqId === state.reqId ? ' sel' : '')
      + (it.badgeCls === 'navigate' ? ' nav-ev' : '')
      + (it.source === 'agent' ? ' agent-ev' : '');
    const row = el('div', cls);

    // 1. Exact 12-hour AM/PM timestamp
    const timeEl = el('span', 'tl-time', clock12(it.t));
    timeEl.title = fullDateTime12(it.t);

    // 2. Method / action badge
    const badgeEl = el('span', 'badge ' + it.badgeCls, it.badge);

    // 3. Main content: Line 1 = clear title/path; Line 2 = site pill + optional sub-path + agent tag
    const main = el('div', 'tl-main');
    const top = el('div', 'tl-top');
    top.append(el('span', 'tl-title' + (isReq ? ' mono' : ''), it.title));
    main.append(top);
    const metaRow = el('div', 'tl-meta-row');
    if (!state.host && it.host) {
      const hp = el('button', 'host-pill');
      hp.type = 'button';
      hp.title = `Filter timeline to ${it.host}`;
      const dot = el('i', 'h-dot'); dot.style.background = hostColor(it.host);
      hp.append(dot, el('span', null, it.host));
      hp.onclick = e => { e.stopPropagation(); selectHost(it.host); };
      metaRow.append(hp);
    }
    if (it.source === 'agent') metaRow.append(el('span', 'agent-tag', 'agent'));
    if (it.sub && it.sub !== it.title) metaRow.append(el('span', 'tl-sub', it.sub));
    if (metaRow.childNodes.length) main.append(metaRow);

    // 4. Right metadata (status, type, size)
    const right = el('div', 'tl-right');
    if (isReq) {
      if (it.count > 1) right.append(el('span', 'cnt-tag', `×${it.count}`));
      right.append(
        el('span', statusCls(it.status), String(it.status || '—')),
        el('span', 'req-type', it.typeLabel),
        el('span', 'req-sz', fmtBytes(it.size)),
      );
    }

    row.append(timeEl, badgeEl, main, right);
    row.title = isReq
      ? `${clock12(it.t)} · ${it.badge} ${it.url} (click to inspect)`
      : `${clock12(it.t)} · ${it.badge.toUpperCase()} ${it.url}`;
    if (isReq) row.onclick = () => inspectRequest(it.reqId);
    scroll.append(row);
  }
  const canMore = !timelineUnsupported && (state.hasMoreReq || state.hasMoreEv);
  scroll.append(buildPagerBar(items.length, 'item', canMore));
  const prevScroll = $('#tab-timeline .tl-scroll') ? $('#tab-timeline .tl-scroll').scrollTop : 0;
  $('#tab-timeline').replaceChildren(scroll);
  if (prevScroll > 0) scroll.scrollTop = prevScroll;
}

function filteredRequests() {
  const dir = state.order === 'desc' ? -1 : 1;
  return state.requests
    .filter(r => matchesReqFilter(r, state.filter))
    .slice()
    .sort((a, b) => ((a.last_t || a.t || 0) - (b.last_t || b.t || 0)) * dir);
}

function renderRequests() {
  const reqs = filteredRequests();
  const wrap = document.querySelector('.req-table-wrap');
  wrap.classList.toggle('single-host', !!state.host);

  const rows = [];
  if (!reqs.length) {
    rows.push(el('div', 'tl-empty', 'No matching requests.'));
  }
  for (const r of reqs) {
    const row = el('div', 'req-row' + (r.id === state.reqId ? ' sel' : ''));
    const m = String(r.method || 'GET').toUpperCase();
    const host = r.host || hostOf(r.url);
    const hostCell = el('span', 'req-host col-host');
    const dot = el('i', 'h-dot'); dot.style.background = hostColor(host);
    hostCell.append(dot, document.createTextNode(host));

    row.append(
      el('span', 'ev-time', clock12(r.last_t || r.t)),
      el('span', 'badge ' + m.toLowerCase(), m),
      el('span', statusCls(r.status), String(r.status || '—')),
      hostCell,
      el('span', 'req-path', pathOf(r.url) + (r.count > 1 ? ` (×${r.count})` : '')),
      el('span', 'req-type', shortType(r)),
      el('span', 'req-sz', fmtBytes(r.resp_size)),
    );
    row.title = `${fullDateTime12(r.last_t || r.t)} · ${m} ${r.url} (${r.resp_type || r.kind}, ${r.source})`;
    row.onclick = () => inspectRequest(r.id);
    rows.push(row);
  }
  if (reqs.length) rows.push(buildPagerBar(reqs.length, 'request', !timelineUnsupported && state.hasMoreReq));
  const listEl = $('#req-list');
  const prevScroll = listEl ? listEl.scrollTop : 0;
  listEl.replaceChildren(...rows);
  if (prevScroll > 0) listEl.scrollTop = prevScroll;
}

async function inspectRequest(id) {
  state.reqId = id;
  state.respSearch = '';
  renderMain();
  const box = $('#req-inspector');
  box.replaceChildren(el('div', 'insp-body', 'Loading…'));
  const r = await bridge({type: 'history_request_detail', req_id: id});
  if (state.reqId !== id) return;
  if (!r || !r.ok || !r.request) {
    box.replaceChildren(el('div', 'insp-body', 'Could not load request.'));
    return;
  }
  state.reqDetail = r.request;
  renderInspector();
}

function parseJsonSafe(s) {
  const t = String(s || '').trim();
  if (!t || (t[0] !== '{' && t[0] !== '[')) return {ok: false, val: null};
  try { return {ok: true, val: JSON.parse(t)}; } catch (_) { return {ok: false, val: null}; }
}
function pretty(s) {
  const t = String(s || '').trim();
  const parsed = parseJsonSafe(t);
  return parsed.ok ? JSON.stringify(parsed.val, null, 2) : t;
}
function buildCurl(q) {
  const parts = [`curl -X ${q.method || 'GET'} ${JSON.stringify(q.url || '')}`];
  const hdrs = q.req_headers || {};
  let hasCookie = false;
  for (const [k, v] of Object.entries(hdrs)) {
    if (/^(content-length|host|:)/i.test(k)) continue;
    if (k.toLowerCase() === 'cookie') hasCookie = true;
    parts.push(`  -H ${JSON.stringify(`${k}: ${v}`)}`);
  }
  if (!hasCookie && q.req_cookies) {
    parts.push(`  -H ${JSON.stringify(`cookie: ${q.req_cookies}`)}`);
  }
  if (q.req_body) parts.push(`  --data-raw ${JSON.stringify(q.req_body)}`);
  return parts.join(' \\\n');
}

function buildKvSection(title, entries, open = true) {
  const det = el('details', 'insp-sec');
  if (open) det.open = true;
  det.append(el('summary', null, `${title} (${entries.length})`));
  const tbl = el('table', 'kv-table');
  const tb = el('tbody');
  for (const [k, v] of entries) {
    const tr = el('tr');
    tr.append(el('td', 'k', String(k)), el('td', 'v', String(v == null ? '' : v)));
    tb.append(tr);
  }
  tbl.append(tb);
  det.append(tbl);
  return det;
}

function parseCookiesHeader(raw) {
  return String(raw || '').split(';').map(p => p.trim()).filter(Boolean).map(p => {
    const i = p.indexOf('=');
    return i >= 0 ? [p.slice(0, i), p.slice(i + 1)] : [p, ''];
  });
}
function parseQueryParams(url) {
  try {
    const out = [];
    for (const [k, v] of new URL(url).searchParams.entries()) out.push([k, v]);
    return out;
  } catch (_) { return []; }
}

function buildJsonTree(val, key = null, depth = 0) {
  const prefix = () => {
    const s = document.createDocumentFragment();
    if (key != null) s.append(el('span', 'jk', JSON.stringify(String(key))), el('span', 'jm', ': '));
    return s;
  };
  if (val === null || typeof val !== 'object') {
    const row = el('div', 'jrow');
    row.append(prefix());
    if (val === null) row.append(el('span', 'jb', 'null'));
    else if (typeof val === 'string') {
      const disp = val.length > 500 ? val.slice(0, 500) + `… (${val.length} chars)` : val;
      row.append(el('span', 'js', JSON.stringify(disp)));
    } else if (typeof val === 'number') row.append(el('span', 'jn', String(val)));
    else row.append(el('span', 'jb', String(val)));
    return row;
  }
  const isArr = Array.isArray(val);
  const entries = isArr ? val.map((v, i) => [i, v]) : Object.entries(val);
  if (!entries.length) {
    const row = el('div', 'jrow');
    row.append(prefix(), el('span', 'jm', isArr ? '[]' : '{}'));
    return row;
  }
  const det = el('details');
  if (depth < 2 && entries.length <= 25) det.open = true;
  const sum = el('summary');
  sum.append(prefix(), el('span', 'jm', isArr ? `Array(${entries.length})` : `{${entries.length} keys}`));
  det.append(sum);
  const LIMIT = 200;
  let rendered = false;
  const populate = () => {
    if (rendered) return;
    rendered = true;
    for (const [k, v] of entries.slice(0, LIMIT)) det.append(buildJsonTree(v, isArr ? `[${k}]` : k, depth + 1));
    if (entries.length > LIMIT) det.append(el('div', 'jrow jm', `… +${entries.length - LIMIT} more items (see Response tab)`));
  };
  if (det.open) populate();
  det.addEventListener('toggle', () => { if (det.open) populate(); });
  return det;
}

function renderInspector() {
  const q = state.reqDetail;
  const box = $('#req-inspector');
  if (!q) { box.hidden = true; return; }
  box.hidden = false;

  const top = el('div', 'insp-top');
  const head = el('div', 'insp-head');
  const headRow = el('div', 'insp-head-row');
  const title = el('div');
  title.append(
    el('div', 'insp-url', `${q.method} ${q.url}`),
    el('div', 'muted', `${fullDateTime12(q.last_t || q.t)} · id=${q.id} · HTTP ${q.status || '—'} · ${q.resp_type || q.kind} · ${q.source} · req ${fmtBytes(q.req_size)} / resp ${fmtBytes(q.resp_size)}`),
  );
  const closeBtn = el('button', 'btn', '×');
  closeBtn.title = 'Close inspector (Esc)';
  closeBtn.onclick = () => { state.reqId = null; state.reqDetail = null; renderMain(); };
  headRow.append(title, closeBtn);

  const acts = el('div', 'insp-acts');
  if (q.resp_body) {
    const copyResp = el('button', 'btn', 'Copy Response');
    copyResp.onclick = () => {
      navigator.clipboard.writeText(pretty(q.resp_body));
      copyResp.textContent = 'Copied'; setTimeout(() => { copyResp.textContent = 'Copy Response'; }, 1200);
    };
    acts.append(copyResp);
  }
  const copyCurl = el('button', 'btn', 'Copy cURL');
  copyCurl.onclick = () => {
    navigator.clipboard.writeText(buildCurl(q));
    copyCurl.textContent = 'Copied'; setTimeout(() => { copyCurl.textContent = 'Copy cURL'; }, 1200);
  };
  const copySql = el('button', 'btn', 'Copy SQL');
  copySql.onclick = () => {
    navigator.clipboard.writeText(`SELECT * FROM requests WHERE id = ${q.id}`);
    copySql.textContent = 'Copied'; setTimeout(() => { copySql.textContent = 'Copy SQL'; }, 1200);
  };
  acts.append(copyCurl, copySql);
  head.append(headRow, acts);

  const hasResp = !!(q.resp_body && q.resp_body.length);
  const hasPayload = !!(q.req_body && q.req_body.length);
  const hasCookies = !!(q.req_cookies && q.req_cookies.length);
  const tabs = [
    ['response', 'Response', hasResp],
    ['preview', 'Preview', hasResp],
    ['headers', 'Headers', true],
    ['payload', 'Payload', hasPayload],
    ['cookies', 'Cookies', hasCookies],
  ];
  const tabBar = el('div', 'insp-tabs');
  for (const [id, label, hasData] of tabs) {
    const b = el('button', 'insp-tab' + (state.inspTab === id ? ' active' : ''), label);
    b.type = 'button';
    if (hasData && (id === 'payload' || id === 'cookies')) b.append(el('span', 'dot'));
    b.onclick = () => { state.inspTab = id; renderInspector(); };
    tabBar.append(b);
  }
  top.append(head, tabBar);

  const body = el('div', 'insp-body');
  if (state.inspTab === 'response') renderRespTab(body, q);
  else if (state.inspTab === 'preview') renderPreviewTab(body, q);
  else if (state.inspTab === 'headers') renderHeadersTab(body, q);
  else if (state.inspTab === 'payload') renderPayloadTab(body, q);
  else renderCookiesTab(body, q);

  box.replaceChildren(top, body);
}

function renderRespTab(body, q) {
  const raw = q.resp_body || '';
  if (!raw) {
    body.append(el('div', 'bin-note', 'No response body recorded for this request (e.g. 204 / 304 / redirect / empty response).'));
    return;
  }
  if (/^<binary \d+ bytes>$/.test(raw.trim())) {
    body.append(el('div', 'bin-note', `Binary / media response (${q.resp_type || 'binary'}) — raw bytes not stored or rendered: ${raw.trim()}`));
    return;
  }
  const formatted = pretty(raw);
  const bar = el('div', 'insp-toolbar');
  const find = el('input');
  find.type = 'search';
  find.placeholder = 'Filter lines in response…';
  find.value = state.respSearch;
  const meta = el('span', 'insp-meta-pill', `${q.resp_type || q.kind} · ${fmtBytes(q.resp_size || raw.length)}`);
  bar.append(find, meta);
  const pre = el('pre', 'code');
  const MAX_SHOW = 120000;
  const draw = term => {
    const qstr = (term || '').trim().toLowerCase();
    let text = formatted;
    if (qstr) {
      const lines = formatted.split('\n');
      const matched = lines.filter(l => l.toLowerCase().includes(qstr));
      meta.textContent = `${matched.length} matching line${matched.length === 1 ? '' : 's'} of ${lines.length}`;
      text = matched.length ? matched.join('\n') : '(no lines match filter)';
    } else {
      meta.textContent = `${q.resp_type || q.kind} · ${fmtBytes(q.resp_size || raw.length)}`;
    }
    pre.textContent = text.length > MAX_SHOW
      ? text.slice(0, MAX_SHOW) + `\n\n… (+${(text.length - MAX_SHOW).toLocaleString()} more chars in SQLite; use Copy Response or SQL)`
      : text;
  };
  find.oninput = () => { state.respSearch = find.value; draw(find.value); };
  draw(state.respSearch);
  body.append(bar, pre);
}

function renderPreviewTab(body, q) {
  const raw = q.resp_body || '';
  if (!raw) { body.append(el('div', 'bin-note', 'No response body to preview.')); return; }
  if (/^<binary \d+ bytes>$/.test(raw.trim())) {
    body.append(el('div', 'bin-note', `Binary / media content (${q.resp_type || 'binary'}) is intentionally not rendered: ${raw.trim()}`));
    return;
  }
  const parsed = parseJsonSafe(raw);
  if (parsed.ok) {
    const tree = el('div', 'jtree');
    tree.append(buildJsonTree(parsed.val, null, 0));
    body.append(tree);
    return;
  }
  body.append(
    el('div', 'muted', `Non-JSON response (${q.resp_type || q.kind}) shown safely as text:`),
    el('pre', 'code', raw.length > 60000 ? raw.slice(0, 60000) + `\n… (+${raw.length - 60000} more chars)` : raw),
  );
}

function renderHeadersTab(body, q) {
  const general = [
    ['Request URL', q.url],
    ...(q.final_url && q.final_url !== q.url ? [['Final URL', q.final_url]] : []),
    ['Request Method', q.method],
    ['Status Code', q.status || '—'],
    ['Resource Kind', q.kind || '—'],
    ['Source', q.source || 'user'],
    ['Captured At', fullDateTime12(q.last_t || q.t)],
    ...(q.count > 1 && q.t && q.last_t && q.last_t !== q.t ? [['First Seen', fullDateTime12(q.t)]] : []),
    ['Hits', q.count || 1],
    ['Sizes', `req ${fmtBytes(q.req_size)} · resp ${fmtBytes(q.resp_size)}`],
    ...(q.location ? [['Redirect Location', q.location]] : []),
  ];
  body.append(buildKvSection('General', general, true));
  const qp = parseQueryParams(q.url);
  if (qp.length) body.append(buildKvSection('Query String Parameters', qp, true));
  const respH = Object.entries(q.resp_headers || {});
  if (respH.length) body.append(buildKvSection('Response Headers', respH, true));
  const reqH = Object.entries(q.req_headers || {});
  if (reqH.length) body.append(buildKvSection('Request Headers', reqH, true));
}

function renderPayloadTab(body, q) {
  const raw = q.req_body || '';
  if (!raw) { body.append(el('div', 'bin-note', 'This request has no request payload body.')); return; }
  const ct = String(q.req_type || '').toLowerCase();
  if (ct.includes('application/x-www-form-urlencoded')) {
    const params = [];
    for (const [k, v] of new URLSearchParams(raw).entries()) params.push([k, v]);
    if (params.length) body.append(buildKvSection('Form Data', params, true));
  }
  const parsed = parseJsonSafe(raw);
  if (parsed.ok) {
    const tree = el('div', 'jtree');
    tree.append(buildJsonTree(parsed.val, null, 0));
    body.append(tree);
  }
  body.append(el('pre', 'code compact', pretty(raw)));
}

function renderCookiesTab(body, q) {
  const cks = parseCookiesHeader(q.req_cookies);
  if (!cks.length) { body.append(el('div', 'bin-note', 'No Cookie header recorded on this request.')); return; }
  body.append(buildKvSection('Request Cookies', cks, true));
}

function renderCookies() {
  const wrap = el('div', 'tbl-wrap');
  const cks = state.cookies || [];
  if (!cks.length) { $('#tab-cookies').replaceChildren(el('div', 'tl-empty', 'No cookies stored for this filter.')); return; }
  const tbl = el('table');
  const thead = el('thead'), hr = el('tr');
  for (const h of ['Name', 'Value', 'Domain', 'Path', 'Flags', 'Updated']) hr.append(el('th', null, h));
  thead.append(hr);
  const tbody = el('tbody');
  for (const c of cks) {
    const tr = el('tr');
    const flags = [c.http_only ? 'HttpOnly' : '', c.secure ? 'Secure' : '', c.same_site || ''].filter(Boolean).join(' · ') || '—';
    tr.append(
      el('td', 'mono', c.name),
      el('td', 'mono', c.value),
      el('td', 'mono', c.domain),
      el('td', 'mono', c.path),
      el('td', null, flags),
      el('td', 'ev-time', c.updated ? shortTime12(c.updated) : '—'),
    );
    tbody.append(tr);
  }
  tbl.append(thead, tbody);
  wrap.append(tbl);
  $('#tab-cookies').replaceChildren(wrap);
}

// ------------------------------------------------------------------------------------------- wire controls
let hostTimer = null, reqTimer = null;
$('#host-search').oninput = () => { clearTimeout(hostTimer); hostTimer = setTimeout(loadData, 150); };
$('#req-search').oninput = () => { clearTimeout(reqTimer); reqTimer = setTimeout(loadData, 150); };
$('#refresh').onclick = () => loadData({manual: true});
$('#top-rec-btn').onclick = async () => {
  if (!state.connected) return;
  const cdp = state.cdp || {};
  if (!cdp.paused && !cdp.connected) { location.href = 'options.html'; return; }
  const nextPaused = !cdp.paused;
  // Optimistic instant feedback
  state.cdp = {...cdp, paused: nextPaused};
  renderRecPill();
  const r = await bridge({type: 'pause', paused: nextPaused});
  if (r && r.ok && r.cdp) { state.cdp = r.cdp; renderRecPill(); }
};
$('#all-activity').onclick = () => selectHost(null);
$('#clear-host-filter').onclick = () => selectHost(null);

for (const b of document.querySelectorAll('#range-pills .rpill')) {
  b.onclick = () => { state.range = b.dataset.range; loadData(); };
}
for (const b of document.querySelectorAll('.seg button')) {
  b.onclick = () => { state.tab = b.dataset.tab; renderMain(); };
}
$('#sort-toggle').onclick = () => {
  state.order = state.order === 'desc' ? 'asc' : 'desc';
  $('#sort-toggle').textContent = state.order === 'desc' ? 'Newest ↓' : 'Oldest ↑';
  loadData();
};

document.addEventListener('keydown', e => {
  if (!state.reqId || state.tab === 'cookies') return;
  if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA')) return;
  if (e.key === 'Escape') {
    state.reqId = null; state.reqDetail = null; renderMain();
  } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    const reqIds = state.tab === 'timeline'
      ? buildTimelineItems().filter(x => x.kind === 'req').map(x => x.reqId)
      : filteredRequests().map(r => r.id);
    const idx = reqIds.indexOf(state.reqId);
    if (idx < 0) return;
    const next = reqIds[idx + (e.key === 'ArrowDown' ? 1 : -1)];
    if (next != null) { e.preventDefault(); inspectRequest(next); }
  }
});

$('#clear-host').onclick = async () => {
  if (!state.host || !confirm(`Delete all captured history for ${state.host}?`)) return;
  await bridge({type: 'history_clear', host: state.host});
  state.host = null;
  state.reqId = null; state.reqDetail = null;
  loadData();
};
$('#clear-all').onclick = async () => {
  if (!confirm('Delete ALL captured requests, events, pages, and cookies from the SQLite database?')) return;
  await bridge({type: 'history_clear'});
  await chrome.storage.local.remove('history_cache').catch(() => {});
  hasRenderedData = false;
  state.host = null;
  state.reqId = null; state.reqDetail = null;
  loadData();
};

// Live status port so Recording/Paused updates immediately across all tabs without waiting for polling
let statusPort = null;
function connectStatusPort() {
  try {
    statusPort = chrome.runtime.connect({name: 'ui'});
    statusPort.onMessage.addListener(m => {
      if (m && (m.type === 'state' || m.type === 'status')) {
        state.connected = !!m.connected;
        if (m.cdp) state.cdp = m.cdp;
        renderRecPill();
      }
    });
    statusPort.onDisconnect.addListener(() => { statusPort = null; });
    statusPort.postMessage({type: 'hello'});
  } catch (_) {}
}

// Cache-first instant boot, then async background refresh!
async function init() {
  const [cached, liveStatus] = await Promise.all([
    chrome.storage.local.get(['ui_status_cache', 'history_cache']).catch(() => ({})),
    chrome.runtime.sendMessage({type: 'bridge_status'}).catch(() => null),
  ]);
  const st = liveStatus || (cached && cached.ui_status_cache);
  if (st) {
    state.connected = !!st.connected;
    if (st.cdp) state.cdp = st.cdp;
    renderRecPill();
  }
  if (cached && cached.history_cache) {
    applyHistoryPayload(cached.history_cache, {fromCache: true});
  }
  connectStatusPort();
  loadData();
}
init();
