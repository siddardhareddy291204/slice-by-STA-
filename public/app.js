import { FORMATS, replay, pointDisplay, pointSituation, validateResult, formatScore, scoreFromState } from '/shared/scoring.js';
import { MIN_MATCHES, MIN_PARTICIPATION_DAYS, STATISTICS_MIN_MATCHES } from '/shared/standings.js';
import { GENDERS, MAX_PLAYER_AGE } from '/shared/profiles.js';

// ---------- Tiny templating: h`` escapes values, nested h`` stays raw ----------
class Raw { constructor(s) { this.s = s; } }
const raw = (s) => new Raw(s);
const esc = (v) => String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const part = (v) => (v == null || v === false ? '' : v instanceof Raw ? v.s : Array.isArray(v) ? v.map(part).join('') : esc(v));
const h = (strings, ...vals) => raw(strings.reduce((out, s, i) => out + s + (i < vals.length ? part(vals[i]) : ''), ''));
const APP_NAME = 'Slice by STA';

const $app = document.getElementById('app');
const $toast = document.getElementById('toast');
const $connection = document.getElementById('connection');
const $modal = document.body.appendChild(document.createElement('div'));

const S = {
  me: null,
  view: null, // day view (organizer or public)
  players: [],
  plan: null, // suggested / manual matches being edited
  mode: 'auto',
  draft: null, // new-day form
  modal: null,
  editingPlayer: null,
  history: null,
  statistics: null,
  reportToken: null,
  statisticsRanking: 'percentage',
  profile: null,
  photoPlayer: null,
  photoDraft: undefined,
  route: null,
};

// ---------- Helpers ----------
async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Slice': '1' },
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: 'same-origin',
  });
  const data = await res.json().catch(() => ({}));
  if (res.ok && method !== 'GET') {
    CACHE.delete('home');
    CACHE.delete('players');
    for (const key of CACHE.keys()) if (key.startsWith('history:') || key.startsWith('statistics:')) CACHE.delete(key);
  }
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.status = res.status;
    if (res.status === 401 && !['/api/login', '/api/password'].includes(path)) {
      S.me = { organizer: false, setupNeeded: false };
      store('slice.me', JSON.stringify(S.me));
      CACHE.clear();
      go('#/login');
    }
    throw err;
  }
  return data;
}

let toastTimer;
function toast(msg, bad = false) {
  $toast.textContent = msg;
  $toast.className = `show${bad ? ' bad' : ''}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ($toast.className = bad ? 'bad' : ''), bad ? 4000 : 2000);
}

function go(hash) {
  if (location.hash === hash) route();
  else location.hash = hash;
}

let loadingTimer;
let enteringScreen = false;
const scrollPositions = new Map();
let screenKey = null;
let pendingScroll = null;
function paint(content) {
  clearTimeout(loadingTimer);
  const animate = enteringScreen || $app.dataset.loading === 'true';
  const focused = !animate && $app.contains(document.activeElement) ? document.activeElement : null;
  const focusAttrs = focused && ['id', 'data-act', 'data-id', 'data-side', 'data-d', 'data-key', 'data-mode', 'data-bind', 'name', 'href'].filter((key) => focused.hasAttribute(key)).map((key) => [key, focused.getAttribute(key)]);
  const selection = focused && typeof focused.selectionStart === 'number' ? [focused.selectionStart, focused.selectionEnd] : null;
  $app.innerHTML = part(content);
  if (focusAttrs?.length) {
    const replacement = [...$app.querySelectorAll(focused.tagName)].find((el) => focusAttrs.every(([key, value]) => el.getAttribute(key) === value));
    if (replacement) {
      replacement.focus({ preventScroll: true });
      if (selection && typeof replacement.setSelectionRange === 'function') replacement.setSelectionRange(...selection);
    }
  }
  delete $app.dataset.loading;
  if (animate) {
    $app.classList.remove('view-enter');
    void $app.offsetWidth;
    $app.classList.add('view-enter');
  }
  if (pendingScroll !== null) {
    const y = pendingScroll;
    pendingScroll = null;
    requestAnimationFrame(() => window.scrollTo(0, y));
  }
  enteringScreen = false;
}

function showLoading(nav) {
  if (nav !== navId || $app.dataset.loading === 'true') return;
  $app.dataset.loading = 'true';
  $app.innerHTML = '<div class="wrap loading-screen" aria-label="Loading screen"><div class="skeleton skeleton-hero"></div><div class="skeleton skeleton-action"></div><div class="skeleton skeleton-title"></div><div class="skeleton skeleton-card"></div><div class="skeleton skeleton-card"></div></div>';
}

function connection(message = '') {
  $connection.hidden = !message;
  $connection.querySelector('span').textContent = message;
}

const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const today = () => iso(new Date());
const fmtDate = (date, opts = { weekday: 'short', day: 'numeric', month: 'short' }) => new Date(`${date}T12:00:00`).toLocaleDateString(undefined, opts);
const fmtTime = (at) => new Date(at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
const clockTime = (value) => value ? new Date(`2000-01-01T${value}:00`).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) : '';
const sessionTime = (day) => [day.startTime, day.endTime].filter(Boolean).map(clockTime).join(' – ');
const name = (id) => S.view?.people?.[id] ?? S.view?.roster?.find((p) => p.id === id)?.name ?? 'Player';
const first = (id) => name(id).split(' ')[0];
const team = (ids) => ids.map(name).join(' & ');
const pct = (r) => (r.played ? `${Math.round(r.winPct * 100)}%` : '–');
const signed = (n) => (n > 0 ? `+${n}` : n < 0 ? `−${Math.abs(n)}` : '0');
const avg = (r) => (r.played ? signed(Math.round(r.avgDiff * 10) / 10) : '–');
// Bump when photos are replaced so phones drop their cached copies.
const IMG_VERSION = 2;
const photo = (spec) => {
  const [file, ...rest] = spec.split(';');
  return [`--img:url(/img/${file}?v=${IMG_VERSION})`, ...rest].join(';');
};

const svg = (d, extra = '') => raw(`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" ${extra}>${d}</svg>`);
const I = {
  back: svg('<path d="M15 18l-6-6 6-6"/>'),
  share: svg('<path d="M4 12v7a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-7"/><path d="M16 6l-4-4-4 4"/><path d="M12 2v13"/>'),
  download: svg('<path d="M12 3v12m-4-4 4 4 4-4M4 17v3h16v-3"/>'),
  comment: svg('<path d="M20 11a7 7 0 0 1-7 7H9l-5 3v-6a7 7 0 0 1 6-11h3a7 7 0 0 1 7 7Z"/>'),
  users: svg('<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c.8-3.5 3.4-5.5 6.5-5.5s5.7 2 6.5 5.5"/><path d="M16 4.5a3.5 3.5 0 0 1 0 7"/><path d="M18.5 14.8c1.6.8 2.7 2.6 3 5.2"/>'),
  out: svg('<path d="M15 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3"/><path d="M10 17l-5-5 5-5"/><path d="M5 12h11"/>'),
  home: svg('<path d="M3 10.5L12 3l9 7.5"/><path d="M5 9.5V20h14V9.5"/>'),
  plus: svg('<path d="M12 5v14M5 12h14"/>'),
  cal: svg('<rect x="3.5" y="5" width="17" height="15" rx="3"/><path d="M8 3v4M16 3v4M3.5 10h17"/>'),
  trophy: svg('<path d="M8 4h8v5a4 4 0 0 1-8 0V4z"/><path d="M8 6H5a3 3 0 0 0 3 4M16 6h3a3 3 0 0 1-3 4"/><path d="M12 13v4M8.5 20h7"/>'),
  chart: svg('<path d="M4 3v17h17M8 16v-4M13 16V8M18 16V4"/>'),
  court: svg('<rect x="4" y="3" width="16" height="18" rx="1.5"/><path d="M4 12h16M8 3v18M16 3v18M8 7.5h8M8 16.5h8"/>'),
  log: svg('<path d="M12 8v4l2.5 2.5"/><circle cx="12" cy="12" r="8.5"/>'),
  sliders: svg('<path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="17" r="2"/>'),
  arrow: svg('<path d="M7 17L17 7M9 7h8v8"/>', 'stroke-width="2.4"'),
  pencil: svg('<path d="M4 20h4L19 9l-4-4L4 16v4z"/><path d="M13.5 6.5l4 4"/>'),
  star: svg('<path d="M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8L3.5 9.7l5.9-.9z" fill="currentColor" stroke="none"/>'),
  check: svg('<path d="M5 12.5l4.5 4.5L19 7.5"/>', 'stroke-width="2.4"'),
  fix: svg('<path d="M4 20h4L19 9l-4-4L4 16v4z"/>'),
  stop: svg('<rect x="6" y="6" width="12" height="12" rx="2"/>'),
  undo: svg('<path d="M9 14L4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/>'),
  x: svg('<path d="M6 6l12 12M18 6L6 18"/>'),
  gear: svg('<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>'),
  scorer: svg('<path d="M4 20h4L19 9l-4-4L4 16v4z"/><path d="M13.5 6.5l4 4"/><path d="M14 20h6"/>'),
  pin: svg('<path d="M12 21s-6.5-5.7-6.5-11a6.5 6.5 0 0 1 13 0c0 5.3-6.5 11-6.5 11z"/><circle cx="12" cy="10" r="2.3"/>'),
};

// Original mark: a lime ball with a dark seam.
const ballMark = raw('<svg class="ball" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="11" fill="#D4F04C"/><path d="M4.2 4.6c3.6 3.2 3.6 11.6 0 14.8M19.8 4.6c-3.6 3.2-3.6 11.6 0 14.8" fill="none" stroke="#18231A" stroke-opacity=".55" stroke-width="1.6"/></svg>');
const brandCopy = () => h`<span class="brand-copy"><strong>Slice</strong><small>by STA</small></span>`;
const wordmark = (dark = false) => h`<span class="wordmark ${dark ? 'dark' : ''}">${ballMark}${brandCopy()}</span>`;
const brandTitle = () => h`<h1 class="brand-title">${ballMark}${brandCopy()}</h1>`;

function topbar({ back, title, right = '' }) {
  return h`<header class="topbar"><div class="inner">
    <a class="circle" href="${back}" aria-label="Back">${I.back}</a>
    <div class="title">${title}</div>
    ${right || h`<span style="width:44px"></span>`}
  </div></header>`;
}

function tabbar(items, active) {
  return h`<nav class="tabbar" aria-label="Sections">${items.map(([key, href, icon, label]) => h`<a href="${href}" ${key === active ? raw('aria-current="page"') : ''} aria-label="${label}">${icon}<span>${label}</span></a>`)}</nav>`;
}
const homeTabs = (active) => tabbar([['home', '#/', I.home, 'Home'], ['new', '#/day/new', I.cal, 'New day'], ['statistics', '#/statistics', I.chart, 'Statistics'], ['players', '#/players', I.users, 'Players'], ['settings', '#/settings', I.gear, 'Settings']], active);
const dayTabs = (id, active) => tabbar([
  ['home', '#/', I.home, 'Home'],
  ['courts', `#/day/${id}`, I.court, 'Courts'],
  ['standings', `#/day/${id}/standings`, I.trophy, 'Standings'],
  ['activity', `#/day/${id}/activity`, I.log, 'Log'],
  ['setup', `#/day/${id}/setup`, I.sliders, 'Setup'],
], active);

function empty(title, text, action = '') {
  return h`<div class="empty"><div class="pic photo"></div><h3>${title}</h3>${text ? h`<p>${text}</p>` : ''}${action}</div>`;
}

const cta = (label, attrs, cls = 'btn-lime') => h`<button class="btn ${cls} cta btn-block" ${raw(attrs)}><span>${label}</span><span class="arrow">${I.arrow}</span></button>`;

// ---------- Instant navigation ----------
// Screens render immediately from the last copy we saw, then refresh in the
// background and re-render only if something actually changed.
const CACHE = new Map();
let navId = 0;

async function fresh(key, fetcher, render) {
  const nav = navId;
  const hit = CACHE.get(key);
  if (hit) render(hit.data);
  let data;
  try {
    data = await fetcher();
  } catch (err) {
    if (hit && err.status !== 401) {
      if (nav === navId) connection('Showing saved data. Check your connection.');
      return;
    }
    throw err;
  }
  if (nav === navId) connection();
  const json = JSON.stringify(data);
  CACHE.set(key, { data, json });
  if (nav === navId && (!hit || hit.json !== json)) render(data);
}

function prefetch(key, url) {
  if (CACHE.has(key)) return;
  api(url).then((data) => CACHE.set(key, { data, json: JSON.stringify(data) })).catch(() => {});
}

// ---------- Router ----------
let pollTimer = null;
async function route() {
  navId += 1;
  const nav = navId;
  clearInterval(pollTimer);
  S.modal = null;
  paintModal();
  const nextKey = `${location.pathname}${location.hash || '#/'}`;
  if (screenKey && screenKey !== nextKey) scrollPositions.set(screenKey, window.scrollY);
  pendingScroll = screenKey === nextKey ? window.scrollY : (scrollPositions.get(nextKey) ?? 0);
  screenKey = nextKey;
  window.scrollTo(0, 0);
  connection();
  enteringScreen = true;
  clearTimeout(loadingTimer);
  loadingTimer = setTimeout(() => showLoading(nav), 140);
  if (location.pathname === '/install') return renderInstall();
  const pub = location.pathname.match(/^\/v\/([\w-]+)/);
  if (pub) {
    store('slice.viewToken', pub[1]);
    return showPublic(pub[1]);
  }
  try {
    S.reportToken = null;
    const report = location.hash.match(/^#\/report\/([\w-]+)(?:\?(.*))?$/);
    if (report) {
      S.reportToken = report[1];
      const query = new URLSearchParams(report[2] || '');
      S.statisticsRanking = query.get('ranking') || 'percentage';
      return await showStatistics(null, query.get('start'), query.get('end'));
    }
    const profile = location.hash.match(/^#\/profile\/([\w-]+)$/);
    if (profile) {
      const player = await api(`/api/profile/${profile[1]}`);
      if (nav !== navId) return;
      S.profile = { ...player, token: profile[1] };
      S.photoDraft = undefined;
      return renderProfile();
    }
    S.profile = null;
    if (!S.me) {
      // Trust the last known sign-in so the first screen paints at once; verify in the background.
      let saved = null;
      try { saved = JSON.parse(readLocal('slice.me') ?? 'null'); } catch {}
      if (saved?.organizer) {
        S.me = saved;
        api('/api/me').then((me) => {
          store('slice.me', JSON.stringify(me));
          if (!me.organizer) { S.me = me; route(); }
        }).catch(() => {});
      } else {
        S.me = await api('/api/me');
        if (nav !== navId) return;
        store('slice.me', JSON.stringify(S.me));
      }
    }
    if (nav !== navId) return;
    const hash = location.hash.slice(1) || '/';
    const viewToken = readLocal('slice.viewToken');
    if (!S.me.organizer && viewToken && isStandalone()) return location.replace(`/v/${viewToken}`);
    if (!S.me.organizer) return renderLogin();
    if (!seen('intro')) return renderIntro();
    let m;
    if (hash === '/' || hash === '/login') return await showHome();
    if (hash === '/players') return await showPlayers();
    if (hash === '/settings') return renderSettings();
    if (hash === '/statistics') return await showStatistics();
    if ((m = hash.match(/^\/statistics\/(\d{4}-\d{2})$/))) return await showStatistics(m[1]);
    if ((m = hash.match(/^\/statistics\/(\d{4}-\d{2}-\d{2})\/(\d{4}-\d{2}-\d{2})$/))) return await showStatistics(null, m[1], m[2]);
    if (hash === '/history') return await showHistory(today());
    if ((m = hash.match(/^\/history\/(\d{4}-\d{2})$/))) return await showHistory(`${m[1]}-01`, true);
    if ((m = hash.match(/^\/history\/(\d{4}-\d{2}-\d{2})$/))) return await showHistory(m[1]);
    if (hash === '/day/new') return await showNewDay();
    if ((m = hash.match(/^\/day\/(\d+)\/awards\/(player|pair)$/))) return await showAward(+m[1], m[2]);
    if ((m = hash.match(/^\/day\/(\d+)\/match\/(\d+)$/))) return await showMatch(+m[1], +m[2]);
    if ((m = hash.match(/^\/day\/(\d+)(?:\/(courts|standings|activity|setup))?$/))) return await showDay(+m[1], m[2] || 'courts');
    go('#/');
  } catch (err) {
    if (nav !== navId) return;
    if (err.status === 401) return;
    paint(h`${topbar({ back: '#/', title: '' })}<div class="wrap">${empty('Couldn’t load that', err.message, h`<button class="btn btn-dark" data-act="retryRoute">Try again</button>`)}</div>`);
  }
}
window.addEventListener('hashchange', route);

// ---------- Event delegation ----------
const ACT = {};
const FORM = {};
const CHANGE = {};
const BIND = {};

document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-act]');
  if (!el || el.disabled) return;
  if (el.dataset.act === 'overlay' && e.target !== el) return; // clicks inside the sheet
  const fn = ACT[el.dataset.act];
  if (!fn) return;
  e.preventDefault();
  Promise.resolve()
    .then(() => {
      const result = fn(el.dataset, el, e);
      if (result && typeof result.then === 'function' && el instanceof HTMLButtonElement) {
        el.disabled = true;
        el.setAttribute('aria-busy', 'true');
        result.finally(() => { el.disabled = false; el.removeAttribute('aria-busy'); }).catch(() => {});
      }
      return result;
    })
    .catch((err) => err.status !== 401 && toast(err.message, true));
});
ACT.retryRoute = () => { connection(); route(); };

