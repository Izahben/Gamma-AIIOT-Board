'use strict';
/* Gamma app. Plain JavaScript, no libraries, no network calls except Supabase sign-in and the Gamma backend.
   Everything that comes from the network is shown with textContent, never as HTML. */

// ---------------------------------------------------------------- small helpers
const $ = (id) => document.getElementById(id);
const h = (tag, props = {}, ...kids) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, '');
    else if (v !== false && v != null) el.setAttribute(k, v);
  }
  el.append(...kids.flat().filter((x) => x != null && x !== false));
  return el;
};
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
  del(k) { try { localStorage.removeItem(k); } catch { /* private mode */ } },
};
let toastTimer;
function toast(text) {
  const t = $('toast');
  t.textContent = text;
  t.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), 3500);
}

// ---------------------------------------------------------------- config
let cfg = { projectUrl: '', publishableKey: '', backendUrl: '' };
const backendBase = () => (store.get('gamma.backend') || cfg.backendUrl || location.origin).replace(/\/+$/, '');

// ---------------------------------------------------------------- sign-in (Supabase Auth REST)
const SESSION_KEY = 'gamma.session';
const auth = {
  session: null,
  load() { try { this.session = JSON.parse(store.get(SESSION_KEY) || 'null'); } catch { this.session = null; } },
  save(s) { this.session = s; if (s) store.set(SESSION_KEY, JSON.stringify(s)); else store.del(SESSION_KEY); },
  async request(path, body, token) {
    let res;
    try {
      res = await fetch(cfg.projectUrl + '/auth/v1/' + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', apikey: cfg.publishableKey, ...(token ? { Authorization: 'Bearer ' + token } : {}) },
        body: JSON.stringify(body ?? {}),
      });
    } catch { throw new Error('Could not reach the sign-in service. Check your internet connection.'); }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(friendlyAuthError(data));
    return data;
  },
  toSession(d) {
    return {
      access_token: d.access_token, refresh_token: d.refresh_token,
      expires_at: d.expires_at ?? Math.floor(Date.now() / 1000) + (d.expires_in ?? 3600),
      user: { id: d.user?.id, email: d.user?.email },
    };
  },
  async signIn(email, password) {
    this.save(this.toSession(await this.request('token?grant_type=password', { email, password })));
  },
  async signUp(email, password) {
    const d = await this.request('signup', { email, password });
    if (d.access_token) { this.save(this.toSession(d)); return 'signed-in'; }
    return 'confirm-email';
  },
  refreshing: null,
  refresh() {                                   // one refresh at a time, shared by parallel requests
    this.refreshing ??= this.doRefresh().finally(() => { this.refreshing = null; });
    return this.refreshing;
  },
  async doRefresh() {
    if (!this.session?.refresh_token) throw new Error('Signed out');
    try {
      this.save(this.toSession(await this.request('token?grant_type=refresh_token', { refresh_token: this.session.refresh_token })));
    } catch (err) {
      if (/reach/i.test(err.message)) throw err;      // offline: keep the session, try again later
      this.save(null); throw new Error('Signed out');
    }
  },
  async token() {
    if (!this.session) throw new Error('Signed out');
    if (this.session.expires_at - 60 < Date.now() / 1000) await this.refresh();
    return this.session.access_token;
  },
  async signOut() {
    const t = this.session?.access_token;
    this.save(null);
    if (t) { try { await this.request('logout?scope=local', {}, t); } catch { /* already local-signed-out */ } }
  },
};
function friendlyAuthError(d) {
  const m = String(d.error_description || d.msg || d.message || d.error || '');
  if (/invalid login/i.test(m)) return 'Wrong email or password.';
  if (/not confirmed/i.test(m)) return 'Confirm your email first: open the link Supabase sent you, then sign in.';
  if (/already registered|already been registered/i.test(m)) return 'That email already has an account. Use Sign in.';
  if (/password/i.test(m) && /(short|least|weak|characters)/i.test(m)) return 'Use a longer password (at least 8 characters).';
  if (/rate limit|too many/i.test(m)) return 'Too many attempts. Wait a few minutes and try again.';
  if (/invalid.*api.*key|apikey/i.test(m)) return 'The app has the wrong Supabase key. Check app/config.json.';
  return m || 'Sign-in failed. Try again.';
}

// ---------------------------------------------------------------- backend client
class ApiError extends Error { constructor(msg, status, extra) { super(msg); this.status = status; this.extra = extra; } }