document.addEventListener('submit', (e) => {
  const f = e.target.closest('form[data-form]');
  if (!f) return;
  e.preventDefault();
  const errBox = f.querySelector('[data-error]') ?? f.parentElement?.querySelector(':scope > [data-error]');
  if (errBox) errBox.hidden = true;
  const btn = f.querySelector('button[type=submit]');
  if (btn) btn.disabled = true;
  Promise.resolve()
    .then(() => FORM[f.dataset.form](Object.fromEntries(new FormData(f)), f))
    .catch((err) => {
      if (err.status === 401 && f.dataset.form !== 'login' && f.dataset.form !== 'password') return;
      if (errBox) {
        errBox.textContent = err.message;
        errBox.hidden = false;
      } else toast(err.message, true);
    })
    .finally(() => btn && (btn.disabled = false));
});

document.addEventListener('change', (e) => {
  const el = e.target.closest('[data-change]');
  if (el) CHANGE[el.dataset.change]?.(el.dataset, el);
});
document.addEventListener('input', (e) => {
  const el = e.target.closest('[data-bind]');
  if (el) BIND[el.dataset.bind]?.(el.dataset, el);
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && S.modal) ACT.closeModal();
  if (e.key === 'Tab' && S.modal) {
    const focusable = [...$modal.querySelectorAll('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href]')];
    if (!focusable.length) return;
    const first = focusable[0];
    const last = focusable.at(-1);
    if (e.shiftKey && (document.activeElement === first || !$modal.contains(document.activeElement))) {
      e.preventDefault(); last.focus();
    } else if (!e.shiftKey && (document.activeElement === last || !$modal.contains(document.activeElement))) {
      e.preventDefault(); first.focus();
    }
  }
});

// ---------- Sign-in ----------
function renderLogin() {
  const setup = S.me.setupNeeded;
  if (location.hash !== '#/login') history.replaceState(null, '', '#/login');
  paint(h`<div class="signin photo">
    <div class="head">${brandTitle()}<p class="sub">Sridhar’s Tennis Academy</p></div>
    <form class="glass stack" data-form="${setup ? 'setup' : 'login'}">
      <label class="field on-glass" for="pw"><span>${setup ? 'Create a club password' : 'Club password'}</span></label>
      <div class="pw-row">
        <input class="glass-input" id="pw" type="password" name="password"
          autocomplete="${setup ? 'new-password' : 'current-password'}" required ${setup ? 'minlength=6' : ''}>
        <button class="go" type="submit" aria-label="${setup ? 'Save password' : 'Sign in'}">${I.arrow}</button>
      </div>
      <div class="error" data-error hidden></div>
      <a class="foot small install-link" href="/install">Get ${APP_NAME} on your phone</a>
      <p class="foot small">${readLocal('slice.viewToken') ? h`Just following along? <a href="/v/${readLocal('slice.viewToken')}">Open the live view</a>` : 'Just following along? Open the view link from your group chat.'}</p>
    </form>
  </div>`);
}

FORM.login = async ({ password }) => {
  await api('/api/login', { method: 'POST', body: { password } });
  S.me = { organizer: true, setupNeeded: false };
  store('slice.me', JSON.stringify(S.me));
  go('#/');
};
FORM.setup = async ({ password }) => {
  await api('/api/setup', { method: 'POST', body: { password } });
  S.me = { organizer: true, setupNeeded: false };
  store('slice.me', JSON.stringify(S.me));
  go('#/');
};
ACT.logout = async () => {
  await api('/api/logout', { method: 'POST' });
  S.me = { organizer: false, setupNeeded: false };
  store('slice.me', JSON.stringify(S.me));
  CACHE.clear();
  go('#/login');
};

// ---------- Home ----------
async function showHome() {
  await fresh('home', () => Promise.all([api('/api/days'), api('/api/players')]), ([days, players]) => {
    renderHome(days, players);
    // Warm the screens people open next; Home already has the player list.
    CACHE.set('players', { data: players, json: JSON.stringify(players) });
    for (const d of days.slice(0, 3)) prefetch(`day:${d.id}`, `/api/days/${d.id}`);
  });
}

function renderHome(days, players) {
  const byDate = new Map();
  for (const day of days) if (!byDate.has(day.date)) byDate.set(day.date, day);
  const todays = byDate.get(today());
  const start = new Date();
  start.setDate(start.getDate() - 3);
  const week = Array.from({ length: 7 }, (_, i) => {
    const d = new Date(start);
    d.setDate(start.getDate() + i);
    return d;
  });
  const hour = new Date().getHours();
  const greet = hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';

  paint(h`<div class="wrap">
    <header class="hero photo" style="${photo('hero-home.jpg')}">
      <div class="bar">${wordmark()}<span class="grow"></span>
        <a class="circle glass" href="#/settings" aria-label="Settings">${I.gear}</a></div>
      <div class="title-block">
        <h1>${greet}</h1>
      </div>
      <div class="week">${week.map((d) => {
        const key = iso(d);
        const s = byDate.get(key);
        const cls = `d ${key === today() ? 'on' : ''} ${s ? 'has' : ''}`;
        const inner = h`<span>${d.toLocaleDateString(undefined, { weekday: 'short' })}</span><span class="n">${d.getDate()}</span><span class="dot"></span>`;
        return h`<a class="${cls}" href="#/history/${key}" aria-label="View ${fmtDate(key, { weekday: 'long', day: 'numeric', month: 'long' })}${s ? ` · ${s.title}` : ''}">${inner}</a>`;
      })}</div>
      <a class="hero-history-link" href="#/history/${today()}">${I.cal} Browse match history ${I.arrow}</a>
    </header>

    <div style="margin-top:16px">
      ${todays
        ? h`<a class="btn btn-dark cta btn-block" href="#/day/${todays.id}"><span>Open today’s session</span><span class="arrow">${I.arrow}</span></a>`
        : h`<a class="btn btn-lime cta btn-block" href="#/day/new"><span>Start today’s session</span><span class="arrow">${I.arrow}</span></a>`}
    </div>

    <div class="install-slot">${installTip()}</div>
    ${checklist(days, players)}
    <a class="report-download" href="#/statistics">${I.chart}<span>Player statistics<small class="muted" style="display:block">All-time records & player standings</small></span>${I.arrow}</a>
    <div class="section-head"><h2>Recent sessions</h2><a class="section-link" href="#/history/${today()}">View all dates</a></div>
    ${days.length ? h`<div class="stack">${days.slice(0, 4).map(sessionCard)}</div>` : empty('No sessions yet', 'Start one when players arrive.')}
  </div>
  ${homeTabs('home')}`);
}

function sessionCard(d) {
  return h`<a class="card session" href="#/day/${d.id}">
    <div class="info">
      <div class="row between"><h3>${d.title}</h3><span class="pill ${d.finishedAt ? 'done' : d.liveCount ? 'live' : ''}">${d.finishedAt ? 'Ended' : d.liveCount ? 'Live' : 'In progress'}</span></div>
      <span class="meta">${I.cal}${fmtDate(d.date)}${sessionTime(d) ? ` · ${sessionTime(d)}` : ''}</span>
      ${d.finishedAt ? h`<span class="pill done">Finished</span>` : ''}
      <span class="meta">${I.court}${FORMATS[d.format].short} · ${d.completedCount}/${d.matchCount} played</span>
      ${d.scorer ? h`<span class="meta">${I.scorer}${d.scorer}</span>` : ''}
      <span class="star">${I.star}${d.potd.length ? d.potd.join(' & ') : 'Pending'}</span>
    </div>
    <div class="thumb photo" style="${photo(`court-${(d.id % 3) + 1}.jpg`)}"></div>
  </a>`;
}

// ---------- History ----------
const validHistoryDate = (value) => /^\d{4}-\d{2}-\d{2}$/.test(value) && iso(new Date(`${value}T12:00:00`)) === value;
const monthDate = (month, offset) => {
  const d = new Date(`${month}-01T12:00:00`);
  d.setMonth(d.getMonth() + offset);
  return iso(d);
};

async function showHistory(date, selectLatest = false) {
  if (!validHistoryDate(date)) return go(`#/history/${today()}`);
  const nav = navId;
  const month = date.slice(0, 7);
  await fresh(`history:${month}`, () => Promise.all([api(`/api/days?month=${month}`), api(`/api/monthly?month=${month}`)]), ([days, monthly]) => {
    S.history = { date: selectLatest && days.length ? days[0].date : date, days, monthly, views: null, error: null };
    renderHistory();
  });
  if (nav !== navId || !S.history) return;
  const selected = S.history.days.filter((day) => day.date === S.history.date);
  if (!selected.length) return;
  try {
    const views = await Promise.all(selected.map((day) => api(`/api/days/${day.id}`)));
    if (nav !== navId) return;
    S.history.views = views;
    renderHistory();
  } catch (err) {
    if (nav !== navId) return;
    S.history.error = err.message;
    renderHistory();
  }
}

function historyMatch(m, view) {
  const players = (ids) => ids.map((id) => view.people[id] ?? 'Player').join(' & ');
  const status = { completed: 'Final', live: 'Live', scheduled: 'Scheduled', incomplete: 'Stopped' }[m.status];
  const score = m.score ?? (m.points ? scoreFromState(replay(view.day.format, m.points)) : null);
  return h`<li class="history-match">
    <div class="history-match-top"><span>Court ${m.court} · ${m.kind === 'doubles' ? 'Doubles' : 'Singles'}</span><span class="pill ${m.status === 'completed' ? 'done' : m.status === 'live' ? 'live' : ''}">${status}</span></div>
    <div class="history-teams"><span class="${m.winner === 'A' ? 'history-winner' : ''}">${players(m.teamA)}</span><span class="history-score">${score ? formatScore(score) : '—'}</span><span class="${m.winner === 'B' ? 'history-winner' : ''}">${players(m.teamB)}</span></div>
    ${m.incompleteReason ? h`<p class="incomplete-reason">Reason: ${m.incompleteReason}</p>` : ''}
    ${commentButton(view, m, { history: true })}
  </li>`;
}

function historySession(day, view) {
  const matches = view?.matches ?? [];
  return h`<section class="card history-session">
    <div class="row between"><div><span class="eyebrow history-eyebrow">SESSION</span><h3>${day.title}</h3></div><a class="circle" href="#/day/${day.id}" aria-label="Open ${day.title}">${I.arrow}</a></div>
    <div class="row wrap-row history-tags"><span class="pill">${FORMATS[day.format].short}</span><span class="pill">${day.playerCount} players</span><span class="pill">${day.completedCount}/${day.matchCount} finished</span>${day.finishedAt ? h`<span class="pill done">Session complete</span>` : ''}${sessionTime(day) ? h`<span class="pill">${sessionTime(day)}</span>` : ''}</div>
    ${day.potd.length ? h`<p class="history-potd">${I.trophy} Player of the Day · ${day.potd.join(' & ')}</p>` : ''}
    ${day.finishedAt && day.pair?.length ? h`<p class="history-potd">${I.trophy} Pair of the Day · ${day.pair.join(', ')}</p>` : ''}
    ${day.finishedAt ? h`<div class="row wrap-row"><a class="btn btn-light btn-sm" href="#/day/${day.id}/awards/player">Player award</a><a class="btn btn-light btn-sm" href="#/day/${day.id}/awards/pair">Pair award</a></div>` : ''}
    <a class="history-open" href="/api/days/${day.id}/report.pdf" download>${I.download} Download daily PDF</a>
    ${view ? commentButton(view, null, { history: true }) : ''}
    ${view ? (matches.length ? h`<ol class="list">${matches.map((m) => historyMatch(m, view))}</ol>` : h`<p class="muted small">No matches recorded yet.</p>`)
      : S.history.error ? h`<p class="muted small">Match details could not load.</p>` : h`<div class="history-detail-loading" aria-label="Loading matches"><div class="skeleton"></div><div class="skeleton"></div></div>`}
    <a class="history-open" href="#/day/${day.id}">Open full session ${I.arrow}</a>
  </section>`;
}

function renderHistory() {
  const { date, days, monthly, views, error } = S.history;
  const month = date.slice(0, 7);
  const first = new Date(`${month}-01T12:00:00`);
  const monthLabel = first.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
  const leading = (first.getDay() + 6) % 7;
  const count = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
  const dates = [...Array(leading).fill(null), ...Array.from({ length: count }, (_, i) => i + 1)];
  while (dates.length % 7) dates.push(null);
  const grouped = new Map();
  for (const day of days) grouped.set(day.date, [...(grouped.get(day.date) ?? []), day]);
  const selected = grouped.get(date) ?? [];
  const completed = days.reduce((n, day) => n + day.completedCount, 0);
  const previous = monthDate(month, -1).slice(0, 7);
  const next = monthDate(month, 1).slice(0, 7);

  paint(h`${topbar({ back: '#/', title: 'Match history' })}
    <div class="wrap history-page">
      <header class="history-hero photo" style="${photo('hero-day.jpg')}">
        <span class="eyebrow">MATCH ARCHIVE</span><h1>Every day of play.</h1>
        <p>${days.length} session${days.length === 1 ? '' : 's'} · ${completed} finished match${completed === 1 ? '' : 'es'} this month</p>
      </header>
      ${monthlyPlayerCard(monthly, monthLabel)}
      <section class="card history-calendar" aria-label="Session calendar">
        <div class="history-month"><a class="circle" href="#/history/${previous}" aria-label="Previous month">${I.back}</a><h2>${monthLabel}</h2><a class="circle next" href="#/history/${next}" aria-label="Next month">${I.back}</a></div>
        <label class="history-month-jump"><span>Jump to month</span><input type="month" value="${month}" data-change="historyMonth" aria-label="Jump to month"></label>
        <div class="history-grid">${['M', 'T', 'W', 'T', 'F', 'S', 'S'].map((label) => h`<span class="history-weekday">${label}</span>`)}
          ${dates.map((n) => {
            if (!n) return h`<span class="history-blank" aria-hidden="true"></span>`;
            const key = `${month}-${String(n).padStart(2, '0')}`;
            const sessions = grouped.get(key)?.length ?? 0;
            return h`<a href="#/history/${key}" class="history-date ${key === date ? 'selected' : ''} ${key === today() ? 'today' : ''}" ${key === today() ? raw('aria-current="date"') : ''} aria-label="${fmtDate(key, { weekday: 'long', day: 'numeric', month: 'long' })}${sessions ? `, ${sessions} session${sessions > 1 ? 's' : ''}` : ', no sessions'}"><span>${n}</span><i class="${sessions ? 'has-session' : ''}"></i></a>`;
          })}</div>
        <a class="history-today" href="#/history/${today()}">Jump to today ${I.arrow}</a>
      </section>
      <div class="section-head history-date-head"><div><span class="history-date-label">SELECTED DATE</span><h2>${fmtDate(date, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}</h2></div><span class="count">${selected.length} session${selected.length === 1 ? '' : 's'}</span></div>
      ${selected.length ? h`<div class="stack">${selected.map((day, i) => historySession(day, views?.[i]))}</div>`
        : empty('No play recorded', 'Choose a marked date to see its matches and results.', date === today() ? h`<a class="btn btn-dark" href="#/day/new">Start today’s session</a>` : '')}
      ${error ? h`<div class="error history-error">${error} <button class="btn btn-light btn-sm" data-act="retryRoute">Retry</button></div>` : ''}
      ${grouped.size ? h`<div class="section-head"><h2>Dates this month</h2><span class="count">${grouped.size}</span></div><div class="card history-date-list">${[...grouped.entries()].map(([key, sessions]) => h`<a href="#/history/${key}" class="history-date-row"><span>${fmtDate(key, { weekday: 'short', day: 'numeric', month: 'short' })}</span><strong>${sessions.length} session${sessions.length === 1 ? '' : 's'} · ${sessions.reduce((n, s) => n + s.completedCount, 0)} results</strong>${I.arrow}</a>`)}</div>` : ''}
    </div>`);
}

function monthlyPlayerCard(monthly, monthLabel) {
  if (!monthly) return '';
  const renderAward = (label, award, metric) => {
    const names = award.winners?.map((w) => w.name).join(' · ');
    const value = award.winners?.[0]?.[metric] ?? 0;
    const unit = metric === 'gamesWon' ? 'games won' : 'matches won';
    return h`<div class="monthly-award"><div class="row between"><span class="eyebrow">${label}</span><span class="pill ${award.status === 'awarded' ? 'done' : ''}">${award.status === 'awarded' ? `${value} ${unit}` : 'Pending'}</span></div><strong>${names || `Needs ${MIN_PARTICIPATION_DAYS} distinct tennis days`}</strong>${names ? h`<span class="meta">${award.winners[0].participationDays} days · ${award.winners.length > 1 ? 'Shared tie' : 'Leader'}</span>` : ''}</div>`;
  };
  return h`<section class="card monthly-card"><div class="row between"><div><span class="eyebrow">${monthLabel.toUpperCase()}</span><h2>Player of the Month</h2></div><span class="count">${monthly.sessionCount} tennis day${monthly.sessionCount === 1 ? '' : 's'}</span></div><p class="note">Minimum ${MIN_PARTICIPATION_DAYS} distinct participation days. See both fair ways to crown the month.</p>${renderAward('Most games won', monthly.awards.games, 'gamesWon')}${renderAward('Most matches won', monthly.awards.matches, 'matchWins')}<a class="history-open" href="#/statistics/${monthly.month}">See all player statistics ${I.arrow}</a></section>`;
}
CHANGE.historyMonth = (_, el) => {
  if (/^\d{4}-(0[1-9]|1[0-2])$/.test(el.value)) go(`#/history/${el.value}`);
};

// ---------- All-player period statistics ----------
async function showStatistics(month, start, end) {
  if (month) {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new Error('Choose a valid month.');
    start = `${month}-01`;
    const last = new Date(`${monthDate(month, 1)}T12:00:00`);
    last.setDate(last.getDate() - 1);
    end = iso(last);
  }
  const query = new URLSearchParams({ ranking: S.statisticsRanking });
  if (start || end) { query.set('start', start || ''); query.set('end', end || ''); }
  const base = S.reportToken ? `/api/reports/${S.reportToken}` : '/api/statistics';
  await fresh(`statistics:${base}:${query}`, () => api(`${base}?${query}`), (data) => {
    S.statistics = { ...data, month };
    renderStatistics();
  });
}

function renderStatistics() {
  const { month, start, end, allTime, standings, sessionCount, completedMatches, ranking } = S.statistics;
  const allHref = S.reportToken ? `#/report/${S.reportToken}` : '#/statistics';
  const query = new URLSearchParams({ ranking });
  if (!allTime) { query.set('start', start); query.set('end', end); }
  const pdf = `${S.reportToken ? `/api/reports/${S.reportToken}` : '/api/statistics'}/report.pdf?${query}`;
  const dateLabel = (date) => fmtDate(date, { day: 'numeric', month: 'short', year: 'numeric' });
  const label = allTime ? 'All-time standings' : month ? fmtDate(start, { month: 'long', year: 'numeric' }) : `${dateLabel(start)} – ${dateLabel(end)}`;
  paint(h`${topbar({ back: '#/', title: 'Player statistics' })}<div class="wrap statistics-page">
    <header class="statistics-hero"><span class="eyebrow">EVERY PLAYER · EVERY RESULT</span><h1>Player statistics</h1><p>${allTime ? 'Every player’s record across all saved Tennis history.' : 'Player records for your selected period.'}</p>${allTime && start ? h`<p class="small statistics-rule">History covered: ${dateLabel(start)} – ${dateLabel(end)}</p>` : ''}</header>
    <div class="statistics-actions"><a class="btn btn-dark" href="${pdf}" download>${I.download} Download PDF</a><button class="btn btn-lime" data-act="shareStatistics">${I.share} Share report</button></div>
    ${S.reportToken ? h`<p class="note statistics-rule">Read-only player report. Share this link with the group; no sign-in needed.</p>` : ''}
    ${!allTime ? h`<a class="btn btn-lime btn-block statistics-all-time" href="${allHref}">View all-time player statistics</a>` : ''}
    <details class="card statistics-filter-panel" ${!allTime ? raw('open') : ''}><summary>Filter by month or custom dates</summary><div class="statistics-filters">
      <label class="field"><span>Choose a month</span><input type="month" value="${month || ''}" data-change="statisticsMonth"></label>
      <form data-form="statisticsPeriod"><p class="small muted">Or choose a custom period</p><div class="statistics-dates">
        <label class="field"><span>From</span><input type="date" name="start" value="${start || today()}" required></label>
        <label class="field"><span>To (inclusive)</span><input type="date" name="end" value="${end || today()}" required></label>
      </div><div class="error" data-error role="alert" hidden></div><button class="btn btn-dark btn-block" type="submit">Show statistics</button></form>
    </div></details>
    <section aria-labelledby="statistics-heading"><div class="section-head"><h2 id="statistics-heading">${label}</h2></div>
      <p class="muted small">${sessionCount} session${sessionCount === 1 ? '' : 's'} · ${completedMatches} completed match${completedMatches === 1 ? '' : 'es'} · ${standings.length} players</p>
      <div class="ranking-toggle" role="group" aria-label="Rank players by"><button class="btn ${ranking === 'percentage' ? 'btn-dark' : 'btn-light'}" data-act="statisticsRanking" data-ranking="percentage" aria-pressed="${ranking === 'percentage'}">Win percentage</button><button class="btn ${ranking === 'wins' ? 'btn-dark' : 'btn-light'}" data-act="statisticsRanking" data-ranking="wins" aria-pressed="${ranking === 'wins'}">Matches won</button></div>
      <p class="note statistics-rule" id="statistics-rule">Minimum ${STATISTICS_MIN_MATCHES} completed matches in this period to rank. ${ranking === 'percentage' ? 'Ranked by win percentage, then matches won.' : 'Ranked by matches won, then win percentage.'} Equal records share a rank. Players below the minimum are shown unranked.</p>
      ${!completedMatches ? h`<p class="card statistics-empty" role="status">${allTime ? 'No completed matches recorded yet. Player records will appear here as results are saved.' : 'No completed matches in this period. Choose another month or view all-time statistics.'}</p>` : ''}
      ${standings.length ? h`<p class="small muted statistics-scroll-hint">Swipe the table to see all columns →</p><div class="statistics-table-wrap" tabindex="0" role="region" aria-label="All player standings, scroll for more columns"><table class="statistics-table" aria-describedby="statistics-rule"><caption>${ranking === 'percentage' ? 'Win percentage' : 'Matches won'} · ${label}</caption><thead><tr><th scope="col">Rank</th><th scope="col">Player</th><th scope="col">Matches<br>played</th><th scope="col">Matches<br>won</th><th scope="col">Matches<br>lost</th><th scope="col">Win %</th><th scope="col">Games<br>won</th><th scope="col">Games<br>lost</th><th scope="col">Days<br>played</th></tr></thead><tbody>${standings.map((r) => h`<tr class="${r.rank === 1 ? 'statistics-leader' : ''}"><td>${r.rank ?? '—'}</td><th scope="row"><span class="statistics-player">${avatar(r)}<span>${r.name}${profileDetails(r)}${!r.eligible ? h`<small>${r.matchesPlayed}/15 matches · ${r.matchesNeeded} more to rank</small>` : ''}</span></span></th><td>${r.matchesPlayed}</td><td class="statistics-wins">${r.matchWins}</td><td>${r.matchLosses}</td><td>${r.matchesPlayed ? `${(r.winPct * 100).toFixed(1)}%` : '—'}</td><td>${r.gamesWon}</td><td>${r.gamesLost}</td><td>${r.participationDays}</td></tr>`)}</tbody></table></div>` : empty('No players yet', 'Add players to start tracking their records.')}
      <p class="note statistics-rule">Dates use the Tennis session date, including both endpoints. Only completed matches count. Doubles results count for each partner. Games include set matches only; match tiebreak points are not games. Players without completed matches remain unranked.</p>
    </section>
  </div>${S.reportToken ? '' : homeTabs('statistics')}`);
}
function statisticsPeriodHref(start, end) {
  if (!S.reportToken) return `#/statistics/${start}/${end}`;
  return `#/report/${S.reportToken}?${new URLSearchParams({ start, end, ranking: S.statisticsRanking })}`;
}
CHANGE.statisticsMonth = (_, el) => {
  if (/^\d{4}-(0[1-9]|1[0-2])$/.test(el.value)) {
    if (!S.reportToken) return go(`#/statistics/${el.value}`);
    const last = new Date(`${monthDate(el.value, 1)}T12:00:00`);
    last.setDate(last.getDate() - 1);
    go(statisticsPeriodHref(`${el.value}-01`, iso(last)));
  }
};
FORM.statisticsPeriod = ({ start, end }) => {
  if (!validHistoryDate(start) || !validHistoryDate(end)) throw new Error('Choose valid start and end dates.');
  if (start > end) throw new Error('End date must be on or after start date.');
  go(statisticsPeriodHref(start, end));
};
ACT.statisticsRanking = ({ ranking }) => {
  S.statisticsRanking = ranking;
  if (S.reportToken) {
    const view = S.statistics;
    go(view.allTime ? `#/report/${S.reportToken}?ranking=${ranking}` : statisticsPeriodHref(view.start, view.end));
  } else route();
};
async function shareUrl(title, url) {
  if (navigator.share) {
    try { await navigator.share({ title, url }); return; }
    catch (e) { if (e.name === 'AbortError') return; }
  }
  try { await navigator.clipboard.writeText(url); toast('Link copied'); }
  catch { prompt('Copy this link:', url); }
}
ACT.shareStatistics = async () => {
  const { token } = S.reportToken ? { token: S.reportToken } : await api('/api/statistics/share', { method: 'POST' });
  const query = new URLSearchParams({ ranking: S.statisticsRanking });
  if (!S.statistics.allTime) { query.set('start', S.statistics.start); query.set('end', S.statistics.end); }
  await shareUrl('Slice player statistics', `${location.origin}/#/report/${token}?${query}`);
};

// Profile photos are resized on the phone before being stored with the player.
function avatar(player, large = false, preview) {
  const src = preview === undefined ? player.photoUrl : preview;
  return h`<span class="player-avatar ${large ? 'large' : ''}">${src ? h`<img src="${src}" alt="${player.name} profile photo" loading="lazy">` : h`<span aria-hidden="true">${player.name.split(/\s+/).map((s) => s[0]).slice(0, 2).join('')}</span>`}</span>`;
}

function profileDetails({ gender, age }) {
  const label = [gender, age == null ? null : `Age ${age}`].filter(Boolean).join(' · ');
  return label ? h`<small class="profile-details">${label}</small>` : '';
}

function playerDetailFields({ gender, age } = {}) {
  return h`<div class="profile-fields">
    <label class="field"><span>Gender</span><select name="gender">
      <option value="">Not specified</option>${GENDERS.map((value) => h`<option value="${value}" ${value === gender ? 'selected' : ''}>${value}</option>`)}
    </select></label>
    <label class="field"><span>Age</span><input type="number" name="age" min="1" max="${MAX_PLAYER_AGE}" step="1" inputmode="numeric" value="${age ?? ''}"></label>
  </div>`;
}

function playerDetailsFromForm({ gender, age }) {
  return { gender: gender || null, age: age === '' ? null : Number(age) };
}

function photoEditor(player, self = false) {
  return h`<section class="card photo-editor"><h2>${self ? 'Your profile photo' : 'Edit player profile'}</h2>
    ${!self ? h`<label class="field"><span>Choose player</span><select data-change="photoPlayer">${S.players.map((p) => h`<option value="${p.id}" ${p.id === player.id ? 'selected' : ''}>${p.name}</option>`)}</select></label>` : ''}
    <div class="photo-preview">${avatar(player, true, S.photoDraft)}<div><strong>${player.name}</strong>${profileDetails(player)}</div></div>
    ${!self ? h`<form class="stack player-details-form" data-form="playerDetails" data-id="${player.id}">
      ${playerDetailFields(player)}
      <p class="small muted">Optional. These details appear with player profiles, including shared statistics and session leaderboards.</p>
      <div class="error" data-error role="alert" hidden></div>
      <button class="btn btn-lime" type="submit">Save profile details</button>
    </form>` : ''}
    <label class="btn btn-light photo-picker">Choose photo<input type="file" accept="image/*" data-change="profilePhoto" aria-label="Choose profile photo for ${player.name}"></label>
    <p class="small muted">Photo is cropped to a square. Preview it before saving.</p>
    <div class="statistics-actions"><button class="btn btn-lime" data-act="savePhoto" ${S.photoDraft === undefined ? 'disabled' : ''}>Save photo</button>${player.photoUrl ? h`<button class="btn btn-text" data-act="removePhoto">Remove photo</button>` : ''}</div>
    ${!self ? h`<button class="btn btn-dark btn-block" data-act="shareProfile">${I.share} Send private photo-upload link</button><p class="small muted">Send this link only to ${player.name}. Anyone with it can change this player’s photo.</p>` : h`<p class="small muted">This private link updates only your photo. Keep it to yourself.</p>`}
  </section>`;
}
const currentPhotoPlayer = () => S.profile || S.players.find((p) => p.id === S.photoPlayer) || S.players[0];
function renderProfile() {
  paint(h`<div class="wrap profile-page"><header class="statistics-hero">${wordmark(true)}<h1>Hi, ${S.profile.name}</h1><p>Make your player profile your own.</p></header>${photoEditor(S.profile, true)}</div>`);
}
CHANGE.photoPlayer = (_, el) => { S.photoPlayer = Number(el.value); S.photoDraft = undefined; renderPlayers(); };
CHANGE.profilePhoto = async (_, el) => {
  const file = el.files?.[0];
  if (!file) return;
  try {
    if (!file.type.startsWith('image/') || file.size > 10 * 1024 * 1024) throw new Error('Choose an image smaller than 10 MB.');
    const player = currentPhotoPlayer();
    const playerId = player.id;
    const editingScreen = screenKey;
    const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const canvas = document.createElement('canvas'); canvas.width = canvas.height = 256;
    const context = canvas.getContext('2d'); context.fillStyle = '#ffffff'; context.fillRect(0, 0, 256, 256);
    const size = Math.min(bitmap.width, bitmap.height);
    context.drawImage(bitmap, (bitmap.width - size) / 2, (bitmap.height - size) / 2, size, size, 0, 0, 256, 256); bitmap.close();
    if (screenKey !== editingScreen || currentPhotoPlayer()?.id !== playerId) return;
    S.photoDraft = canvas.toDataURL('image/jpeg', .85);
    S.profile ? renderProfile() : renderPlayers();
  } catch (err) { toast(err.message || 'Could not open this photo. Try JPEG or PNG.', true); }
};
async function savePhoto(photo) {
  const player = currentPhotoPlayer();
  const endpoint = S.profile ? `/api/profile/${S.profile.token}` : `/api/players/${player.id}/photo`;
  const updated = await api(endpoint, { method: 'POST', body: { photo } });
  S.photoDraft = undefined;
  S.players = S.players.map((p) => p.id === updated.id ? { ...p, ...updated } : p);
  if (S.profile) { S.profile = { ...S.profile, ...updated }; renderProfile(); } else renderPlayers();
  toast(photo ? 'Profile photo saved' : 'Profile photo removed');
}
ACT.savePhoto = () => S.photoDraft !== undefined && savePhoto(S.photoDraft);
ACT.removePhoto = () => savePhoto(null);
ACT.shareProfile = async () => {
  const player = currentPhotoPlayer();
  const { token } = await api(`/api/players/${player.id}/profile-link`, { method: 'POST' });
  await shareUrl(`${player.name} - private profile photo link`, `${location.origin}/#/profile/${token}`);
};

// ---------- Players ----------
async function showPlayers() {
  await fresh('players', () => api('/api/players'), (players) => {
    S.players = players;
    renderPlayers();
  });
}

function renderPlayers() {
  const active = S.players.filter((p) => !p.archived);
  const archived = S.players.filter((p) => p.archived);
  const row = (p) =>
    S.editingPlayer === p.id
      ? h`<li><form class="player-row" data-form="renamePlayer" data-id="${p.id}">
          <input type="text" name="name" value="${p.name}" maxlength="40" required autofocus aria-label="Player name">
          <button class="btn btn-lime btn-sm" type="submit">Save</button>
          <button class="circle" type="button" data-act="cancelEdit" aria-label="Cancel">${I.x}</button>
        </form><div class="error" data-error hidden style="margin-bottom:10px"></div></li>`
      : h`<li class="player-row ${p.archived ? 'archived' : ''}">
          ${avatar(p)}<span class="name">${p.name}${profileDetails(p)}</span>
          <button class="btn btn-light btn-sm" data-act="editProfile" data-id="${p.id}" aria-label="Edit profile for ${p.name}">Profile</button>
          ${p.archived
            ? h`<button class="btn btn-light btn-sm" data-act="archivePlayer" data-id="${p.id}" data-on="0">Restore</button>`
            : h`<button class="circle" data-act="editPlayer" data-id="${p.id}" aria-label="Rename ${p.name}">${I.pencil}</button>
               <button class="btn btn-text btn-sm" data-act="archivePlayer" data-id="${p.id}" data-on="1">Archive</button>`}
        </li>`;
  paint(h`${topbar({ back: '#/', title: 'Players' })}
  <div class="wrap">
    <a class="report-download" href="#/statistics">${I.chart}<span>Player statistics<small class="muted" style="display:block">View every player’s full historical record</small></span>${I.arrow}</a>
    ${S.players.length ? photoEditor(currentPhotoPlayer()) : ''}
    <form class="stack" data-form="addPlayer">
      <label class="field"><span>Add a player</span><input id="newPlayer" type="text" name="name" maxlength="40" required autocomplete="off"></label>
      ${playerDetailFields()}
      <div class="error" data-error role="alert" hidden></div>
      <button class="btn btn-lime" type="submit">Add player</button>
    </form>
    <div class="section-head"><h2>Squad</h2><span class="count">${active.length}</span></div>
    ${active.length ? h`<ul class="list card">${active.map(row)}</ul>` : empty('No players yet', 'Add the regulars once.')}
    ${archived.length ? h`<div class="section-head"><h2>Archived</h2><span class="count">${archived.length}</span></div><ul class="list card">${archived.map(row)}</ul>` : ''}
  </div>
  ${homeTabs('players')}`);
}