async function call(method, path, body, retried = false) {
  let token;
  try { token = await auth.token(); } catch (e) { if (!auth.session) { showAuth(); } throw new ApiError(e.message, 401); }
  let res;
  try {
    res = await fetch(backendBase() + path, {
      method,
      headers: { Authorization: 'Bearer ' + token, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30000),
    });
  } catch { throw new ApiError('Could not reach the Gamma server. Check your internet connection and the backend address in Settings.', 0); }
  const data = await res.json().catch(() => null);
  if (res.status === 401 && !retried) {
    try { await auth.refresh(); return call(method, path, body, true); } catch { showAuth(); throw new ApiError('Please sign in again.', 401); }
  }
  if (!res.ok) throw new ApiError(data?.error || `Server error (${res.status})`, res.status, data);
  return data;
}

// ---------------------------------------------------------------- app state
const app = {
  boards: [],
  boardId: store.get('gamma.board'),
  state: null,          // state of the selected board
  messages: [],
  live: false,          // websocket connected
  loadedBoards: false,
};
const selected = () => app.boards.find((b) => b.id === app.boardId) || null;
const boardPath = (suffix = '') => `/v1/boards/${app.boardId}${suffix}`;

function selectBoard(id) {
  if (app.boardId === id) return;
  app.boardId = id; app.state = null; app.messages = [];
  if (id) store.set('gamma.board', id); else store.del('gamma.board');
}

async function loadBoards() {
  app.boards = await call('GET', '/v1/boards');
  app.loadedBoards = true;
  if (!selected()) selectBoard(app.boards[0]?.id ?? null);
  if (app.boardId) {
    try { app.state = await call('GET', boardPath('/state')); } catch (e) { if (e.status === 404) { selectBoard(app.boards[0]?.id ?? null); } }
  }
  paintBoardChip();
}

function paintBoardChip() {
  const b = selected();
  $('board-name').textContent = b ? b.name : 'No board';
  $('board-dot').classList.toggle('live', Boolean(b && b.online));
}

// ---------------------------------------------------------------- live updates (WebSocket)
let ws, wsTimer, wsDelay = 1000, wsWanted = false;
async function connectLive() {
  wsWanted = true;
  if (ws && ws.readyState <= 1) return;
  let token;
  try { token = await auth.token(); } catch { return; }
  const url = backendBase().replace(/^http/, 'ws') + '/v1/ws';
  try { ws = new WebSocket(url); } catch { return scheduleReconnect(); }
  const mine = ws;
  mine.onopen = () => mine.send(JSON.stringify({ t: 'auth', token }));
  mine.onmessage = (e) => {
    let m; try { m = JSON.parse(e.data); } catch { return; }
    if (m.t === 'ready') { app.live = true; wsDelay = 1000; if (app.loadedBoards) loadBoards().then(refreshView).catch(() => {}); }
    else onLive(m);
  };
  mine.onclose = () => { if (ws === mine) { app.live = false; ws = null; if (wsWanted) scheduleReconnect(); } };
  mine.onerror = () => {};
}
function scheduleReconnect() {
  clearTimeout(wsTimer);
  wsTimer = setTimeout(connectLive, wsDelay);
  wsDelay = Math.min(wsDelay * 2, 15000);
}
function disconnectLive() { wsWanted = false; clearTimeout(wsTimer); try { ws?.close(); } catch { /* closed */ } ws = null; app.live = false; }

function onLive(m) {
  if (m.t === 'board') {
    const b = app.boards.find((x) => x.id === m.id);
    if (b) { b.online = m.online; if (app.state && m.id === app.boardId) app.state.online = m.online; }
    paintBoardChip(); view.update?.();
  } else if (m.t === 'state' && m.id === app.boardId) {
    app.state = { ...(app.state || {}), ...m.state };
    const b = selected(); if (b) b.online = Boolean(m.state.online);
    paintBoardChip(); view.update?.();
  } else if (m.t === 'message' && m.id === app.boardId) {
    if (!app.messages.some((x) => x.id === m.message.id)) app.messages.push(m.message);
    view.onMessage?.(m.message);
  } else if (m.t === 'event' && m.id === app.boardId) {
    toast(`Board: ${m.name}`);
  } else if (m.t === 'unlinked') {
    loadBoards().then(refreshView).catch(() => {});
  }
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden || !auth.session) return;
  if (!app.live) { wsDelay = 1000; connectLive(); }
  if (app.loadedBoards) loadBoards().then(refreshView).catch(() => {});
});