FORM.addPlayer = async (fields) => {
  const nav = navId;
  const p = await api('/api/players', { method: 'POST', body: { name: fields.name, ...playerDetailsFromForm(fields) } });
  if (nav !== navId) return;
  S.players.push(p);
  S.players.sort((a, b) => a.archived - b.archived || a.name.localeCompare(b.name));
  renderPlayers();
  toast(`${p.name} added`);
  document.getElementById('newPlayer')?.focus();
};
FORM.playerDetails = async (fields, form) => {
  const nav = navId;
  const p = await api(`/api/players/${form.dataset.id}`, { method: 'PATCH', body: playerDetailsFromForm(fields) });
  if (nav !== navId) return;
  S.players = S.players.map((player) => player.id === p.id ? p : player);
  if (currentPhotoPlayer()?.id === p.id) renderPlayers();
  toast('Profile details saved');
};
FORM.renamePlayer = async ({ name: n }, f) => {
  const p = await api(`/api/players/${f.dataset.id}`, { method: 'PATCH', body: { name: n } });
  S.players = S.players.map((x) => (x.id === p.id ? p : x));
  S.editingPlayer = null;
  renderPlayers();
  toast('Renamed');
};
FORM.password = async ({ current, next }, f) => {
  await api('/api/password', { method: 'POST', body: { current, next } });
  f.reset();
  toast('Password changed');
};
ACT.editPlayer = ({ id }) => {
  S.editingPlayer = +id;
  renderPlayers();
};
ACT.editProfile = ({ id }) => {
  S.photoPlayer = Number(id);
  S.photoDraft = undefined;
  S.editingPlayer = null;
  renderPlayers();
  const editor = document.querySelector('.photo-editor');
  editor?.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
  editor?.querySelector('select[name=gender]')?.focus({ preventScroll: true });
};
ACT.cancelEdit = () => {
  S.editingPlayer = null;
  renderPlayers();
};
ACT.archivePlayer = async ({ id, on }) => {
  const p = await api(`/api/players/${id}`, { method: 'PATCH', body: { archived: on === '1' } });
  S.players = S.players.map((x) => (x.id === p.id ? p : x));
  renderPlayers();
  toast(p.archived ? `${p.name} archived` : `${p.name} restored`);
};

// ---------- New day ----------
async function showNewDay() {
  await fresh('players', () => api('/api/players'), (players) => {
    S.players = players;
    S.draft ??= { date: today(), title: '', format: 'set', courts: 2, playerIds: [], scorer: readLocal('slice.lastScorer') ?? '', startTime: '', endTime: '' };
    renderNewDay();
  });
}

const formatCards = (current, change, nameAttr) =>
  h`<div class="formats">${[['set', '6', 'games'], ['mtb', '10', 'points']].map(([id, big, unit]) => h`<label class="format">
    <input type="radio" name="${nameAttr}" value="${id}" ${current === id ? 'checked' : ''} data-change="${change}">
    <span class="big">${big}</span><strong>${FORMATS[id].short}</strong><span class="muted">${id === 'set' ? 'Tiebreak at 5–5' : 'Win by 2'}</span>
  </label>`)}</div>`;

function renderNewDay() {
  const d = S.draft;
  const active = S.players.filter((p) => !p.archived);
  const n = d.playerIds.length;
  paint(h`${topbar({ back: '#/', title: 'New Tennis' })}
  <div class="wrap">
    <div class="card stack">
      <div class="row" style="gap:12px">
        <label class="field grow"><span>Date</span><input type="date" value="${d.date}" data-bind="draft" data-key="date"></label>
        <div class="field"><span>Courts</span>
          <div class="stepper"><button type="button" data-act="draftCourts" data-d="-1" aria-label="Fewer courts">−</button>
          <output>${d.courts}</output><button type="button" data-act="draftCourts" data-d="1" aria-label="More courts">+</button></div></div>
      </div>
      <label class="field"><span>Title</span>
        <input type="text" maxlength="60" value="${d.title}" placeholder="${fmtDate(d.date, { weekday: 'long' })} Tennis" data-bind="draft" data-key="title"></label>
      <div class="row session-times"><label class="field grow"><span>Starts</span><input type="time" value="${d.startTime}" data-bind="draft" data-key="startTime"></label><label class="field grow"><span>Ends</span><input type="time" value="${d.endTime}" data-bind="draft" data-key="endTime"></label></div>
      <label class="field"><span>Scoring today</span>
        <input type="text" maxlength="40" value="${d.scorer}" list="scorerNames" data-bind="draft" data-key="scorer" autocomplete="off"></label>
      <datalist id="scorerNames">${active.map((p) => h`<option value="${p.name}">`)}</datalist>
    </div>

    <div class="section-head"><h2>Format</h2></div>
    ${formatCards(d.format, 'draftFormat', 'format')}

    <div class="section-head"><h2>Who’s here</h2><span class="count">${n}</span></div>
    ${active.length
      ? h`<div class="chips">${active.map((p) => h`<button type="button" class="chip" aria-pressed="${d.playerIds.includes(p.id)}" data-act="draftToggle" data-id="${p.id}"><span class="tick">${I.check}</span>${p.name}</button>`)}</div>
        <div class="row" style="margin-top:6px"><button class="btn btn-text btn-sm" data-act="draftAll">All</button><button class="btn btn-text btn-sm" data-act="draftNone">None</button></div>`
      : ''}
    <label class="field" for="quickAdd" style="margin-top:14px"><span>Someone new</span></label>
    <form class="row" data-form="quickAdd">
      <input id="quickAdd" type="text" name="name" maxlength="40" required autocomplete="off">
      <button class="btn btn-light" type="submit">Add</button>
    </form>
    <div class="error" data-error hidden id="quickAddError" style="margin-top:10px"></div>
    <div style="margin-top:22px">${cta(n < 2 ? 'Pick at least 2 players' : `Start with ${n} players`, `data-act="createDay" ${n < 2 ? 'disabled' : ''}`)}</div>
  </div>`);
}

BIND.draft = ({ key }, el) => {
  S.draft[key] = el.value;
};
CHANGE.draftFormat = (_, el) => {
  S.draft.format = el.value;
};
ACT.draftCourts = ({ d }) => {
  S.draft.courts = Math.min(12, Math.max(1, S.draft.courts + Number(d)));
  renderNewDay();
};
ACT.draftToggle = ({ id }) => {
  const ids = S.draft.playerIds;
  S.draft.playerIds = ids.includes(+id) ? ids.filter((x) => x !== +id) : [...ids, +id];
  renderNewDay();
};
ACT.draftAll = () => {
  S.draft.playerIds = S.players.filter((p) => !p.archived).map((p) => p.id);
  renderNewDay();
};
ACT.draftNone = () => {
  S.draft.playerIds = [];
  renderNewDay();
};
FORM.quickAdd = async ({ name: n }) => {
  try {
    const p = await api('/api/players', { method: 'POST', body: { name: n } });
    S.players.push(p);
    S.players.sort((a, b) => a.name.localeCompare(b.name));
    S.draft.playerIds.push(p.id);
    renderNewDay();
    document.querySelector('[data-form=quickAdd] input')?.focus();
  } catch (err) {
    const box = document.getElementById('quickAddError');
    box.textContent = err.message;
    box.hidden = false;
  }
};
ACT.createDay = async () => {
  const day = await api('/api/days', { method: 'POST', body: S.draft });
  if (S.draft.scorer) store('slice.lastScorer', S.draft.scorer);
  S.draft = null;
  S.plan = null;
  go(`#/day/${day.id}`);
};

// ---------- Day ----------
async function loadDay(id) {
  S.view = await api(`/api/days/${id}`);
  CACHE.set(`day:${id}`, { data: S.view, json: JSON.stringify(S.view) });
  return S.view;
}

async function showDay(id, tab) {
  if (S.view?.day.id !== id) S.plan = null;
  S.route = { id, tab };
  // Switching tabs inside a session reuses what is already on screen.
  if (S.view?.day.id === id && !CACHE.has(`day:${id}`)) CACHE.set(`day:${id}`, { data: S.view, json: JSON.stringify(S.view) });
  await fresh(`day:${id}`, () => api(`/api/days/${id}`), (view) => {
    S.view = view;
    if (!S.modal) renderDay();
    else refreshCommentList(view);
  });
}

function dayHero(publicView = false) {
  const { day } = S.view;
  return h`<header class="hero photo" style="${photo(publicView ? 'hero-public.jpg' : 'hero-day.jpg')};min-height:250px">
    <div class="bar">
      ${publicView ? wordmark() : h`<a class="circle glass" href="#/" aria-label="Home">${I.back}</a>`}
      <span class="grow"></span>
      ${publicView ? h`<span class="pill glass">View only</span>` : h`<div class="row hero-actions"><a class="circle glass" href="#/day/${day.id}/setup" aria-label="Edit Tennis">${I.pencil}</a><button class="circle glass" data-act="share" aria-label="Share player link">${I.share}</button></div>`}
    </div>
    <div class="title-block">
      <h1>${day.title}</h1>
      <div class="row wrap-row" style="gap:6px;margin-top:12px">
        <span class="pill glass">${fmtDate(day.date)}</span>
        ${sessionTime(day) ? h`<span class="pill glass">${I.log} ${sessionTime(day)}</span>` : ''}
        ${day.finishedAt ? h`<span class="pill glass">${I.check} Finished</span>` : ''}
        <span class="pill glass">${day.formatInfo.short}</span>
        <span class="pill glass">${day.courts} court${day.courts > 1 ? 's' : ''}</span>
        <span class="pill glass">${S.view.present.length} players</span>
        ${day.scorer ? h`<span class="pill glass" aria-label="Scoring today: ${day.scorer}">${I.scorer} ${day.scorer}</span>` : ''}
      </div>
    </div>
  </header>`;
}

function renderDay() {
  const { tab } = S.route;
  const body = { courts: courtsTab, standings: standingsTab, activity: activityTab, setup: setupTab }[tab]();
  paint(h`<div class="wrap">${dayHero()}${sessionControl()}<a class="report-download" href="/api/days/${S.view.day.id}/report.pdf" download>${I.download}<span>Download daily report</span><strong>PDF</strong></a>${commentButton(S.view)}${body}</div>${dayTabs(S.view.day.id, tab)}`);
}

function sessionControl() {
  const { day, matches } = S.view;
  if (day.finishedAt) return h`<section class="card session-finished"><span class="eyebrow">TENNIS STOPPED</span><h2>Celebrate the day</h2><p>Final results are saved. Reopen from Setup if you need to make a correction.</p><div class="row wrap-row"><a class="btn btn-lime" href="#/day/${day.id}/awards/player">Player of the Day ${I.arrow}</a><a class="btn btn-light" href="#/day/${day.id}/awards/pair">Pair of the Day ${I.arrow}</a></div></section>`;
  const live = matches.filter((m) => m.status === 'live').length;
  return h`<section class="card session-end-control"><div><span class="eyebrow">TENNIS IN PROGRESS</span><h2>Stop Tennis when the courts are done</h2><p>${live ? `${live} live match${live === 1 ? '' : 'es'} will be marked incomplete and excluded from standings.` : 'Stop Tennis to lock the day and reveal both awards.'}</p></div><button type="button" class="btn btn-lime" data-act="finishDay">${I.stop} Stop Tennis</button></section>`;
}

const byStatus = (s) => S.view.matches.filter((m) => m.status === s);
const newestFirst = (list) => list.sort((a, b) => (b.completedAt ?? '').localeCompare(a.completedAt ?? ''));

function courtsTab() {
  const live = byStatus('live');
  const next = byStatus('scheduled');
  const done = newestFirst(byStatus('completed'));
  const incomplete = byStatus('incomplete');
  return h`
    ${S.view.day.finishedAt ? '' : h`${tip('suggest', 'Start here', 'Suggest builds the next round from who’s free. Edit any slot before you save.')}${S.plan ? planEditor(S.plan, 'main') : suggestCard()}`}
    ${live.length ? h`<div class="section-head"><h2>On court</h2><span class="pill live">${live.length} live</span></div><div class="stack">${live.map((m) => matchCard(m, true))}</div>` : ''}
    ${next.length ? h`<div class="section-head"><h2>Up next</h2><span class="count">${next.length}</span></div><div class="stack">${next.map((m) => matchCard(m, true))}</div>` : ''}
    <div class="section-head"><h2>Results</h2><span class="count">${done.length}</span></div>
    ${done.length ? h`<div class="stack">${done.map((m) => matchCard(m, true))}</div>` : empty('No results yet', '')}
    ${incomplete.length ? h`<div class="section-head"><h2>Incomplete</h2><span class="count">Not counted</span></div><div class="stack">${incomplete.map((m) => matchCard(m, true))}</div>` : ''}`;
}

function suggestCard() {
  if (S.view.present.length < 2) {
    return h`<div style="margin-top:16px">${empty('Who’s playing?', 'Tick who’s here, or just make a match.', h`<div class="row" style="justify-content:center;margin-top:14px"><a class="btn btn-light" href="#/day/${S.view.day.id}/setup">Who’s here</a><button class="btn btn-dark" data-act="manualMatch">${I.plus} Make a match</button></div>`)}</div>`;
  }
  return h`<section class="card stack" style="margin-top:16px">
    <div class="row between"><h2>Next round</h2><button class="btn btn-text btn-sm" data-act="manualMatch">${I.plus} Manual</button></div>
    <div class="seg" role="group" aria-label="Match type">
      ${[['auto', 'Best fit'], ['doubles', 'Doubles'], ['singles', 'Singles']].map(([k, l]) => h`<button type="button" data-act="mode" data-mode="${k}" aria-pressed="${S.mode === k}">${l}</button>`)}
    </div>
    ${cta('Suggest matches', 'data-act="suggest"')}
  </section>`;
}

function liveState(m) {
  if (m.source === 'manual' || !m.points) return null;
  try {
    return replay(S.view.day.format, m.points);
  } catch {
    return null;
  }
}

function scoreCells(m) {
  if (m.status === 'incomplete' && m.points && m.source !== 'manual') {
    const st = replay(S.view.day.format, m.points);
    const p = pointDisplay(st);
    if (st.format === 'mtb') return [p.a, p.b];
    return [h`${st.games[0]}<small>${p.a}</small>`, h`${st.games[1]}<small>${p.b}</small>`];
  }
  if (m.status === 'completed' || (m.status === 'incomplete' && m.score)) {
    const s = m.score;
    const tb = (i) => (s.tb ? h`<small>${s.tb[i]}</small>` : '');
    return [h`${s.a}${tb(0)}`, h`${s.b}${tb(1)}`];
  }
  if (m.status === 'live') {
    const st = liveState(m) ?? replay(S.view.day.format, '');
    const p = pointDisplay(st);
    if (st.format === 'mtb') return [p.a, p.b];
    return [h`${st.games[0]}<small>${p.a}</small>`, h`${st.games[1]}<small>${p.b}</small>`];
  }
  return ['', ''];
}

function matchCard(m, organizer) {
  const [sa, sb] = scoreCells(m);
  const cls = (side) => (m.status === 'completed' ? (m.winner === side ? 'won' : 'lost') : '');
  const pill = {
    live: h`<span class="pill live">Live</span>`,
    scheduled: h`<span class="pill">Next</span>`,
    completed: h`<span class="pill done">Final</span>`,
    incomplete: h`<span class="pill warn">Stopped</span>`,
  }[m.status];
  const base = `#/day/${m.dayId}/match/${m.id}`;
  const edit = h`<button class="circle" data-act="lineupModal" data-id="${m.id}" aria-label="Edit match">${I.pencil}</button>`;
  let actions = '';
  if (organizer && !S.view.day.finishedAt) {
    if (m.status === 'scheduled') {
      actions = h`<a class="btn btn-lime btn-sm" href="${base}">Start</a><button class="btn btn-light btn-sm" data-act="resultModal" data-id="${m.id}">Enter score</button>${edit}`;
    } else if (m.status === 'live') {
      actions = h`<a class="btn btn-lime btn-sm" href="${base}">Continue scoring</a>${edit}`;
    } else if (m.status === 'completed') {
      actions = h`<button class="btn btn-light btn-sm" data-act="resultModal" data-id="${m.id}">Correct score</button>${edit}`;
    } else {
      actions = h`<button class="btn btn-lime btn-sm" data-act="reopen" data-id="${m.id}">Resume</button><button class="btn btn-light btn-sm" data-act="resultModal" data-id="${m.id}">Enter score</button>${edit}`;
    }
  }
  return h`<article class="card match">
    <div class="match-head"><span class="court">Court ${m.court} · ${m.kind === 'doubles' ? 'Doubles' : 'Singles'}</span>${pill}</div>
    <div class="teams">
      <span class="team ${cls('A')}">${team(m.teamA)}</span><span class="tscore">${sa}</span>
      <span class="team ${cls('B')}">${team(m.teamB)}</span><span class="tscore">${sb}</span>
    </div>
    ${m.status === 'incomplete' && m.incompleteReason ? h`<p class="incomplete-reason">Reason: ${m.incompleteReason}</p>` : ''}
    ${actions ? h`<div class="match-actions">${actions}</div>` : ''}
    ${commentButton(S.view, m)}
  </article>`;
}

// Comments belong to either the session or a single match within it.
const commentsFor = (view, matchId) => (view.comments ?? []).filter((comment) => comment.matchId === matchId);
const commentCount = (count) => count ? ` (${count})` : '';

function commentButton(view, match = null, { history = false, glass = false } = {}) {
  const count = commentsFor(view, match?.id ?? null).length;
  if (!view.day.shareToken && !count) return '';
  return h`<button type="button" class="btn ${glass ? 'btn-glass' : 'btn-light'} btn-sm comment-button" data-act="comments" data-id="${view.day.id}" data-key="${match?.id ?? 'session'}" data-history="${history}">${I.comment} ${match ? 'Match comments' : 'Session comments'}<span data-comment-count>${commentCount(count)}</span></button>`;
}

function commentList(view, matchId) {
  const comments = commentsFor(view, matchId);
  if (!comments.length) return h`<p class="small muted">No comments yet.</p>`;
  return h`<ul class="list comment-list">${comments.map((comment) => h`<li>
    <div class="row wrap-row comment-byline"><strong>${comment.author || 'Club member'}</strong><time datetime="${comment.createdAt}">${new Date(comment.createdAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}</time></div>
    <p>${comment.body}</p>
  </li>`)}</ul>`;
}

ACT.comments = ({ id, key, history }) => {
  const view = history === 'true' ? S.history?.views?.find((item) => item.day.id === +id) : S.view;
  if (view?.day.id !== +id) return;
  const match = key === 'session' ? null : view.matches.find((m) => m.id === +key);
  if (key !== 'session' && !match) return;
  S.modal = { type: 'comments', view, match };
  paintModal();
};

function commentsSheet() {
  const { view, match } = S.modal;
  const title = match ? 'Match comments' : 'Session comments';
  const teams = (ids) => ids.map((id) => view.people[id] ?? 'Player').join(' & ');
  return h`${sheetHead(title)}
    <p class="note">${match ? `Court ${match.court} · ${teams(match.teamA)} vs ${teams(match.teamB)}` : view.day.title}</p>
    <div data-comments-list aria-live="polite">${commentList(view, match?.id ?? null)}</div>
    ${view.day.shareToken ? h`<form class="stack comment-form" data-form="addComment">
      <label class="field"><span>Your name (optional)</span><input name="author" type="text" maxlength="40" autocomplete="name"></label>
      <label class="field"><span>Comment</span><textarea name="body" rows="3" maxlength="1000" required></textarea></label>
      <p class="small muted">Visible to anyone with the session link.</p>
      <div class="error" data-error role="alert" hidden></div>
      <button class="btn btn-lime" type="submit">Post comment</button>
    </form>` : ''}`;
}

function refreshCommentList(view) {
  const modal = S.modal;
  if (modal?.type !== 'comments' || modal.view.day.id !== view.day.id) return;
  modal.view = view;
  const list = $modal.querySelector('[data-comments-list]');
  if (list) list.innerHTML = part(commentList(view, modal.match?.id ?? null));
}

FORM.addComment = async (fields, form) => {
  const modal = S.modal;
  const { view, match } = modal;
  const nav = navId;
  const endpoint = match ? `/api/matches/${match.id}/comments` : `/api/days/${view.day.id}/comments`;
  const saved = await api(endpoint, { method: 'POST', body: fields });
  const target = modal.view;
  target.comments ??= [];
  if (!target.comments.some((comment) => comment.id === saved.id)) target.comments.push(saved);
  if (nav !== navId) return;
  const count = commentsFor(target, saved.matchId).length;
  const key = match?.id ?? 'session';
  document.querySelectorAll(`[data-act="comments"][data-id="${view.day.id}"][data-key="${key}"] [data-comment-count]`)
    .forEach((label) => { label.textContent = commentCount(count); });
  if (S.modal === modal) {
    form.elements.body.value = '';
    refreshCommentList(target);
  }
  toast('Comment posted');
};

ACT.mode = ({ mode }) => {
  S.mode = mode;
  renderDay();
};
ACT.suggest = async () => {
  const s = await api(`/api/days/${S.view.day.id}/suggest`, { method: 'POST', body: { mode: S.mode, seed: Math.floor(Math.random() * 1e9) } });
  if (!s.matches.length) {
    toast('Not enough free players for another round. Tap Manual to pick anyone.', true);
    return;
  }
  S.plan = { matches: s.matches.map((m) => ({ ...m, teamA: [...m.teamA], teamB: [...m.teamB] })), played: s.played, suggested: true };
  renderDay();
};
ACT.manualMatch = () => {
  S.plan = { matches: [blankMatch()], played: playedCounts(), suggested: false };
  renderDay();
};

function playedCounts() {
  const c = {};
  for (const m of S.view.matches) for (const id of [...m.teamA, ...m.teamB]) c[id] = (c[id] ?? 0) + 1;
  return c;
}

function blankMatch() {
  const used = new Set(S.view.matches.filter((m) => m.status === 'live' || m.status === 'scheduled').map((m) => m.court));
  const court = Array.from({ length: S.view.day.courts }, (_, i) => i + 1).find((c) => !used.has(c)) ?? 1;
  const kind = S.view.present.length >= 4 ? 'doubles' : 'singles';
  return { court, kind, teamA: kind === 'doubles' ? [null, null] : [null], teamB: kind === 'doubles' ? [null, null] : [null], notes: [] };
}


function planEditor(plan, key, exceptId = null) {
  const inPlan = plan.matches.flatMap((m) => [...m.teamA, ...m.teamB]).filter((x) => x != null);
  const dupes = new Set(inPlan.filter((x, i) => inPlan.indexOf(x) !== i));
  const isModal = key === 'modal';
  // Everyone the club has, by name. Picking someone not ticked as here adds them to the session.
  const everyone = S.view.roster ?? S.view.present;
  const slot = (i, side, j, val) => h`<select data-change="slot" data-plan="${key}" data-i="${i}" data-side="${side}" data-j="${j}" aria-label="Player">
      <option value="">Choose player</option>
      ${everyone.map((p) => h`<option value="${p.id}" ${p.id === val ? 'selected' : ''}>${p.name}</option>`)}
      <option value="new">+ New player</option>
    </select>`;
  const notes = (m) => {
    if (!plan.suggested || exceptId) return '';
    if (!m.notes?.length) return h`<p class="note fresh" style="margin-top:10px">New partners and opponents</p>`;
    const partners = m.notes.filter((n) => n.type === 'partner').length;
    const opp = m.notes.filter((n) => n.type === 'opponent').length;
    return h`<p class="note repeat" style="margin-top:10px">${[partners && `${partners} repeat partner${partners > 1 ? 's' : ''}`, opp && `${opp} repeat opponent${opp > 1 ? 's' : ''}`].filter(Boolean).join(' · ')}</p>`;
  };
  return h`<section class="${isModal ? '' : 'card'} stack" style="${isModal ? '' : 'margin-top:16px'}">
    ${isModal ? '' : h`<div class="row between"><h2>${plan.suggested ? 'Suggested' : 'New match'}</h2>
      ${plan.suggested ? h`<button class="btn btn-light btn-sm" data-act="suggest">Shuffle</button>` : ''}</div>`}
    ${plan.matches.map((m, i) => h`<div class="card soft">
      <div class="row between" style="margin-bottom:10px">
        <select data-change="planCourt" data-plan="${key}" data-i="${i}" aria-label="Court" style="width:auto;min-height:44px">
          ${Array.from({ length: S.view.day.courts }, (_, c) => h`<option value="${c + 1}" ${m.court === c + 1 ? 'selected' : ''}>Court ${c + 1}</option>`)}
        </select>
        <div class="seg" style="flex:none">${['singles', 'doubles'].map((k) => h`<button type="button" data-act="planKind" data-plan="${key}" data-i="${i}" data-kind="${k}" aria-pressed="${m.kind === k}">${k === 'singles' ? 'Singles' : 'Doubles'}</button>`)}</div>
      </div>
      <div class="slot-grid">${m.teamA.map((v, j) => slot(i, 'teamA', j, v))}</div>
      <div class="vs">VS</div>
      <div class="slot-grid">${m.teamB.map((v, j) => slot(i, 'teamB', j, v))}</div>
      ${notes(m)}
      ${!isModal && plan.matches.length > 1 ? h`<button class="btn btn-text btn-sm" data-act="planRemove" data-i="${i}" style="margin-top:6px">Remove</button>` : ''}
    </div>`)}
    ${dupes.size ? h`<div class="error">${[...dupes].map(first).join(', ')} picked twice</div>` : ''}
    ${isModal ? '' : h`<div class="row"><button class="btn btn-light btn-sm" data-act="planAdd">${I.plus} Match</button><span class="grow"></span><button class="btn btn-text btn-sm" data-act="planCancel">Cancel</button></div>
      ${cta(`Add ${plan.matches.length} to Up next`, 'data-act="planSave"', 'btn-dark')}`}
  </section>`;
}

const planFor = (key) => (key === 'modal' ? S.modal.plan : S.plan);
const repaintPlan = (key) => (key === 'modal' ? paintModal() : renderDay());

CHANGE.slot = async ({ plan, i, side, j }, el) => {
  if (el.value === 'new') {
    const typed = prompt('New player’s name');
    if (!typed?.trim()) {
      repaintPlan(plan);
      return;
    }
    try {
      const p = await api('/api/players', { method: 'POST', body: { name: typed } });
      S.view.roster = [...(S.view.roster ?? []), p].sort((a, b) => a.name.localeCompare(b.name));
      S.view.people[p.id] = p.name;
      planFor(plan).matches[i][side][j] = p.id;
      toast(`${p.name} added`);
    } catch (err) {
      toast(err.message, true);
    }
    repaintPlan(plan);
    return;
  }
  planFor(plan).matches[i][side][j] = el.value ? Number(el.value) : null;
  repaintPlan(plan);
};
CHANGE.planCourt = ({ plan, i }, el) => {
  planFor(plan).matches[i].court = Number(el.value);
};
ACT.planKind = ({ plan, i, kind }) => {
  const m = planFor(plan).matches[i];
  const size = kind === 'doubles' ? 2 : 1;
  m.kind = kind;
  m.teamA = Array.from({ length: size }, (_, j) => m.teamA[j] ?? null);
  m.teamB = Array.from({ length: size }, (_, j) => m.teamB[j] ?? null);
  repaintPlan(plan);
};
ACT.planAdd = () => {
  S.plan.matches.push(blankMatch());
  renderDay();
};
ACT.planRemove = ({ i }) => {
  S.plan.matches.splice(+i, 1);
  renderDay();
};
ACT.planCancel = () => {
  S.plan = null;
  renderDay();
};
ACT.planSave = async () => {
  const matches = S.plan.matches.map(({ court, kind, teamA, teamB }) => ({ court, kind, teamA, teamB }));
  if (matches.some((m) => [...m.teamA, ...m.teamB].some((x) => x == null))) throw new Error('Fill every player slot');
  await api(`/api/days/${S.view.day.id}/matches`, { method: 'POST', body: { matches } });
  S.plan = null;
  await loadDay(S.view.day.id);
  renderDay();
  toast(`${matches.length} added to Up next`);
};
ACT.deleteMatch = async ({ id }) => {
  const m = S.view.matches.find((x) => x.id === +id);
  if (!confirm(`Remove ${team(m.teamA)} v ${team(m.teamB)}?${m.status === 'completed' ? ' Its result leaves the standings.' : ''}`)) return;
  await api(`/api/matches/${id}`, { method: 'DELETE' });
  S.modal = null;
  paintModal();
  await loadDay(S.view.day.id);
  renderDay();
  toast('Match removed');
};
ACT.reopen = async ({ id }) => {
  await api(`/api/matches/${id}/reopen`, { method: 'POST' });
  go(`#/day/${S.view.day.id}/match/${id}`);
};

ACT.share = async () => {
  const url = `${location.origin}/v/${S.view.day.shareToken}`;
  markSeen('shared');
  if (navigator.share) {
    try {
      await navigator.share({ title: S.view.day.title, url });
      return;
    } catch {
      /* fall through to copy */
    }
  }
  try {
    await navigator.clipboard.writeText(url);
    toast('Player link copied');
  } catch {
    prompt('Player link:', url);
  }
};

// ---------- Standings ----------
function potdCard(potd) {
  if (potd.status === 'pending') {
    return h`<section class="potd photo pending"><span class="pill glass potd-badge">${I.trophy} Player of the Day</span><p class="name">Pending</p>
      <div class="stats"><span class="stat ghost">Needs ${MIN_MATCHES} completed matches</span></div></section>`;
  }
  const w = potd.winners[0];
  return h`<section class="potd photo">
    <span class="pill glass potd-badge">${I.trophy} Player of the Day${potd.shared ? ', shared' : ''}</span>
    <p class="name">${potd.winners.map((x) => x.name).join(' & ')}</p>
    <div class="stats"><span class="stat">${w.wins}–${w.losses}</span><span class="stat">${pct(w)}</span><span class="stat">${avg(w)} ${S.view.day.formatInfo.unit === 'games' ? 'g' : 'pts'}</span>
      <span class="stat ghost">${potd.shared ? 'Tied on all' : `By ${potd.decidedBy === 'average score differential' ? 'differential' : potd.decidedBy}`}</span></div>
  </section>`;
}

// The Player of the Day rule, kept visible but compact.
const ruleLine = () => h`<div class="rule"><span class="step">${MIN_MATCHES}+ matches</span>›<span class="step">Win %</span>›<span class="step">Wins</span>›<span class="step">Avg ±</span>›<span class="step">Ties share</span></div>`;

function board() {
  const rows = S.view.standings;
  if (!rows.length) return empty('No players yet', '');
  return h`<ul class="list card" style="padding:4px 14px">${rows.map((r) => h`<li class="leader ${r.rank === 1 ? 'first' : ''} ${r.eligible ? '' : 'out'}">
    <span class="rk">${r.rank ?? '·'}</span>
    <span class="nm">${r.name}${profileDetails(r)}<span class="sub">${r.eligible ? `${r.played} played · ${avg(r)} avg` : r.played ? `${MIN_MATCHES - r.played} more to qualify` : 'Not played'}</span></span>
    <span class="rec"><b>${r.wins}–${r.losses}</b><span>${pct(r)}</span><span>${r.gamesWon} games</span></span>
  </li>`)}</ul>`;
}

function sessionAwardsCard(awards) {
  if (!awards) return '';
  const names = (award) => award.winners?.map((w) => w.name).join(' · ') || 'Pending';
  const stat = (award, key, label) => award.winners?.length ? `${award.winners[0][key]} ${label}` : 'Needs 2 completed matches';
  return h`<section class="card session-awards"><div class="row between"><div><span class="eyebrow">SESSION RECOGNITION</span><h2>Champions & consolation</h2></div><span class="count">Min 2 matches</span></div><div class="award-line"><span class="award-mark">${I.trophy}</span><div><b>Champions</b><strong>${names(awards.champions)}</strong><span class="meta">${stat(awards.champions, 'wins', 'match wins')}${awards.champions?.shared ? ' · Shared tie' : ''}</span></div></div><div class="award-line"><span class="award-mark secondary">${I.star}</span><div><b>Consolation prize</b><strong>${names(awards.consolation)}</strong><span class="meta">${stat(awards.consolation, 'gamesWon', 'games won')}${awards.consolation?.shared ? ' · Shared tie' : ''}</span></div></div><p class="note">Champions use match wins after two completed matches. Consolation uses games won and skips champion players.</p></section>`;
}

function standingsTab() {
  return h`<div style="margin-top:16px">${potdCard(S.view.potd)}${sessionAwardsCard(S.view.awards)}${ruleLine()}
    <div class="section-head"><h2>Leaderboard</h2><span class="count">Doubles count for both</span></div>${board()}</div>`;
}

// Two full-screen award moments, available again from a finished session or history.
async function showAward(id, kind) {
  await fresh(`day:${id}`, () => api(`/api/days/${id}`), (view) => {
    S.view = view;
    renderAward(kind, false);
  });
}

function renderAward(kind, publicView) {
  const { day, potd, pair } = S.view;
  const isPair = kind === 'pair';
  const result = isPair ? pair : potd;
  const winners = result.winners ?? [];
  const title = isPair ? 'Pair of the Day' : 'Player of the Day';
  const names = winners.map((w) => isPair ? w.names.join(' & ') : w.name);
  const back = publicView ? `/v/${readLocal('slice.viewToken') ?? ''}` : `#/day/${day.id}`;
  const next = publicView ? `/v/${readLocal('slice.viewToken') ?? ''}#/awards/${isPair ? 'player' : 'pair'}` : `#/day/${day.id}/awards/${isPair ? 'player' : 'pair'}`;
  const count = isPair ? S.view.matches.filter((m) => m.kind === 'doubles' && m.status === 'completed').length : S.view.matches.filter((m) => m.status === 'completed').length;
  paint(h`<main class="award-screen photo ${isPair ? 'pair-award' : 'player-award'}" style="${photo(isPair ? 'court-2.jpg' : 'potd.jpg;--pos:82% 50%')}">
    <div class="award-inner">
      <div class="award-top"><a class="circle glass" href="${back}" aria-label="Back to session">${I.back}</a>${wordmark()}<span class="award-step">${isPair ? '02 / 02' : '01 / 02'}</span></div>
      <div class="award-content">
        <div class="award-emblem" aria-hidden="true">${I.trophy}</div>
        <p class="award-kicker">${day.title} · ${fmtDate(day.date)}</p>
        <h1>${title}</h1>
        ${day.finishedAt ? h`${winners.length ? h`<p class="award-label">${result.shared ? 'Shared by' : 'Congratulations'}</p><p class="award-winners">${names.join(' · ')}</p>
          <div class="award-stats"><span>${winners[0].wins} win${winners[0].wins === 1 ? '' : 's'}</span><span>${Math.round(winners[0].winPct * 100)}% wins</span><span>${winners[0].played} match${winners[0].played === 1 ? '' : 'es'}</span></div>`
          : h`<p class="award-empty">${isPair ? 'No completed doubles matches yet, so there is no pair to crown.' : `No player reached ${MIN_MATCHES} completed matches, so this award remains open.`}</p>`}`
          : h`<p class="award-empty">Finish the session to reveal this award.</p>`}
      </div>
      <div class="award-bottom"><p>${count} completed ${isPair ? 'doubles ' : ''}match${count === 1 ? '' : 'es'} · ${APP_NAME}</p>
        <a class="btn btn-lime cta btn-block" href="${next}"><span>${isPair ? 'See Player of the Day' : 'See Pair of the Day'}</span><span class="arrow">${I.arrow}</span></a>
        <a class="award-back" href="${publicView ? `/api/public/${readLocal('slice.viewToken') ?? ''}/report.pdf` : `/api/days/${day.id}/report.pdf`}" download>${I.download} Download daily PDF</a>
        <a class="award-back" href="${back}">Back to session</a></div>
    </div>
  </main>`);
}

// ---------- Activity ----------
function activityTab() {
  const list = S.view.activity ?? [];
  const icon = { completed: ['done', I.check], corrected: ['fix', I.fix], incomplete: ['fix', I.stop], reopened: ['', I.undo], deleted: ['fix', I.x], scorer: ['', I.scorer] };
  list.splice(0, list.length, ...list.filter((a) => a.action !== 'scorer'));
  return h`<div class="section-head"><h2>Log</h2><span class="count">Result changes</span></div>
    ${list.length
      ? h`<ul class="list card activity" style="padding:2px 14px">${list.map((a) => {
          const [cls, ic] = icon[a.action] ?? ['', I.log];
          return h`<li><span class="ico ${cls}">${ic}</span><div><p class="what">${a.summary}</p>
            <p class="meta">${fmtTime(a.at)}${a.matchLabel ? ` · Court ${a.matchLabel.match(/Court (\d+)/)?.[1]}` : ''}</p>
            ${a.by || a.note ? h`<p class="meta">${[a.by, a.note && `“${a.note}”`].filter(Boolean).join(', ')}</p>` : ''}</div></li>`;
        })}</ul>`
      : empty('Nothing logged yet', 'Results and corrections show up here.')}`;
}

// ---------- Setup ----------
let allPlayersCache = null;
function setupTab() {
  const { day } = S.view;
  const finished = !!day.finishedAt;
  const presentIds = new Set(S.view.present.map((p) => p.id));
  const players = (allPlayersCache ?? S.view.present).filter((p) => !p.archived || presentIds.has(p.id));
  if (!allPlayersCache) api('/api/players').then((p) => { allPlayersCache = p; if (S.route?.tab === 'setup') renderDay(); });
  const started = S.view.matches.some((m) => m.status !== 'scheduled' || m.points);
  const url = `${location.origin}/v/${day.shareToken}`;
  return h`
    <div class="section-head"><h2>Who’s here</h2><span class="count">${presentIds.size}</span></div>
    <div class="chips">${players.map((p) => h`<button type="button" class="chip" aria-pressed="${presentIds.has(p.id)}" data-act="togglePresent" data-id="${p.id}" ${finished ? 'disabled' : ''}><span class="tick">${I.check}</span>${p.name}</button>`)}</div>
    ${finished ? h`<p class="note">Reopen Tennis to change players or matches.</p>` : ''}
    ${!finished ? h`
    <label class="field" for="dayAdd" style="margin-top:14px"><span>Someone new</span></label>
    <form class="row" data-form="dayAddPlayer"><input id="dayAdd" type="text" name="name" maxlength="40" required autocomplete="off"><button class="btn btn-light" type="submit">Add</button></form>
    <div class="error" data-error hidden id="dayAddError" style="margin-top:10px"></div>` : ''}

    <div class="section-head"><h2>Tennis</h2></div>
    <div class="card stack">
      ${!finished ? h`<div class="row between"><span style="font-weight:600">Courts</span>
        <div class="stepper"><button type="button" data-act="dayCourts" data-d="-1" aria-label="Fewer courts">−</button><output>${day.courts}</output><button type="button" data-act="dayCourts" data-d="1" aria-label="More courts">+</button></div></div>
      ` : h`<p class="note">${day.courts} court${day.courts === 1 ? '' : 's'} · Finished ${fmtDate(day.date)}</p>`}
      <form class="stack" data-form="daySession">
        <label class="field"><span>Date</span><input type="date" name="date" value="${day.date}" required></label>
        <label class="field"><span>Title</span><input type="text" name="title" value="${day.title}" maxlength="60"></label>
        <div class="row session-times"><label class="field grow"><span>Starts</span><input type="time" name="startTime" value="${day.startTime ?? ''}"></label><label class="field grow"><span>Ends</span><input type="time" name="endTime" value="${day.endTime ?? ''}"></label></div>
        <label class="field"><span>Scoring today</span><input type="text" name="scorer" value="${day.scorer ?? ''}" maxlength="40" list="dayScorerNames" autocomplete="off"></label>
        <datalist id="dayScorerNames">${S.view.present.map((p) => h`<option value="${p.name}">`)}</datalist>
        <div class="error" data-error hidden></div>
        <button class="btn btn-light btn-block" type="submit">Save</button>
      </form>
    </div>

    <div class="section-head"><h2>Format</h2>${started ? h`<span class="count">Locked</span>` : ''}</div>
    ${started || finished
      ? h`<div class="card"><strong>${day.formatInfo.name}</strong><p class="note" style="margin-top:4px">${day.formatInfo.rule}</p></div>`
      : formatCards(day.format, 'dayFormat', 'dayformat')}

    <div class="section-head"><h2>Player link</h2><span class="count">View only</span></div>
    ${tip('share', 'Share with players', 'They see live scores and standings. Nothing on it can be changed.')}
    <div class="card stack">
      <div class="share-box">${url}</div>
      <div class="row"><button class="btn btn-lime grow" data-act="share">${I.share} Share</button><a class="btn btn-light" href="${url}" target="_blank" rel="noopener">Open</a></div>
    </div>

    <div class="section-head"><h2>${finished ? 'Awards' : 'Stop Tennis'}</h2></div>
    ${finished ? h`<div class="card stack"><p class="note">Stopped ${fmtTime(day.finishedAt)}. Results are locked until reopened.</p><a class="btn btn-lime btn-block" href="#/day/${day.id}/awards/player">Celebrate Player of the Day</a><a class="btn btn-light btn-block" href="#/day/${day.id}/awards/pair">Celebrate Pair of the Day</a><button class="btn btn-text btn-block" data-act="reopenDay">Reopen Tennis</button></div>`
      : h`<div class="card stack stop-session-card"><p class="note">Stop Tennis when play is finished. Any live matches will be stopped and will not count in standings. Waiting matches remain available until you stop the day.</p><button class="btn btn-lime btn-block" data-act="finishDay">${I.stop} Stop Tennis</button></div>`}

    <div class="section-head"><h2>Danger zone</h2></div>
    <div class="card danger-zone"><span class="eyebrow">PERMANENT</span><h3>Delete this Tennis</h3><p>Removes the day, its matches, awards and activity log. This cannot be undone.</p><button class="btn btn-danger btn-block" data-act="deleteDay">Delete Tennis</button></div>`;
}

ACT.deleteDay = () => {
  S.modal = { type: 'deleteDay', confirm: '' };
  paintModal();
};

function finishDaySheet() {
  const { day, matches } = S.view;
  const live = matches.filter((m) => m.status === 'live').length;
  const waiting = matches.filter((m) => m.status === 'scheduled').length;
  return h`${sheetHead('Stop Tennis?')}
    <div class="decision-hero stop-decision"><span class="decision-icon">${I.stop}</span><div><strong>Stop this Tennis day</strong><p>Live play will stop now. Completed results stay saved.</p></div></div>
    <ul class="decision-list"><li><span>${I.stop}</span><b>${live}</b><span>live match${live === 1 ? '' : 'es'} marked incomplete and excluded</span></li><li><span>${I.court}</span><b>${waiting}</b><span>waiting match${waiting === 1 ? '' : 'es'} left without a result</span></li><li><span>${I.check}</span><b>0</b><span>completed results changed</span></li></ul>
    ${live ? h`<div class="field"><span>Reason for stopping live matches (required)</span><div class="reason-options">${['Rain', 'Injury', 'Out of time', 'Other'].map((reason) => h`<button type="button" class="chip reason-chip" aria-pressed="${S.modal.reason === reason}" data-act="incompleteReason" data-reason="${reason}">${reason}</button>`)}</div></div>${S.modal.reason === 'Other' ? h`<label class="field"><span>Add a reason</span><input type="text" maxlength="200" value="${S.modal.note}" data-bind="finishDayReason" placeholder="Add details"></label>` : ''}` : ''}
    <p class="note">You can reopen Tennis later from Setup. Stop only the current match if you want the rest of the day to continue.</p>
    <button class="btn btn-lime btn-block" data-act="confirmFinishDay" ${live && !hasIncompleteReason() ? 'disabled' : ''}>${I.stop} Stop Tennis</button>
    <button class="btn btn-text btn-block" data-act="closeModal">Keep playing</button>`;
}

function deleteDaySheet() {
  const { day, matches } = S.view;
  const completed = matches.filter((m) => m.status === 'completed').length;
  return h`${sheetHead('Delete Tennis?')}
    <div class="decision-hero delete-decision"><span class="decision-icon">${I.x}</span><div><strong>This is permanent</strong><p>Everything in “${day.title}” will be removed.</p></div></div>
    <ul class="decision-list"><li><span>${I.cal}</span><b>1</b><span>Tennis day deleted</span></li><li><span>${I.court}</span><b>${matches.length}</b><span>match${matches.length === 1 ? '' : 'es'} removed</span></li><li><span>${I.check}</span><b>${completed}</b><span>completed result${completed === 1 ? '' : 's'} lost</span></li></ul>
    <label class="field"><span>Type DELETE to confirm</span><input type="text" value="${S.modal.confirm}" data-bind="deleteConfirm" autocomplete="off" autocapitalize="characters" spellcheck="false" aria-describedby="deleteHelp"></label>
    <p class="note" id="deleteHelp">Use Stop Tennis if you only want to end play and keep the record.</p>
    <button class="btn btn-danger btn-block" id="confirmDeleteDay" data-act="confirmDeleteDay" disabled>Delete Tennis permanently</button>
    <button class="btn btn-text btn-block" data-act="closeModal">Keep Tennis</button>`;
}

ACT.confirmFinishDay = async () => {
  const { day, matches } = S.view;
  const live = matches.filter((m) => m.status === 'live').length;
  if (live && !hasIncompleteReason()) return;
  const reason = S.modal.reason === 'Other' ? S.modal.note.trim() : S.modal.reason;
  await api(`/api/days/${day.id}/finish`, { method: 'POST', body: { stopLive: live > 0, reason } });
  S.modal = null;
  paintModal();
  CACHE.delete(`day:${day.id}`);
  S.plan = null;
  go(`#/day/${day.id}/awards/player`);
};

BIND.deleteConfirm = (_, el) => {
  S.modal.confirm = el.value.toUpperCase();
  el.value = S.modal.confirm;
  const button = document.getElementById('confirmDeleteDay');
  if (button) button.disabled = S.modal.confirm !== 'DELETE';
};

ACT.confirmDeleteDay = async () => {
  if (S.modal.confirm !== 'DELETE') return;
  const { day } = S.view;
  await api(`/api/days/${day.id}`, { method: 'DELETE' });
  S.modal = null;
  paintModal();
  S.view = null;
  toast('Tennis deleted');
  go('#/');
};

ACT.finishDay = () => {
  S.modal = { type: 'finishDay', reason: '', note: '' };
  paintModal();
};

async function patchDay(body) {
  await api(`/api/days/${S.view.day.id}`, { method: 'PATCH', body });
  await loadDay(S.view.day.id);
  renderDay();
}
ACT.togglePresent = async ({ id }) => {
  const ids = new Set(S.view.present.map((p) => p.id));
  if (ids.has(+id)) ids.delete(+id);
  else ids.add(+id);
  await patchDay({ playerIds: [...ids] });
};
ACT.dayCourts = async ({ d }) => {
  const courts = Math.min(12, Math.max(1, S.view.day.courts + Number(d)));
  if (courts !== S.view.day.courts) await patchDay({ courts });
};
CHANGE.dayFormat = async (_, el) => {
  try {
    await patchDay({ format: el.value });
  } catch (err) {
    toast(err.message, true);
    renderDay();
  }
};
FORM.daySession = async ({ date, title, scorer, startTime, endTime }) => {
  await patchDay({ date, title, scorer, startTime, endTime });
  if (scorer.trim()) store('slice.lastScorer', scorer.trim());
  toast('Saved');
};
ACT.reopenDay = async () => {
  await api(`/api/days/${S.view.day.id}/reopen`, { method: 'POST' });
  await loadDay(S.view.day.id);
  renderDay();
  toast('Session reopened');
};
FORM.dayAddPlayer = async ({ name: n }) => {
  try {
    const p = await api('/api/players', { method: 'POST', body: { name: n } });
    allPlayersCache = [...(allPlayersCache ?? []), p];
    await patchDay({ playerIds: [...S.view.present.map((x) => x.id), p.id] });
    toast(`${p.name} added`);
  } catch (err) {
    const box = document.getElementById('dayAddError');
    box.textContent = err.message;
    box.hidden = false;
  }
};

// ---------- Live scoring ----------
let pending = 0;
let queue = Promise.resolve();

async function showMatch(dayId, matchId) {
  S.route = { id: dayId, tab: 'courts', matchId };
  if (S.view?.day.id === dayId && !CACHE.has(`day:${dayId}`)) CACHE.set(`day:${dayId}`, { data: S.view, json: JSON.stringify(S.view) });
  await fresh(`day:${dayId}`, () => api(`/api/days/${dayId}`), (view) => {
    if (pending) return; // never overwrite taps that are still on their way to the server
    S.view = view;
    if (view.day.finishedAt) return go(`#/day/${dayId}`);
    if (!S.view.matches.some((m) => m.id === matchId)) throw new Error('That match was removed.');
    if (!S.modal) renderMatch();
    else refreshCommentList(view);
  });
}

const current = () => S.view.matches.find((m) => m.id === S.route.matchId);

function renderMatch() {
  const m = current();
  const format = S.view.day.format;
  const manual = m.source === 'manual';
  const st = manual ? null : replay(format, m.points);
  const p = st ? pointDisplay(st) : null;
  const sit = st ? pointSituation(st) : { A: null, B: null };
  const over = m.status === 'completed' || m.status === 'incomplete';
  const isSet = format === 'set';
  const games = (i) => (st ? st.games[i] : m.score ? [m.score.a, m.score.b][i] : 0);

  const row = (side, i, ids) => {
    const savedPartial = m.status === 'incomplete' && !!m.points && !manual;
    const point = m.status === 'completed'
      ? (isSet ? (m.winner === side ? '✓' : '') : m.score ? [m.score.a, m.score.b][i] : '')
      : p && (!over || savedPartial) ? [p.a, p.b][i] : '';
    return h`<div class="sb-row ${isSet ? '' : 'mtb'} ${m.winner === side ? 'winner' : ''}">
      <div class="sb-name">${team(ids)}${sit[side] ? h`<span class="sb-tag"><span class="pill live">${sit[side] === 'match' ? 'Match point' : 'Game point'}</span></span>` : ''}</div>
      ${isSet ? h`<div class="sb-games">${games(i)}${st?.tbFinal ? h`<small>TB ${st.tbFinal[i]}</small>` : ''}</div>` : ''}
      <div class="sb-point ${point === '' || (over && isSet) ? 'blank' : ''}">${point}</div>
    </div>`;
  };

  const winnerIds = m.winner === 'A' ? m.teamA : m.teamB;
  let state = '';
  if (!over) state = p.label;
  else if (m.status === 'incomplete') state = 'Stopped · not counted';

  const main = m.status === 'completed'
    ? h`<section class="final glass"><span class="trophy">${I.trophy}</span><p class="who">${team(winnerIds)}</p><p class="score-xl">${formatScore(m.score, m.winner)}</p></section>`
    : m.status === 'incomplete'
      ? h`<div style="flex:1"></div>`
      : h`<div class="pads">
          <button class="pad pad-a" data-act="point" data-side="A" aria-label="Point to ${team(m.teamA)}"><span class="plus">+</span><span class="who">${team(m.teamA)}</span></button>
          <button class="pad pad-b" data-act="point" data-side="B" aria-label="Point to ${team(m.teamB)}"><span class="plus">+</span><span class="who">${team(m.teamB)}</span></button>
        </div>`;

  const tools = m.status === 'completed'
    ? h`${manual ? h`<button class="btn btn-glass" data-act="resultModal" data-id="${m.id}">Correct</button>` : h`<button class="btn btn-glass" data-act="undo">${I.undo} Undo</button>`}
        <a class="btn btn-lime" href="#/day/${m.dayId}">Done</a>`
    : m.status === 'incomplete'
      ? h`<button class="btn btn-lime" data-act="reopenHere">Resume</button><a class="btn btn-glass" href="#/day/${m.dayId}">Back</a>`
      : h`<button class="btn btn-glass" data-act="undo" ${m.points ? '' : 'disabled'}>${I.undo} Undo</button>
          <button class="btn btn-glass" data-act="resultModal" data-id="${m.id}">Final score</button>
          <button class="btn btn-stop-match" data-act="incomplete">${I.stop} Stop match</button>`;

  paint(h`<div class="scoring photo">
    <div class="bar">
      <a class="circle glass" href="#/day/${m.dayId}" aria-label="Back">${I.back}</a>
      <span class="title">Court ${m.court} · ${S.view.day.formatInfo.short}${S.view.day.scorer ? h`<small>${I.scorer} ${S.view.day.scorer}</small>` : ''}</span>
      ${over ? h`<span style="width:44px"></span>` : h`<button class="btn btn-stop-tennis btn-sm" data-act="finishDay">${I.stop}<span>Stop Tennis</span></button>`}
    </div>
    <div class="board-glass glass" role="group" aria-label="Scoreboard">
      ${isSet ? h`<div class="sb-row sb-head"><span></span><span style="text-align:center">Games</span><span style="text-align:center">${st?.tiebreak && !over ? 'TB' : 'Point'}</span></div>` : ''}
      ${row('A', 0, m.teamA)}${row('B', 1, m.teamB)}
    </div>
    <div class="state-line">${state}</div>
    ${m.status === 'incomplete' && m.incompleteReason ? h`<p class="incomplete-reason">Reason: ${m.incompleteReason}</p>` : ''}
    ${over ? '' : tip('score', 'Tap a side to give them the point', 'Undo fixes a slip. Stop match ends only this court; Stop Tennis ends the whole Tennis day.', true)}
    ${commentButton(S.view, m, { glass: true })}
    ${main}
    <div class="tools">${tools}</div>
  </div>`);
}

function applyServer(updated) {
  const i = S.view.matches.findIndex((m) => m.id === updated.id);
  if (i >= 0) S.view.matches[i] = updated;
}

function enqueue(path, body) {
  pending += 1;
  queue = queue
    .then(() => api(path, { method: 'POST', body }))
    .then((srv) => {
      pending -= 1;
      if (pending === 0) {
        applyServer(srv);
        if (S.route?.matchId === srv.id && location.hash.includes('/match/')) renderMatch();
      }
    })
    .catch(async (err) => {
      pending -= 1;
      toast(err.message, true);
      if (pending === 0) {
        await loadDay(S.route.id);
        if (location.hash.includes('/match/')) renderMatch();
      }
    });
}

ACT.point = ({ side }) => {
  const m = current();
  if (m.status === 'completed' || m.status === 'incomplete') return;
  const at = m.points.length;
  const st = replay(S.view.day.format, m.points + side);
  m.points += side;
  if (m.status === 'scheduled') m.status = 'live';
  if (st.winner) Object.assign(m, { status: 'completed', winner: st.winner, score: scoreFromState(st), source: 'live' });
  navigator.vibrate?.(st.winner ? [30, 60, 30] : 10); // haptic on the same frame as the visual change
  renderMatch();
  enqueue(`/api/matches/${m.id}/point`, { side, at });
};

ACT.undo = () => {
  const m = current();
  if (!m.points || m.source === 'manual') return;
  const at = m.points.length;
  m.points = m.points.slice(0, -1);
  if (m.status === 'completed') Object.assign(m, { status: 'live', winner: null, score: null, source: null });
  renderMatch();
  enqueue(`/api/matches/${m.id}/undo`, { at });
};

ACT.incomplete = () => {
  const m = current();
  S.modal = { type: 'incomplete', id: m.id, note: '', reason: '' };
  paintModal();
};
ACT.reopenHere = async () => {
  applyServer(await api(`/api/matches/${current().id}/reopen`, { method: 'POST' }));
  renderMatch();
};

// ---------- Sheets: manual score & lineup ----------
function incompleteSheet() {
  const m = S.view.matches.find((x) => x.id === S.modal.id);
  return h`${sheetHead('Stop this match?')}
    <div class="decision-hero match-decision"><span class="decision-icon">${I.stop}</span><div><strong>This court only</strong><p>The current partial score will be saved without a winner. It won’t count in standings.</p></div></div>
    <div class="field"><span>Reason for stopping (required)</span><div class="reason-options">${['Rain', 'Injury', 'Out of time', 'Other'].map((reason) => h`<button type="button" class="chip reason-chip" aria-pressed="${S.modal.reason === reason}" data-act="incompleteReason" data-reason="${reason}">${reason}</button>`)}</div></div>
    ${S.modal.reason === 'Other' ? h`<label class="field"><span>Add a reason</span><input type="text" maxlength="200" value="${S.modal.note}" data-bind="incompleteNote" placeholder="Add details"></label>` : ''}
    <p class="note">The rest of Tennis keeps running. Use Stop Tennis above if the whole day is finished.</p>
    <button class="btn btn-danger btn-block" data-act="confirmIncomplete" ${hasIncompleteReason() ? '' : 'disabled'}>${I.stop} Stop match</button>
    <button class="btn btn-text btn-block" data-act="closeModal">Keep playing</button>`;
}

function hasIncompleteReason() {
  return !!S.modal?.reason && (S.modal.reason !== 'Other' || !!S.modal.note?.trim());
}

function syncIncompleteButtons() {
  const disabled = !hasIncompleteReason();
  for (const button of document.querySelectorAll('[data-act="confirmIncomplete"], [data-act="confirmFinishDay"]')) button.disabled = disabled;
}

function whatsNewSheet() {
  return h`${sheetHead('What’s new in Slice')}
    <div class="update-card">
      <span class="update-icon">${I.pencil}</span>
      <div><span class="eyebrow">MATCH UPDATES</span><h2>Save a match before it’s finished</h2></div>
    </div>
    <p class="muted">The host can stop play at any point and save the current partial score without declaring a winner. A reason is required—choose rain, injury, time, or enter your own. Players can see it in the match and session history.</p>
    <div class="update-example"><span class="pill warn">Stopped · 3–2</span><span>Reason: Rain</span></div>
    <button class="btn btn-lime btn-block" data-act="closeModal" aria-label="Close what’s new">Got it</button>`;
}

BIND.incompleteNote = (_, el) => {
  S.modal.note = el.value;
  syncIncompleteButtons();
};

BIND.finishDayReason = (_, el) => {
  S.modal.note = el.value;
  syncIncompleteButtons();
};

ACT.incompleteReason = ({ reason }) => {
  S.modal.reason = reason;
  S.modal.note = reason === 'Other' ? '' : reason;
  paintModal();
};

ACT.confirmIncomplete = async () => {
  if (!hasIncompleteReason()) return;
  const md = S.modal;
  await queue;
  applyServer(await api(`/api/matches/${md.id}/incomplete`, { method: 'POST', body: { note: md.note } }));
  S.modal = null;
  paintModal();
  renderMatch();
};

function paintModal() {
  if (!S.modal) {
    clearTimeout(modalCloseTimer);
    $modal.innerHTML = '';
    document.body.style.overflow = '';
    return;
  }
  clearTimeout(modalCloseTimer);
  const fresh = !$modal.firstChild;
  if (fresh) modalReturnFocus = document.activeElement;
  document.body.style.overflow = 'hidden';
  const body = { result: resultSheet, lineup: lineupSheet, finishDay: finishDaySheet, deleteDay: deleteDaySheet, incomplete: incompleteSheet, whatsNew: whatsNewSheet, comments: commentsSheet }[S.modal.type]();
  const labels = { result: 'Match result', lineup: 'Match lineup', finishDay: 'Stop Tennis', deleteDay: 'Delete Tennis', incomplete: 'Stop match', whatsNew: 'What’s new in Slice', comments: S.modal.match ? 'Match comments' : 'Session comments' };
  $modal.innerHTML = part(h`<div class="overlay" data-act="overlay" style="${fresh ? '' : 'animation:none'}"><div class="sheet stack" role="dialog" aria-modal="true" aria-label="${labels[S.modal.type]}" style="${fresh ? '' : 'animation:none'}"><div class="grabber"></div>${body}</div></div>`);
  if (fresh) requestAnimationFrame(() => $modal.querySelector('.sheet [aria-label="Close"]')?.focus());
}
let modalCloseTimer;
let modalReturnFocus;
ACT.overlay = (_, el, e) => {
  if (e.target === el) ACT.closeModal();
};
ACT.closeModal = () => {
  if (!S.modal) return;
  S.modal = null;
  $modal.querySelector('.overlay')?.classList.add('closing');
  modalCloseTimer = setTimeout(() => {
    paintModal();
    if (modalReturnFocus?.isConnected) modalReturnFocus.focus();
    modalReturnFocus = null;
  }, 200);
};

function showWhatsNew() {
  if (S.modal) return;
  S.modal = { type: 'whatsNew' };
  paintModal();
}

ACT.resultModal = ({ id }) => {
  const m = S.view.matches.find((x) => x.id === +id);
  const format = S.view.day.format;
  let a = 0;
  let b = 0;
  let tb = ['', ''];
  if (m.score) ({ a, b } = m.score);
  else if (m.points) ({ a, b } = scoreFromState(replay(format, m.points)));
  if (m.score?.tb) tb = [...m.score.tb];
  S.modal = { type: 'result', id: m.id, a, b, tb, note: '', correcting: m.status === 'completed' };
  paintModal();
};

const sheetHead = (title) => h`<div class="row between"><h2>${title}</h2><button class="circle" data-act="closeModal" aria-label="Close">${I.x}</button></div>`;

function resultSheet() {
  const md = S.modal;
  const m = S.view.matches.find((x) => x.id === md.id);
  const format = S.view.day.format;
  const showTb = format === 'set' && ((Math.max(md.a, md.b) === 6 && Math.min(md.a, md.b) === 5) || (Math.max(md.a, md.b) === 7 && Math.min(md.a, md.b) === 6));
  const check = validateResult(format, { a: md.a, b: md.b, tb: showTb ? md.tb.map((v) => (v === '' ? null : Number(v))) : null });
  const stepper = (k) => h`<div class="stepper"><button type="button" data-act="rs" data-k="${k}" data-d="-1" aria-label="Minus">−</button><output>${md[k]}</output><button type="button" data-act="rs" data-k="${k}" data-d="1" aria-label="Plus">+</button></div>`;
  return h`${sheetHead(md.correcting ? 'Correct score' : 'Final score')}
    <div class="card score-entry">
      <span class="team">${team(m.teamA)}</span>${stepper('a')}
      <span class="team">${team(m.teamB)}</span>${stepper('b')}
    </div>
    ${showTb ? h`<div class="row">
      <label class="field grow"><span>Tiebreak, ${first(m.teamA[0])}</span><input type="number" inputmode="numeric" min="0" value="${md.tb[0]}" data-bind="tb" data-i="0"></label>
      <label class="field grow"><span>Tiebreak, ${first(m.teamB[0])}</span><input type="number" inputmode="numeric" min="0" value="${md.tb[1]}" data-bind="tb" data-i="1"></label></div>` : ''}
    ${md.correcting ? h`<label class="field"><span>Reason (optional)</span><input type="text" maxlength="200" value="${md.note}" data-bind="rnote"></label>` : ''}
    <div id="resultCheck">${md.touched || check.ok ? resultCheck(check, m) : ''}</div>
    ${cta(md.correcting ? 'Save correction' : 'Save result', `data-act="saveResult" id="saveResultBtn" ${check.ok ? '' : 'disabled'}`)}`;
}

function resultCheck(check, m) {
  if (!check.ok) return h`<div class="error">${check.error}</div>`;
  return h`<div class="ok-note">${team(check.winner === 'A' ? m.teamA : m.teamB)} win ${formatScore(check.score, check.winner)}</div>`;
}

ACT.rs = ({ k, d }) => {
  const max = S.view.day.format === 'set' ? 7 : 40;
  S.modal[k] = Math.max(0, Math.min(max, S.modal[k] + Number(d)));
  S.modal.touched = true;
  paintModal();
};
BIND.tb = ({ i }, el) => {
  S.modal.tb[+i] = el.value;
  const md = S.modal;
  const m = S.view.matches.find((x) => x.id === md.id);
  const check = validateResult(S.view.day.format, { a: md.a, b: md.b, tb: md.tb.map((v) => (v === '' ? null : Number(v))) });
  document.getElementById('resultCheck').innerHTML = part(resultCheck(check, m));
  document.getElementById('saveResultBtn').disabled = !check.ok;
};
BIND.rnote = (_, el) => {
  S.modal.note = el.value;
};
ACT.saveResult = async () => {
  const md = S.modal;
  const showTb = S.view.day.format === 'set' && ((Math.max(md.a, md.b) === 6 && Math.min(md.a, md.b) === 5) || (Math.max(md.a, md.b) === 7 && Math.min(md.a, md.b) === 6));
  const tb = showTb && md.tb.some((v) => v !== '') ? md.tb.map((v) => (v === '' ? null : Number(v))) : null;
  await queue;
  const updated = await api(`/api/matches/${md.id}/result`, { method: 'POST', body: { score: { a: md.a, b: md.b, tb }, note: md.note } });
  S.modal = null;
  paintModal();
  applyServer(updated);
  toast(md.correcting ? 'Corrected · logged' : 'Result saved');
  if (location.hash.includes('/match/')) renderMatch();
  else {
    await loadDay(S.view.day.id);
    renderDay();
  }
};

ACT.lineupModal = ({ id }) => {
  const m = S.view.matches.find((x) => x.id === +id);
  S.modal = { type: 'lineup', id: m.id, note: '', plan: { matches: [{ court: m.court, kind: m.kind, teamA: [...m.teamA], teamB: [...m.teamB], notes: [] }], suggested: false } };
  paintModal();
};

function lineupSheet() {
  const m = S.view.matches.find((x) => x.id === S.modal.id);
  const completed = m.status === 'completed';
  return h`${sheetHead(completed ? 'Correct players' : 'Edit match')}
    ${planEditor(S.modal.plan, 'modal', m.id)}
    ${completed ? h`<label class="field"><span>Reason (optional)</span><input type="text" maxlength="200" data-bind="lnote"></label>` : ''}
    ${cta('Save', 'data-act="saveLineup"')}
    ${m.status !== 'live' ? h`<button class="btn btn-danger btn-block" data-act="deleteMatch" data-id="${m.id}">Remove match</button>` : ''}`;
}
BIND.lnote = (_, el) => {
  S.modal.note = el.value;
};
ACT.saveLineup = async () => {
  const { court, kind, teamA, teamB } = S.modal.plan.matches[0];
  if ([...teamA, ...teamB].some((x) => x == null)) throw new Error('Fill every player slot');
  await api(`/api/matches/${S.modal.id}`, { method: 'PATCH', body: { court, kind, teamA, teamB, note: S.modal.note } });
  S.modal = null;
  paintModal();
  await loadDay(S.view.day.id);
  renderDay();
  toast('Match updated');
};

// ---------- First-run: intro, tips, checklist ----------
function store(k, v) { try { localStorage.setItem(k, v); } catch {} }
function readLocal(k) { try { return localStorage.getItem(k); } catch { return null; } }
function seen(k) { try { return localStorage.getItem(`slice.seen.${k}`) === '1'; } catch { return true; } }
function markSeen(k) { store(`slice.seen.${k}`, '1'); }

// A one-time hint. Dismissed hints never come back (Settings can reset them).
function tip(key, title, text, onGlass = false) {
  if (seen(`tip.${key}`)) return '';
  return h`<div class="tip ${onGlass ? 'on-glass' : ''}" role="note"><div class="grow"><b>${title}</b><p>${text}</p></div>
    <button class="circle" data-act="dismissTip" data-key="${key}" aria-label="Dismiss tip">${I.x}</button></div>`;
}
ACT.dismissTip = ({ key }, el) => {
  markSeen(`tip.${key}`);
  const card = el.closest('.tip');
  card.classList.add('leaving');
  setTimeout(() => card.remove(), 220);
};

function checklist(days, players) {
  if (seen('checklist')) return '';
  const steps = [
    ['Add your players', players.filter((p) => !p.archived).length >= 4, '#/players'],
    ['Start a session', days.length > 0, '#/day/new'],
    ['Score a match', days.some((d) => d.completedCount > 0), days[0] ? `#/day/${days[0].id}` : '#/day/new'],
    ['Share the player link', seen('shared'), days[0] ? `#/day/${days[0].id}/setup` : '#/day/new'],
  ];
  const done = steps.filter((x) => x[1]).length;
  if (done === steps.length) return '';
  return h`<section class="card checklist" style="margin-top:16px">
    <div class="row between"><div><h2>Getting started</h2><p class="note">${done} of ${steps.length} done</p></div>
      <button class="btn btn-text btn-sm" data-act="hideChecklist">Hide</button></div>
    <div class="bar-track"><span style="width:${(done / steps.length) * 100}%"></span></div>
    <ol class="steps">${steps.map(([label, ok, href]) => h`<li class="${ok ? 'ok' : ''}"><a href="${href}"><span class="tick">${ok ? I.check : ''}</span>${label}${ok ? '' : h`<span class="go">${I.arrow}</span>`}</a></li>`)}</ol>
  </section>`;
}
ACT.hideChecklist = () => {
  markSeen('checklist');
  route();
};

const SLIDES = [
  ['intro-1.jpg', 'Run the day', 'Mark who showed up. Pick one format so every result compares.'],
  ['court-1.jpg', 'Fair matchups', 'Fewest matches play first. Partners and opponents rotate.'],
  ['intro-2.jpg', 'Every point', 'Big tap targets, deuce and tiebreaks handled, Undo for slips.'],
  ['potd.jpg;--pos:82% 50%', 'Crown the day', 'Live standings, a share link for players and a Player of the Day.'],
];
let introIndex = 0;

function renderIntro() {
  paint(h`<div class="intro" id="intro">
    <div class="intro-track" id="introTrack">${SLIDES.map(([img, title, text], i) => h`<section class="intro-slide photo" style="${photo(img)}" aria-hidden="${i !== introIndex}">
      <div class="intro-copy glass"><h1>${title}</h1><p>${text}</p></div>
    </section>`)}</div>
    <div class="intro-top">${wordmark()}<button class="btn btn-glass btn-sm" data-act="introDone">Skip</button></div>
    <div class="intro-nav">
      <button class="circle glass" data-act="introStep" data-d="-1" aria-label="Previous" id="introPrev">${I.back}</button>
      <div class="dots" id="introDots">${SLIDES.map((_, i) => h`<span class="${i === introIndex ? 'on' : ''}"></span>`)}</div>
      <button class="intro-next" data-act="introStep" data-d="1" aria-label="Next" id="introNext">${I.arrow}</button>
    </div>
  </div>`);
  setIntro(introIndex, false);
  bindIntroSwipe();
}

function setIntro(i, animate = true) {
  introIndex = Math.max(0, Math.min(SLIDES.length - 1, i));
  const track = document.getElementById('introTrack');
  if (!track) return;
  track.style.transition = animate ? '' : 'none';
  track.style.transform = `translateX(${-introIndex * 100}%)`;
  document.querySelectorAll('#introDots span').forEach((d, k) => d.classList.toggle('on', k === introIndex));
  document.querySelectorAll('.intro-slide').forEach((sl, k) => sl.setAttribute('aria-hidden', String(k !== introIndex)));
  document.getElementById('introPrev').style.visibility = introIndex ? 'visible' : 'hidden';
  const next = document.getElementById('introNext');
  next.classList.toggle('last', introIndex === SLIDES.length - 1);
  next.innerHTML = introIndex === SLIDES.length - 1 ? '<span>Get started</span>' : part(I.arrow);
}

ACT.introStep = ({ d }) => {
  if (+d > 0 && introIndex === SLIDES.length - 1) return ACT.introDone();
  setIntro(introIndex + Number(d));
};
ACT.introDone = async () => {
  markSeen('intro');
  introIndex = 0;
  await route();
  showWhatsNew();
};

// Swipe: the track follows the finger 1:1, resists at the ends, and on release
// the velocity decides the direction so a quick flick always turns the page.
function bindIntroSwipe() {
  const root = document.getElementById('intro');
  const track = document.getElementById('introTrack');
  let start = null;
  let samples = [];
  root.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button')) return;
    start = { x: e.clientX, y: e.clientY, w: root.clientWidth };
    samples = [{ x: e.clientX, t: e.timeStamp }];
    track.style.transition = 'none';
    root.setPointerCapture(e.pointerId);
  });
  root.addEventListener('pointermove', (e) => {
    if (!start) return;
    let dx = e.clientX - start.x;
    const atEdge = (dx > 0 && introIndex === 0) || (dx < 0 && introIndex === SLIDES.length - 1);
    if (atEdge) dx = (dx * start.w * 0.55) / (start.w + 0.55 * Math.abs(dx)); // rubber band
    track.style.transform = `translateX(calc(${-introIndex * 100}% + ${dx}px))`;
    samples.push({ x: e.clientX, t: e.timeStamp });
    if (samples.length > 5) samples.shift();
  });
  const end = (e) => {
    if (!start) return;
    const dx = e.clientX - start.x;
    const a = samples[0];
    const v = (e.clientX - a.x) / Math.max(1, e.timeStamp - a.t); // px per ms
    const projected = dx + v * 180;
    start = null;
    let step = 0;
    if (Math.abs(projected) > root.clientWidth * 0.3) step = projected < 0 ? 1 : -1;
    setIntro(introIndex + step);
  };
  root.addEventListener('pointerup', end);
  root.addEventListener('pointercancel', end);
}