// ---------------------------------------------------------------- routing and layout
const ROUTES = {};
let view = {};                    // the page on screen: { update?, onMessage? }
let route = 'home';

function currentRoute() {
  const r = location.hash.replace('#', '');
  return ROUTES[r] ? r : 'home';
}
function refreshView() { render(); }
function render() {
  route = currentRoute();
  document.querySelectorAll('.sidebar a').forEach((a) => {
    if (a.dataset.route === route) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  });
  view = {};
  const root = h('div', { class: 'page' });
  $('view').replaceChildren(root);
  ROUTES[route](root);
}
function openMenu(open) {
  $('sidebar').classList.toggle('open', open);
  $('scrim').classList.toggle('show', open);
  $('menu-btn').setAttribute('aria-expanded', String(open));
  $('menu-btn').setAttribute('aria-label', open ? 'Close menu' : 'Open menu');
}
$('menu-btn').addEventListener('click', () => openMenu(!$('sidebar').classList.contains('open')));
$('scrim').addEventListener('click', () => openMenu(false));
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') openMenu(false); });
window.addEventListener('hashchange', () => { openMenu(false); render(); $('view').focus({ preventScroll: true }); });

const offlineBanner = () => {
  const b = selected();
  if (!b) return null;
  return b.online ? null : h('div', { class: 'banner' }, 'This board is offline. Power it on and make sure it is on Wi-Fi. You can still see its last known state.');
};
const noBoard = (what) => h('div', { class: 'card empty' },
  h('p', {}, `Link a Gamma board to ${what}.`),
  h('p', {}, h('a', { class: 'btn btn-accent', href: '#boards' }, 'Link a board')));

async function run(button, status, work, okText) {
  button.disabled = true;
  if (status) { status.className = 'status'; status.textContent = ''; }
  try { const out = await work(); if (status && okText) { status.className = 'status good'; status.textContent = okText; } return out; }
  catch (e) { if (status) { status.className = 'status bad'; status.textContent = e.message; } else toast(e.message); }
  finally { button.disabled = false; }
}

// ---------------------------------------------------------------- pairing form (used on Home and My boards)
function pairForm(onLinked) {
  const code = h('input', { id: 'pair-code', placeholder: 'XXXX-XXXX-XXXX-XXXX', autocomplete: 'off', autocapitalize: 'characters', spellcheck: 'false', maxlength: '42', required: true });
  const status = h('p', { class: 'status', role: 'status' });
  const btn = h('button', { class: 'btn btn-accent', type: 'submit' }, 'Link board');
  const form = h('form', { class: 'stack', onsubmit: async (e) => {
    e.preventDefault();
    await run(btn, status, async () => {
      const b = await call('POST', '/v1/boards/claim', { code: code.value });
      await loadBoards(); selectBoard(b.id); paintBoardChip();
      app.state = await call('GET', boardPath('/state')).catch(() => null);
      toast(`${b.name} linked`);
      onLinked?.(b);
    });
  } },
    h('div', { class: 'field' }, h('label', { for: 'pair-code' }, 'Pairing code from the board screen'), code),
    h('p', { class: 'hint' }, 'Power on your Gamma board. Its screen shows a 16-character code. It works for 10 minutes and only once.'),
    btn, status);
  return form;
}

// ---------------------------------------------------------------- pages
ROUTES.home = (root) => {
  const b = selected();
  const email = auth.session?.user?.email ?? '';
  root.append(h('div', { class: 'card hero' },
    h('h1', {}, 'Welcome to Gamma'),
    h('p', { class: 'muted' }, email ? `Signed in as ${email}` : ''),
    b ? h('p', { class: 'row' }, h('span', { class: 'dot' + (b.online ? ' live' : '') }), h('b', {}, b.name), h('span', { class: 'muted' }, b.online ? 'online' : 'offline'))
      : h('p', { class: 'muted' }, 'No board linked yet.')));
  root.append(h('div', { class: 'actions' },
    h('a', { class: 'action' + (b ? '' : ' primary'), href: '#boards' }, h('b', {}, b ? 'My boards' : 'Link your device'), h('span', {}, b ? 'Switch or add a Gamma board' : 'Enter the code shown on the board screen')),
    h('a', { class: 'action' + (b ? ' primary' : ''), href: '#ask' }, h('b', {}, 'Ask Gamma'), h('span', {}, 'Chat or give commands, for example “turn on my lights”')),
    h('a', { class: 'action', href: '#configure' }, h('b', {}, 'Configure device'), h('span', {}, 'Add LEDs, relays, servos and set hardware pins'))));
  if (!b) { root.append(h('h2', {}, 'Link your device'), h('div', { class: 'card' }, pairForm(() => { location.hash = 'things'; }))); }
  else if (offlineBanner()) { root.append(h('div', { style: 'margin-top:16px' }, offlineBanner())); }
  view.update = () => { if (route === 'home') render(); };
};