// ---------- Install (everyone in the group keeps the app on their phone) ----------
let installEvent = null;
const UA = navigator.userAgent;
const isIOS = /iphone|ipad|ipod/i.test(UA) || (/Macintosh/.test(UA) && navigator.maxTouchPoints > 1);
const isAndroid = /android/i.test(UA);
const isIOSSafari = isIOS && !/CriOS|FxiOS|EdgiOS|OPiOS|GSA\//.test(UA);
const installUrl = () => `${location.origin}/install`;
function isStandalone() {
  return matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
}
const canInstall = () => !isStandalone() && (installEvent || isIOS);

function installTip() {
  if (!canInstall() || seen('tip.install')) return '';
  return h`<div class="tip install" role="note"><div class="grow"><b>Keep ${APP_NAME} on your phone</b>
    <p>${installEvent ? 'One tap and it opens like an app.' : 'Add it to your home screen in three taps.'}</p>
    ${installEvent ? h`<button class="btn btn-lime btn-sm" data-act="install" style="margin-top:10px">Install</button>` : h`<a class="btn btn-lime btn-sm" href="/install" style="margin-top:10px">Show me how</a>`}</div>
    <button class="circle" data-act="dismissTip" data-key="install" aria-label="Dismiss">${I.x}</button></div>`;
}

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installEvent = e;
  document.querySelectorAll('.install-slot').forEach((el) => (el.innerHTML = part(installTip())));
  if (location.pathname === '/install') renderInstall();
});
window.addEventListener('appinstalled', () => {
  installEvent = null;
  markSeen('tip.install');
  document.querySelectorAll('.install-slot').forEach((el) => (el.innerHTML = ''));
  if (location.pathname === '/install') renderInstall();
});

ACT.install = async () => {
  if (!installEvent) {
    location.href = '/install';
    return;
  }
  installEvent.prompt();
  await installEvent.userChoice;
  installEvent = null;
};

// /install: one link for the group chat. Android gets a real Install button,
// iPhone gets the Share, Add to Home Screen steps.
const shareIcon = svg('<path d="M12 3v12"/><path d="M8 7l4-4 4 4"/><path d="M5 11v8a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-8"/>');
const moreIcon = svg('<circle cx="12" cy="5" r="1.4" fill="currentColor"/><circle cx="12" cy="12" r="1.4" fill="currentColor"/><circle cx="12" cy="19" r="1.4" fill="currentColor"/>');
const addIcon = svg('<rect x="4" y="4" width="16" height="16" rx="4"/><path d="M12 8v8M8 12h8"/>');

function installSteps(steps) {
  return h`<ol class="install-steps">${steps.map(([icon, text]) => h`<li><span class="ic">${icon}</span><span>${text}</span></li>`)}</ol>`;
}

function renderInstall() {
  const viewToken = readLocal('slice.viewToken');
  const openHref = viewToken ? `/v/${viewToken}` : '/';
  let body;
  if (isStandalone()) {
    body = h`<h2>${APP_NAME} is on this phone</h2><p class="note">Open it from your home screen any time.</p>
      <a class="btn btn-lime cta btn-block" href="${openHref}"><span>Open ${APP_NAME}</span><span class="arrow">${I.arrow}</span></a>`;
  } else if (installEvent) {
    body = h`<h2>Install ${APP_NAME}</h2><p class="note">It sits on your home screen and opens full screen, like any app.</p>
      ${cta('Install', 'data-act="install"')}`;
  } else if (isIOS && !isIOSSafari) {
    body = h`<h2>Open this page in Safari</h2><p class="note">iPhone can only add apps to the home screen from Safari.</p>
      ${installSteps([[I.share, 'Copy this link'], [I.arrow, 'Paste it into Safari'], [addIcon, 'Follow the steps there']])}
      <button class="btn btn-dark btn-block" data-act="copyInstall">Copy link</button>`;
  } else if (isIOS) {
    body = h`<h2>Add ${APP_NAME} to your iPhone</h2>
      ${installSteps([[shareIcon, h`Tap <b>Share</b> in Safari’s toolbar`], [addIcon, h`Scroll and tap <b>Add to Home Screen</b>`], [I.check, h`Tap <b>Add</b>`]])}
      <p class="note">${APP_NAME} then opens from its own icon, full screen.</p>`;
  } else if (isAndroid) {
    body = h`<h2>Add ${APP_NAME} to your phone</h2>
      ${installSteps([[moreIcon, h`Open Chrome’s <b>menu</b> (three dots)`], [addIcon, h`Tap <b>Install app</b> or <b>Add to Home screen</b>`], [I.check, h`Tap <b>Install</b>`]])}`;
  } else {
    body = h`<h2>Open this on your phone</h2><p class="note">Send yourself this link, open it on the phone, and follow the steps for iPhone or Android.</p>
      <div class="share-box">${installUrl()}</div>
      <button class="btn btn-dark btn-block" data-act="copyInstall">Copy link</button>`;
  }
  paint(h`<div class="install-page photo" style="${photo('hero-signin.jpg')}">
    <div class="head"><img src="/icon-192.png" alt="" width="84" height="84"><h1 class="install-brand">${brandCopy()}</h1><p class="sub">Sridhar’s Tennis Academy</p></div>
    <section class="sheet-card stack">${body}<a class="btn btn-light btn-block" href="/">Open app</a></section>
  </div>`);
}