ROUTES.ask = (root) => {
  const b = selected();
  if (!b) return root.append(h('h1', {}, 'Ask Gamma'), noBoard('chat with Gamma'));
  const thread = h('div', { class: 'thread', role: 'log', 'aria-live': 'polite', 'aria-label': 'Conversation' });
  const input = h('input', { id: 'ask-input', placeholder: 'Ask Gamma anything…', maxlength: '1000', autocomplete: 'off', 'aria-label': 'Message' });
  const send = h('button', { class: 'btn btn-accent', type: 'submit' }, 'Send');
  const sources = { app: 'You · phone', board: 'You · Gamma board' };

  const bubble = (m) => h('div', { class: 'msg ' + m.role, 'data-id': m.id },
    m.role === 'user' ? h('small', {}, `${sources[m.source] ?? 'You'} · ${new Date(m.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`) : null,
    m.content);
  const scroll = () => { thread.scrollTop = thread.scrollHeight; };
  const paint = () => {
    thread.replaceChildren(...app.messages.map(bubble));
    if (!app.messages.length) thread.append(h('div', { class: 'empty' }, h('p', {}, 'Say hello, or try one of these:'),
      h('div', { class: 'suggest' }, ...['List my devices', 'Turn on my lights', 'What is the battery level?', 'What is the weather in Washington DC?']
        .map((t) => h('button', { type: 'button', onclick: () => { input.value = t; form.requestSubmit(); } }, t)))));
    scroll();
  };

  const form = h('form', { class: 'composer', onsubmit: async (e) => {
    e.preventDefault();
    const text = input.value.trim();
    if (!text || send.disabled) return;
    input.value = ''; send.disabled = true;
    thread.querySelector('.empty')?.remove();
    const mine = h('div', { class: 'msg user' }, h('small', {}, 'You · phone'), text);
    const wait = h('div', { class: 'msg assistant pending' }, 'Thinking…');
    thread.append(mine, wait); scroll();
    try {
      const out = await call('POST', boardPath('/chat'), { message: text });
      if (out.state) app.state = out.state;
      await syncMessages();                       // picks up both messages (and anything the board said meanwhile)
      paint();
    } catch (err) {
      wait.className = 'msg assistant error'; wait.textContent = err.message;
    } finally { send.disabled = false; if (route === 'ask') input.focus(); }
  } }, input, send);

  const note = h('p', { class: 'hint', style: 'margin-bottom:8px' }, 'Messages you speak to the board also appear here.');
  root.append(h('div', { class: 'chat' }, h('div', { class: 'row' }, h('h1', { class: 'grow' }, 'Ask Gamma')), offlineBanner(), note, thread, form));

  async function syncMessages() {
    const last = app.messages.at(-1)?.id ?? 0;
    const fresh = await call('GET', boardPath(`/messages?after=${last}&limit=100`));
    for (const m of fresh) if (!app.messages.some((x) => x.id === m.id)) app.messages.push(m);
  }
  view.onMessage = () => { if (!send.disabled) paint(); };
  // first load: last 50 messages
  call('GET', boardPath('/messages?limit=50')).then((list) => { app.messages = list; paint(); }).catch(() => paint());
  paint();
};

const GPIO_LABEL = { mic_sck: 'Mic clock (SCK)', mic_ws: 'Mic word select (WS)', mic_sd: 'Mic data (SD)',
  amp_bclk: 'Speaker clock (BCLK)', amp_lrc: 'Speaker word select (LRC)', amp_din: 'Speaker data (DIN)',
  oled_sda: 'Screen SDA', oled_scl: 'Screen SCL', batt_adc: 'Battery sense (ADC)' };

function deviceCard(d, online) {
  const status = h('span', { class: 'meta' }, d.type === 'servo' ? `${d.angle}°` : d.on ? 'ON' : 'OFF');
  const err = h('p', { class: 'status bad', role: 'status' });
  let control;
  if (d.type === 'servo') {
    const slider = h('input', { type: 'range', min: '0', max: '180', value: String(d.angle ?? 90), 'aria-label': `${d.name} angle`, disabled: !online });
    slider.addEventListener('input', () => { status.textContent = `${slider.value}°`; });
    slider.addEventListener('change', async () => {
      err.textContent = '';
      try { await call('POST', boardPath('/servo'), { gpio: d.gpio, angle: Number(slider.value) }); }
      catch (e) { err.textContent = e.message; }
    });
    control = slider;
  } else {
    const box = h('input', { type: 'checkbox', role: 'switch', 'aria-label': d.name, disabled: !online });
    box.checked = d.on;
    box.addEventListener('change', async () => {
      err.textContent = ''; status.textContent = 'Pending…'; box.disabled = true;
      try { app.state = await call('POST', boardPath('/toggle'), { gpio: d.gpio, state: box.checked ? 1 : 0 }); view.update?.(); }
      catch (e) { box.checked = !box.checked; box.disabled = false; status.textContent = box.checked ? 'ON' : 'OFF'; err.textContent = e.message; }
    });
    control = h('label', { class: 'switch' }, box, h('i'));
  }
  return h('div', { class: 'card thing' },
    h('div', { class: 'row' }, h('div', { class: 'grow' }, h('div', { class: 'name' }, d.name), h('div', { class: 'meta' }, `${d.type.toUpperCase()} · GPIO ${d.gpio}`)), d.type === 'servo' ? status : control),
    d.type === 'servo' ? control : status, err);
}

ROUTES.things = (root) => {
  if (!selected()) return root.append(h('h1', {}, 'Things'), noBoard('see and control your devices'));
  const list = h('div', { class: 'grid' });
  const paint = () => {
    const ds = app.state?.devices ?? [];
    list.replaceChildren(...(ds.length ? ds.map((d) => deviceCard(d, selected()?.online)) : [h('div', { class: 'card empty', style: 'grid-column:1/-1' },
      h('p', {}, 'No devices yet.'), h('a', { class: 'btn btn-accent', href: '#configure' }, 'Add a device'))]));
  };
  root.append(h('h1', {}, 'Things'), h('p', { class: 'muted', style: 'margin-bottom:12px' }, `On ${selected().name}`), ...[offlineBanner(), list].filter(Boolean));
  paint();
  view.update = () => { if (document.activeElement?.type !== 'range') render(); };
};