ACT.shareInstall = async () => {
  const url = installUrl();
  if (navigator.share) {
    try {
      await navigator.share({ title: APP_NAME, text: `Get ${APP_NAME} on your phone`, url });
      return;
    } catch { /* fall back to copying */ }
  }
  ACT.copyInstall();
};

ACT.copyInstall = async () => {
  try {
    await navigator.clipboard.writeText(installUrl());
    toast('Link copied');
  } catch {
    prompt('Copy this link:', installUrl());
  }
};

if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
  addEventListener('load', () => navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' }).then((registration) => registration.update()).catch(() => {}));
}

// ---------- Settings ----------
function renderSettings() {
  paint(h`${topbar({ back: '#/', title: 'Settings' })}
  <div class="wrap">
    <div class="section-head" style="margin-top:8px"><h2>Club password</h2></div>
    <form class="card stack" data-form="password">
      <label class="field"><span>Current</span><input type="password" name="current" autocomplete="current-password" required></label>
      <label class="field"><span>New, 6 or more characters</span><input type="password" name="next" autocomplete="new-password" minlength="6" required></label>
      <div class="error" data-error hidden></div>
      <button class="btn btn-dark btn-block" type="submit">Change password</button>
      <p class="note">Everyone else signs in again with the new one.</p>
    </form>

    <div class="section-head"><h2>Help</h2></div>
    <div class="card list-actions">
      <button data-act="replayIntro">${I.cal}<span class="grow">Replay the intro</span>${I.arrow}</button>
      <button data-act="resetTips">${I.star}<span class="grow">Show tips and checklist again</span>${I.arrow}</button>
    </div>

    <div class="section-head"><h2>Get the app</h2></div>
    <div class="card list-actions">
      ${isStandalone() ? '' : h`<button data-act="install">${addIcon}<span class="grow">Add ${APP_NAME} to this phone</span>${I.arrow}</button>`}
      <button data-act="shareInstall">${I.share}<span class="grow">Send the install link to the group</span>${I.arrow}</button>
    </div>
    <div class="section-head"><h2>Account</h2></div>
    <div class="card list-actions">
      <button data-act="logout">${I.out}<span class="grow">Sign out of this device</span></button>
    </div>
    <p class="foot">${APP_NAME} · Sridhar’s Tennis Academy</p>
  </div>
  ${homeTabs('settings')}`);
}
ACT.replayIntro = () => {
  try { localStorage.removeItem('slice.seen.intro'); } catch {}
  introIndex = 0;
  go('#/');
};
ACT.resetTips = () => {
  try {
    for (const k of Object.keys(localStorage)) if (k.startsWith('slice.seen.') && k !== 'slice.seen.intro') localStorage.removeItem(k);
  } catch {}
  toast('Tips are back');
};

// ---------- Public, read-only player view ----------
let publicVisibilityHandler;
async function showPublic(token) {
  const nav = navId;
  let lastJson = null;
  let inFlight = false;
  if (publicVisibilityHandler) document.removeEventListener('visibilitychange', publicVisibilityHandler);
  const load = async () => {
    if (inFlight || nav !== navId) return;
    inFlight = true;
    try {
      const res = await fetch(`/api/public/${encodeURIComponent(token)}`, { cache: 'no-store' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
      if (nav !== navId) return;
      connection();
      const json = JSON.stringify(data);
      if (json !== lastJson) {
        S.view = data;
        lastJson = json;
        if (location.hash.match(/^#\/awards\/(player|pair)$/)) renderAward(location.hash.split('/').at(-1), true);
        else renderPublic();
        refreshCommentList(data);
      }
    } catch (err) {
      if (nav !== navId) return;
      if (lastJson) connection('Live updates paused. Retrying automatically.');
      else paint(h`<div class="wrap" style="padding-top:40px">${empty('Couldn’t open the live view', err.message || 'Check the link and try again.', h`<button class="btn btn-dark" data-act="retryRoute">Try again</button>`)}</div>`);
    } finally {
      inFlight = false;
    }
  };
  await load();
  if (nav !== navId) return;
  pollTimer = setInterval(() => document.visibilityState === 'visible' && load(), 10000);
  publicVisibilityHandler = () => { if (document.visibilityState === 'visible') load(); };
  document.addEventListener('visibilitychange', publicVisibilityHandler);
}

function renderPublic() {
  const live = byStatus('live');
  const next = byStatus('scheduled');
  const done = newestFirst(byStatus('completed'));
  const incomplete = byStatus('incomplete');
  paint(h`<div class="wrap">
    ${dayHero(true)}
    <a class="report-download" href="/api/public/${readLocal('slice.viewToken') ?? ''}/report.pdf" download>${I.download}<span>Download daily report</span><strong>PDF</strong></a>
    ${commentButton(S.view)}
    ${S.view.day.finishedAt ? h`<section class="card session-finished"><span class="eyebrow">SESSION COMPLETE</span><h2>Celebrate the day</h2><div class="row wrap-row"><a class="btn btn-lime" href="#/awards/player">Player award</a><a class="btn btn-light" href="#/awards/pair">Pair award</a></div></section>` : ''}
    <div class="install-slot">${installTip()}</div>
    ${tip('viewer', 'Live view', 'Scores and standings update on their own.')}
    <div style="margin-top:16px">${potdCard(S.view.potd)}${ruleLine()}</div>
    ${live.length ? h`<div class="section-head"><h2>On court</h2><span class="pill live">${live.length} live</span></div><div class="stack">${live.map((m) => matchCard(m, false))}</div>` : ''}
    ${next.length ? h`<div class="section-head"><h2>Up next</h2><span class="count">${next.length}</span></div><div class="stack">${next.map((m) => matchCard(m, false))}</div>` : ''}
    <div class="section-head"><h2>Results</h2><span class="count">${done.length}</span></div>
    ${done.length ? h`<div class="stack">${done.map((m) => matchCard(m, false))}</div>` : empty('No results yet', '')}
    ${incomplete.length ? h`<div class="section-head"><h2>Stopped</h2><span class="count">Not counted</span></div><div class="stack">${incomplete.map((m) => matchCard(m, false))}</div>` : ''}
    <div class="section-head"><h2>Leaderboard</h2></div>
    ${board()}
    <p class="foot">Live · updated ${new Date().toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}</p>
  </div>`);
}

route().then(() => {
  if (location.pathname.startsWith('/v/') || seen('intro')) setTimeout(showWhatsNew, 250);
});