ROUTES.configure = (root) => {
  const b = selected();
  if (!b) return root.append(h('h1', {}, 'Configure'), noBoard('configure it'));
  const st = app.state ?? { devices: [], blocked: {}, pins: {}, hw: {} };
  root.append(h('h1', {}, 'Configure device'), h('p', { class: 'muted' }, `Settings for ${b.name}`), ...[offlineBanner()].filter(Boolean));

  // add a device
  const name = h('input', { id: 'dev-name', maxlength: '23', required: true, placeholder: 'Desk LED', autocomplete: 'off' });
  const gpio = h('input', { id: 'dev-gpio', type: 'number', min: '0', max: '48', required: true, inputmode: 'numeric' });
  const type = h('select', { id: 'dev-type' }, h('option', { value: 'led' }, 'LED'), h('option', { value: 'relay' }, 'Relay'), h('option', { value: 'servo' }, 'Servo'));
  const addStatus = h('p', { class: 'status', role: 'status' });
  const addBtn = h('button', { class: 'btn btn-accent', type: 'submit' }, 'Add device');
  gpio.addEventListener('input', () => { const why = st.blocked?.[gpio.value]; addStatus.className = 'status' + (why ? ' bad' : ''); addStatus.textContent = why ? `GPIO ${gpio.value} ${why}.` : ''; });
  root.append(h('h2', {}, 'Add a device'), h('form', { class: 'card', onsubmit: async (e) => {
    e.preventDefault();
    await run(addBtn, addStatus, async () => {
      app.state = await call('POST', boardPath('/devices'), { gpio: Number(gpio.value), name: name.value.trim(), type: type.value });
      name.value = ''; gpio.value = ''; paintDevices();
    }, 'Added. It now appears in Things.');
  } },
    h('div', { class: 'field' }, h('label', { for: 'dev-name' }, 'Name (the AI uses this name)'), name),
    h('div', { class: 'field' }, h('label', { for: 'dev-gpio' }, 'GPIO pin'), gpio),
    h('div', { class: 'field' }, h('label', { for: 'dev-type' }, 'Type'), type),
    addBtn, addStatus));

  // existing devices
  const devList = h('div', { class: 'stack' });
  const paintDevices = () => {
    const ds = app.state?.devices ?? [];
    devList.replaceChildren(...(ds.length ? ds.map((d) => {
      const s = h('p', { class: 'status bad', role: 'status' });
      const del = h('button', { class: 'btn btn-danger btn-sm', type: 'button' }, 'Remove');
      let armed = false;
      del.addEventListener('click', async () => {
        if (!armed) { armed = true; del.textContent = 'Tap again to remove'; setTimeout(() => { armed = false; del.textContent = 'Remove'; }, 3000); return; }
        await run(del, s, async () => { app.state = await call('POST', boardPath('/remove'), { gpio: d.gpio }); paintDevices(); });
      });
      return h('div', { class: 'card' }, h('div', { class: 'row' }, h('div', { class: 'grow' }, h('b', {}, d.name), h('div', { class: 'hint mono' }, `${d.type.toUpperCase()} · GPIO ${d.gpio}`)), del), s);
    }) : [h('p', { class: 'hint' }, 'No devices yet.')]));
  };
  root.append(h('h2', {}, 'Your devices'), devList); paintDevices();

  // hardware pins
  const inputs = {};
  const pinFields = Object.entries(GPIO_LABEL).map(([key, label]) => {
    const inp = h('input', { id: 'pin-' + key, type: 'number', min: '0', max: '48', inputmode: 'numeric', placeholder: 'unused' });
    inp.value = st.pins?.[key] ?? '';
    inputs[key] = inp;
    return h('div', { class: 'field' }, h('label', { for: 'pin-' + key }, label), inp);
  });
  const fitted = h('input', { id: 'bat-fitted', type: 'checkbox' }); fitted.checked = st.hw?.batteryFitted !== false;
  const ratio = h('input', { id: 'bat-ratio', type: 'number', step: '0.01', min: '1', max: '10' }); ratio.value = st.hw?.batteryRatio ?? 2;
  const pinStatus = h('p', { class: 'status', role: 'status' });
  const pinBtn = h('button', { class: 'btn btn-accent', type: 'submit' }, 'Save pins');
  root.append(h('h2', {}, 'Hardware pins'), h('form', { class: 'card', onsubmit: async (e) => {
    e.preventDefault();
    const pins = {};
    for (const [k, inp] of Object.entries(inputs)) pins[k] = inp.value.trim() === '' ? null : Number(inp.value);
    await run(pinBtn, pinStatus, async () => {
      app.state = await call('POST', boardPath('/pins'), { pins, hw: { batteryFitted: fitted.checked, batteryRatio: Number(ratio.value) || 2 } });
    }, 'Saved on the board. Restart the board if a change does not take effect.');
  } },
    h('p', { class: 'hint' }, 'Match these to how your PCB is wired. Leave a pin empty if it is not used. Pins on the flash, PSRAM, USB or serial console are refused.'),
    h('div', { class: 'pins' }, ...pinFields),
    h('div', { class: 'group-title' }, 'Battery'),
    h('div', { class: 'row field' }, fitted, h('label', { for: 'bat-fitted', style: 'margin:0' }, 'A battery voltage divider is wired to the sense pin')),
    h('div', { class: 'field' }, h('label', { for: 'bat-ratio' }, 'Divider ratio (2 for two equal resistors)'), ratio),
    pinBtn, pinStatus));

  root.append(h('h2', {}, 'Buttons and switches'), h('div', { class: 'card' },
    h('p', {}, 'Rules like “when this button is pressed, toggle the lamp” need support in the board firmware, which is the next update. They will appear here.')));
  view.update = () => { /* keep what you are typing */ };
};

ROUTES.boards = (root) => {
  root.append(h('h1', {}, 'My boards'));
  const list = h('div', { class: 'stack', style: 'margin-top:12px' });
  const paint = () => {
    list.replaceChildren(...(app.boards.length ? app.boards.map((b) => {
      const isSel = b.id === app.boardId;
      const s = h('p', { class: 'status bad', role: 'status' });
      const nameInput = h('input', { value: b.name, maxlength: '23', 'aria-label': 'Board name', style: 'min-height:38px' });
      const rename = h('button', { class: 'btn btn-sm', type: 'button' }, 'Rename');
      rename.addEventListener('click', () => run(rename, s, async () => {
        const out = await call('PATCH', `/v1/boards/${b.id}`, { name: nameInput.value.trim() });
        b.name = out.name; paintBoardChip(); toast('Renamed');
      }));
      const unlink = h('button', { class: 'btn btn-danger btn-sm', type: 'button' }, 'Unlink');
      let armed = false;
      unlink.addEventListener('click', async () => {
        if (!armed) { armed = true; unlink.textContent = 'Tap again: this deletes chat history'; setTimeout(() => { armed = false; unlink.textContent = 'Unlink'; }, 4000); return; }
        await run(unlink, s, async () => { await call('DELETE', `/v1/boards/${b.id}`); if (isSel) selectBoard(null); await loadBoards(); paint(); });
      });
      return h('div', { class: 'card stack' },
        h('div', { class: 'row' }, h('span', { class: 'dot' + (b.online ? ' live' : '') }), h('b', { class: 'grow' }, b.name), isSel ? h('span', { class: 'chip ok' }, 'selected') : null,
          h('span', { class: 'chip' }, b.online ? 'online' : 'offline')),
        h('div', { class: 'row' }, h('div', { class: 'grow' }, nameInput), rename),
        h('div', { class: 'row' }, isSel ? null : h('button', { class: 'btn btn-sm btn-accent', type: 'button', onclick: async () => { selectBoard(b.id); try { app.state = await call('GET', boardPath('/state')); } catch { /* shown offline */ } paintBoardChip(); paint(); } }, 'Use this board'), unlink),
        s);
    }) : [h('div', { class: 'card empty' }, 'No boards linked yet.')]));
  };
  paint();
  root.append(list, h('h2', {}, 'Link a board'), h('div', { class: 'card' }, pairForm(() => paint())));
  view.update = () => { if (!document.activeElement || document.activeElement.tagName !== 'INPUT') paint(); };
};

ROUTES.settings = (root) => {
  const url = h('input', { id: 'backend-url', type: 'url', placeholder: location.origin, value: store.get('gamma.backend') || '', autocomplete: 'off', inputmode: 'url' });
  const status = h('p', { class: 'status', role: 'status' });
  const test = h('button', { class: 'btn', type: 'button' }, 'Test connection');
  const save = h('button', { class: 'btn btn-accent', type: 'submit' }, 'Save');
  test.addEventListener('click', () => run(test, status, async () => {
    const base = (url.value.trim() || cfg.backendUrl || location.origin).replace(/\/+$/, '');
    const r = await fetch(base + '/healthz', { signal: AbortSignal.timeout(8000) }).catch(() => null);
    if (!r || !r.ok) throw new Error('No Gamma server answered at that address.');
  }, 'Connected. The Gamma server answered.'));
  root.append(h('h1', {}, 'Settings'),
    h('h2', {}, 'Gamma server'),
    h('form', { class: 'card', onsubmit: (e) => {
      e.preventDefault();
      const v = url.value.trim().replace(/\/+$/, '');
      if (v && !/^https?:\/\//i.test(v)) { status.className = 'status bad'; status.textContent = 'The address must start with https://'; return; }
      if (v) store.set('gamma.backend', v); else store.del('gamma.backend');
      status.className = 'status good'; status.textContent = 'Saved. Reconnecting…';
      disconnectLive(); connectLive(); loadBoards().then(refreshView).catch((er) => { status.className = 'status bad'; status.textContent = er.message; });
    } },
      h('div', { class: 'field' }, h('label', { for: 'backend-url' }, 'Backend address'), url),
      h('p', { class: 'hint' }, 'Where your Gamma backend runs. The installed Android app can only talk to the address it was built with; to switch servers there, rebuild the app with the new address in config.json.'),
      h('div', { class: 'row' }, save, test), status),
    h('h2', {}, 'Connection'),
    h('div', { class: 'card' }, h('p', {}, 'Live updates: ', h('b', { id: 'live-state' }, app.live ? 'connected' : 'reconnecting…')),
      h('p', { class: 'hint mono' }, backendBase())),
    h('h2', {}, 'About'), h('div', { class: 'card' }, h('p', {}, 'Gamma app 0.2'), h('p', { class: 'hint' }, 'Your AI keys stay on the server. This app only holds your sign-in.')));
};

ROUTES.account = (root) => {
  const out = h('button', { class: 'btn btn-danger', type: 'button', onclick: async () => { await auth.signOut(); resetSession(); showAuth(); } }, 'Sign out');
  root.append(h('h1', {}, 'Account'), h('div', { class: 'card stack' },
    h('p', { class: 'muted' }, 'Signed in as'), h('p', { class: 'mono' }, auth.session?.user?.email ?? ''), out),
    h('p', { class: 'hint', style: 'margin-top:14px' }, 'Signing out does not unlink your boards. They stay linked to this account.'));
};

// ---------------------------------------------------------------- sign-in screen
let signUpMode = false;
function setMode(up) {
  signUpMode = up;
  $('tab-signin').setAttribute('aria-selected', String(!up));
  $('tab-signup').setAttribute('aria-selected', String(up));
  $('confirm-field').classList.toggle('hidden', !up); $('auth-confirm').value = '';
  $('auth-title').textContent = up ? 'Create your account' : 'Sign in';
  $('auth-submit').textContent = up ? 'Create account' : 'Sign in';
  $('auth-password').autocomplete = up ? 'new-password' : 'current-password';
  $('auth-status').textContent = ''; $('auth-status').className = 'status';
}
$('tab-signin').addEventListener('click', () => setMode(false));
$('tab-signup').addEventListener('click', () => setMode(true));
$('auth-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const email = $('auth-email').value.trim(), password = $('auth-password').value;
  const status = $('auth-status');
  if (!/^\S+@\S+\.\S+$/.test(email)) { status.className = 'status bad'; status.textContent = 'Enter a valid email address.'; return; }
  if (password.length < 8) { status.className = 'status bad'; status.textContent = 'Use a password with at least 8 characters.'; return; }
  if (signUpMode && password !== $('auth-confirm').value) { status.className = 'status bad'; status.textContent = 'Your passwords must match.'; return; }
  await run($('auth-submit'), status, async () => {
    if (signUpMode) {
      const r = await auth.signUp(email, password);
      if (r === 'confirm-email') { setMode(false); $('auth-password').value = ''; status.className = 'status good'; status.textContent = 'Check your email to confirm your account, then sign in here. If you already had an account, just sign in.'; return; }
    } else await auth.signIn(email, password);
    $('auth-password').value = ''; $('auth-confirm').value = '';
    await enterApp();
  });
});

function showAuth() {
  disconnectLive();
  $('shell').classList.add('hidden'); $('auth-screen').classList.remove('hidden');
}
function resetSession() { app.boards = []; app.state = null; app.messages = []; app.loadedBoards = false; app.boardId = null; store.del('gamma.board'); }

async function enterApp() {
  $('auth-screen').classList.add('hidden'); $('shell').classList.remove('hidden');
  if (!location.hash) location.hash = 'home';
  render();
  connectLive();
  try { await loadBoards(); } catch (e) { if (e.status !== 401) toast(e.message); }
  render();
}

// ---------------------------------------------------------------- start
(async function start() {
  // Email confirmation links come back with tokens in the address. Drop them: sign-in stays manual.
  if (/access_token|error_description/.test(location.hash) || /[?&]code=/.test(location.search)) history.replaceState(null, '', location.pathname);
  try {
    const res = await fetch('config.json', { cache: 'no-store' });
    cfg = { ...cfg, ...(await res.json()) };
  } catch { /* fall through to the message below */ }
  auth.load();
  if (!cfg.publishableKey || !cfg.publishableKey.startsWith('sb_publishable_')) {
    $('auth-screen').classList.remove('hidden');
    $('auth-status').className = 'status bad';
    $('auth-status').textContent = 'Paste your Supabase publishable key into app/config.json, then reload.';
    $('auth-submit').disabled = true;
    return;
  }
  if (window.GammaBoard && !cfg.backendUrl) {      // installed Android app built without a server address
    $('auth-screen').classList.remove('hidden');
    $('auth-status').className = 'status bad';
    $('auth-status').textContent = 'This app was built without a server address. Put your https backend address in app/config.json as backendUrl, then rebuild the app.';
    $('auth-submit').disabled = true;
    return;
  }
  if (auth.session) await enterApp(); else showAuth();
})();
