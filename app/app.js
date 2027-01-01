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
// The website talks to the server it came from; the installed app to the one it was built for.
const backendBase = () => ((window.GammaBoard && cfg.backendUrl) || location.origin).replace(/\/+$/, '');

// ---------------------------------------------------------------- sign-in (Supabase Auth REST)
const SESSION_KEY = 'gamma.session';
const auth = {
  session: null,
  load() { try { this.session = JSON.parse(store.get(SESSION_KEY) || 'null'); } catch { this.session = null; } },
  save(s) { this.session = s; if (s) store.set(SESSION_KEY, JSON.stringify(s)); else store.del(SESSION_KEY); },
  async request(path, body, token, method = 'POST') {
    let res;
    try {
      res = await fetch(cfg.projectUrl + '/auth/v1/' + path, {
        method,
        headers: { 'Content-Type': 'application/json', apikey: cfg.publishableKey, ...(token ? { Authorization: 'Bearer ' + token } : {}) },
        body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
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
    const d = await this.request('signup?redirect_to=' + encodeURIComponent(backendBase() + '/'), { email, password });
    if (d.access_token) { this.save(this.toSession(d)); return 'signed-in'; }
    return 'confirm-email';
  },
  // Emails a link to the website. The answer is the same whether or not the address has an account.
  forgot(email) { return this.request('recover?redirect_to=' + encodeURIComponent(backendBase() + '/'), { email }); },
  whose(token) { return this.request('user', null, token, 'GET'); },
  // token: from the emailed link. It is used here only: Gamma itself accepts nothing but a sign-in with a password.
  async setPassword(token, password) {
    await this.request('user', { password }, token, 'PUT');
    try { await this.request('logout?scope=global', {}, token); } catch { /* the new password counts anyway */ }     // sign out everywhere else
    this.save(null);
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
  if (/sending .*email|not authorized/i.test(m)) return 'Gamma could not send an email to this address. Please try again later.';
  if (/jwt|session.*(missing|not found)|token.*expired/i.test(m)) return 'This link has expired. Ask for a new one.';
  if (/rate limit|too many/i.test(m)) return 'Too many attempts. Wait a few minutes and try again.';
  if (/invalid.*api.*key|apikey/i.test(m)) return 'Sign-in is not set up correctly on this server.';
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
      headers: { Authorization: 'Bearer ' + token, ...(body ? { 'Content-Type': body instanceof Blob ? body.type : 'application/json' } : {}) },
      body: body instanceof Blob ? body : body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30000),
    });
  } catch { throw new ApiError('Could not reach the Gamma server. Check your internet connection.', 0); }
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
  messages: [],                   // of the open chat
  chatId: null,                   // null: a new chat, saved with its first message
  live: false,          // websocket connected
  loadedBoards: false,
};
const selected = () => app.boards.find((b) => b.id === app.boardId) || null;
const boardPath = (suffix = '') => `/v1/boards/${app.boardId}${suffix}`;

function selectBoard(id) {
  if (app.boardId === id) return;
  app.boardId = id; app.state = null; app.messages = []; app.chatId = null;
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

// The battery of the selected board: a percentage only when the board could really measure one.
const batteryLevel = () => (app.state?.battery?.status === 'ok' ? app.state.battery.percent : null);
const batteryMark = (p) => [h('i', { class: 'cell', style: `--fill-n:${p / 100}`, 'aria-hidden': 'true' }), h('span', { 'aria-label': `Battery ${p} percent` }, `${p}%`)];
const batteryTag = (p) => h('span', { class: 'battery' + (p <= 15 ? ' low' : '') }, ...batteryMark(p));
const BATTERY_WHY = { floating: 'Nothing seems to be connected to the battery pin.', unstable: 'The reading jumps around. Check for a loose wire.', no_battery: 'The pin reads 0 V. Is the battery connected, and the divider wired to the pin and GND?',
  too_low: 'The voltage is too low for a lithium cell. Check the divider ratio and wiring.', too_high: 'The voltage is too high for one lithium cell. Check the divider ratio.' };
function batteryText() {
  const b = app.state?.battery, volts = b?.volts === undefined ? '' : `${b.volts.toFixed(2)} V`;
  if (!b) return app.state?.hw?.batteryFitted === false ? 'Battery measuring is switched off.' : 'No reading yet. It needs firmware 1.5 or newer.';
  return b.status === 'ok' ? `Now: ${b.percent}%, ${volts}` : `${BATTERY_WHY[b.status]} (${volts})`;
}

function paintBoardChip() {
  const b = selected();
  $('update-new').classList.toggle('hidden', !updateWaiting());
  $('board-name').textContent = b ? b.name : 'No board';
  $('board-dot').classList.toggle('live', Boolean(b && b.online));
  const level = b?.online ? batteryLevel() : null, chip = $('board-battery');
  chip.classList.toggle('hidden', level === null);
  chip.replaceChildren(...(level === null ? [] : batteryMark(level)));
  chip.className = chip.className.replace(/ low/, '') + (level !== null && level <= 15 ? ' low' : '');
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
  const beat = setInterval(() => { if (mine.readyState === 1) mine.send('ping'); else if (mine.readyState > 1) clearInterval(beat); }, 30000);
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
    view.onMessage?.(m.message);
  } else if (m.t === 'chat_deleted' && m.id === app.boardId) {
    view.onChatDeleted?.(m.chat);
  } else if (m.t === 'event' && m.id === app.boardId) {
    toast(m.text || m.name);
  } else if (m.t === 'update' && m.id === app.boardId) {
    updateNews(m);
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
  view.leave?.();
  view = {};
  const root = h('div', { class: 'page' });
  root.append = (...kids) => Element.prototype.append.apply(root, kids.filter((k) => k != null && k !== false));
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
      paintBoardChip();
      toast(`${b.name} linked`);
      onLinked?.(b);
    });
  } },
    h('div', { class: 'field' }, h('label', { for: 'pair-code' }, 'Pairing code from the board screen'), code),
    h('p', { class: 'hint' }, 'The board shows this code when it is online. A code works once, for 10 minutes. New board? Start on the ', h('a', { href: '#firmware' }, 'Firmware'), ' page.'),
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
    b ? h('p', { class: 'row' }, h('span', { class: 'dot' + (b.online ? ' live' : '') }), h('b', {}, b.name), h('span', { class: 'muted' }, b.online ? 'online' : 'offline'), batteryLevel() === null ? null : batteryTag(batteryLevel()), batteryLevel() === null || b.online ? null : h('span', { class: 'muted' }, 'last known'))
      : h('p', { class: 'muted' }, 'No board linked yet.')));
  root.append(h('div', { class: 'actions' },
    h('a', { class: 'action' + (b ? '' : ' primary'), href: '#boards' }, h('b', {}, b ? 'My boards' : 'Link your device'), h('span', {}, b ? 'Switch or add a Gamma board' : 'Enter the code shown on the board screen')),
    h('a', { class: 'action' + (b ? ' primary' : ''), href: '#ask' }, h('b', {}, 'Ask Gamma'), h('span', {}, 'Chat or give commands, for example “turn on my lights”')),
    h('a', { class: 'action', href: '#configure' }, h('b', {}, 'Configure device'), h('span', {}, 'Add LEDs, relays, servos, buttons and set hardware pins'))));
  if (!b) { root.append(h('h2', {}, 'Link your device'), h('div', { class: 'card' }, pairForm(() => { location.hash = 'things'; }))); }
  else if (offlineBanner()) { root.append(h('div', { style: 'margin-top:16px' }, offlineBanner())); }
  view.update = () => { if (route === 'home') render(); };
};

// Record until the person stops or falls silent, and give back the words. Used by Ask Gamma and the Voice page.
// ui: { level(0-1), on(), working(), done() }. Returns { stop() } while recording; text goes to onText.
async function dictate(ui, onText, onProblem) {
  let session;
  try {
    session = await GammaRecorder.start({ onLevel: ui.level });
  } catch (e) { onProblem(e.message); ui.done(); return null; }
  ui.on();
  (async () => {
    try {
      const audio = await session.done; ui.working();
      if (session.dropped) return;                  // the person left the page
      const text = audio ? (await call('POST', boardPath('/transcribe'), audio)).text : '';
      if (text) onText(text); else onProblem('I did not catch that. Say it again.');
    } catch (e) { onProblem(e.message); } finally { ui.done(); }
  })();
  return { stop: () => session.stop(), drop: () => { session.dropped = true; session.stop(); } };
}

ROUTES.ask = (root) => {
  const b = selected();
  if (!b) return root.append(h('h1', {}, 'Ask Gamma'), noBoard('chat with Gamma'));
  root.classList.add('wide');
  const lastChat = `gamma.chat.${b.id}`;
  let chats = [], loading = 0;
  const thread = h('div', { class: 'thread', role: 'log', 'aria-live': 'polite', 'aria-label': 'Conversation' });
  const input = h('textarea', { id: 'ask-input', rows: '1', placeholder: 'Ask Gamma anything…', maxlength: '1000', autocomplete: 'off', enterkeyhint: 'send', 'aria-label': 'Message' });
  const mic = h('button', { class: 'mic-btn', type: 'button', id: 'ask-mic', 'aria-label': 'Speak your message', title: 'Speak your message' });
  const send = h('button', { class: 'btn btn-accent', type: 'submit' }, 'Send');
  const status = h('p', { class: 'status hidden', role: 'status' });
  const say = (t, cls = '') => { status.className = 'status ' + cls + (t ? '' : ' hidden'); status.textContent = t; };
  const grow = () => { input.style.height = 'auto'; input.style.height = Math.min(140, input.scrollHeight + 2) + 'px'; };
  const sources = { app: 'You · app', board: 'You · Gamma board' };

  // ---- the conversation
  const bubble = (m) => h('div', { class: 'msg ' + m.role, 'data-id': m.id },
    m.role === 'user' ? h('small', {}, `${sources[m.source] ?? 'You'} · ${new Date(m.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`) : null,
    m.content);
  const scroll = () => { thread.scrollTop = thread.scrollHeight; };
  const paint = () => {
    thread.replaceChildren(...app.messages.map(bubble));
    if (!app.messages.length) thread.append(h('div', { class: 'empty' }, h('p', {}, 'Say hello, or try one of these:'),
      h('div', { class: 'suggest' }, ...['List my devices', 'Turn on my lights', 'What is the temperature in here?', 'What is the battery level?', 'What is the weather in Washington DC?']
        .map((t) => h('button', { type: 'button', onclick: () => { input.value = t; form.requestSubmit(); } }, t)))));
    title.textContent = chats.find((c) => c.id === app.chatId)?.title ?? 'New chat';
    scroll();
  };
  const open = async (id, refresh = false) => {        // refresh: the chat is on screen already, do not blank it
    const turn = ++loading;
    app.chatId = id; closeList(); say(''); paintList();
    if (!refresh) { app.messages = []; paint(); if (id) thread.replaceChildren(h('p', { class: 'hint' }, 'Loading…')); }
    if (id) store.set(lastChat, String(id)); else store.del(lastChat);
    if (!id) return;
    try {
      const list = await call('GET', boardPath(`/messages?chat=${id}&limit=100`));
      if (turn === loading) { app.messages = list; paint(); }
    } catch (e) { if (turn === loading) say(e.message, 'bad'); }
  };

  const form = h('form', { class: 'composer', onsubmit: async (e) => {
    e.preventDefault();
    const text = input.value.trim();
    if (!text || send.disabled) return;
    if (recording) return recording.stop();        // first let the spoken words arrive
    input.value = ''; grow(); send.disabled = true; say('');
    thread.querySelector('.empty')?.remove();
    const turn = loading, chat = app.chatId;
    const mine = h('div', { class: 'msg user' }, h('small', {}, 'You · app'), text);
    const wait = h('div', { class: 'msg assistant pending' }, 'Thinking…');
    thread.append(mine, wait); scroll();
    try {
      const out = await call('POST', boardPath('/chat'), { message: text, chat: chat ?? 'new' });
      if (out.state) app.state = out.state;
      await loadChats();
      if (turn === loading) await open(out.chat, true);     // unless another chat was opened meanwhile
    } catch (err) {
      wait.className = 'msg assistant error'; wait.textContent = err.message;
      if (turn === loading && !input.value) { input.value = text; grow(); }
    } finally { send.disabled = false; if (route === 'ask' && !matchMedia('(pointer: coarse)').matches) input.focus(); }
  } }, input, mic, send);
  input.addEventListener('input', grow);
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); form.requestSubmit(); } });

  // ---- voice typing: the words land in the message box, to check and send
  let recording = null, starting = false;
  mic.addEventListener('click', async () => {
    if (recording) return recording.stop();
    if (starting) return;
    starting = true; say('');
    recording = await dictate({
      level: (v) => mic.style.setProperty('--level', v.toFixed(2)),
      on: () => { mic.classList.add('on'); mic.setAttribute('aria-label', 'Stop'); say('Listening… tap the microphone to stop.'); },
      working: () => { mic.classList.remove('on'); mic.disabled = true; say('Writing what you said…'); },
      done: () => { recording = null; mic.classList.remove('on'); mic.disabled = false; mic.style.setProperty('--level', 0); mic.setAttribute('aria-label', 'Speak your message'); },
    }, (text) => { input.value = `${input.value.trim()} ${text}`.trim().slice(0, 1000); grow(); say(''); input.focus(); }, (t) => say(t, 'bad'));
    starting = false;
    if (recording && !root.isConnected) recording.drop();
  });
  view.leave = () => recording?.drop();

  // ---- the list of chats: a column on a computer, a panel on a phone
  const items = h('div', { class: 'chat-items' });
  const list = h('aside', { class: 'chat-list', id: 'chat-list', 'aria-label': 'Your chats' },
    h('div', { class: 'row' }, h('h2', { class: 'grow' }, 'Your chats'), h('button', { class: 'btn btn-sm chat-close', type: 'button', onclick: () => closeList() }, 'Close')), items);
  const historyBtn = h('button', { class: 'btn btn-sm chat-history', type: 'button', 'aria-controls': 'chat-list', 'aria-expanded': 'false', onclick: () => { const shown = list.classList.toggle('open'); historyBtn.setAttribute('aria-expanded', String(shown)); } }, 'History');
  function closeList() { list.classList.remove('open'); historyBtn.setAttribute('aria-expanded', 'false'); }
  const when = (ts) => { const d = new Date(ts); return d.toDateString() === new Date().toDateString() ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : d.toLocaleDateString([], { day: 'numeric', month: 'short' }); };
  function paintList() {
    items.replaceChildren(...chats.map((c) => {
      const del = h('button', { class: 'chat-del', type: 'button', 'aria-label': `Delete ${c.title}`, title: 'Delete' }, '×');
      let armed = false;
      del.addEventListener('click', async () => {
        if (!armed) { armed = true; del.textContent = 'Delete?'; setTimeout(() => { armed = false; del.textContent = '×'; }, 4000); return; }
        del.disabled = true;
        try { await call('POST', boardPath('/chats/delete'), { chat: c.id }); forget(c.id); } catch (e) { del.disabled = false; toast(e.message); }
      });
      return h('div', { class: 'chat-item' + (c.id === app.chatId ? ' current' : '') },
        h('button', { class: 'chat-open', type: 'button', 'aria-current': c.id === app.chatId ? 'true' : null, onclick: () => open(c.id) }, h('span', {}, c.title), h('small', {}, when(c.updatedAt))), del);
    }));
    if (!chats.length) items.append(h('p', { class: 'hint' }, 'Your chats will appear here.'));
  }
  const forget = (id) => { chats = chats.filter((c) => c.id !== id); if (app.chatId === id) open(null); else paintList(); };
  async function loadChats() { chats = await call('GET', boardPath('/chats')); paintList(); }

  const title = h('h1', { class: 'grow chat-title' }, 'New chat');
  root.append(h('div', { class: 'ask' }, list, h('div', { class: 'chat' },
    h('div', { class: 'row' }, title, historyBtn, h('button', { class: 'btn btn-sm', type: 'button', id: 'new-chat', onclick: () => { open(null); input.focus(); } }, '+ New chat')), offlineBanner(), thread, status, form)));

  view.onMessage = (m) => {
    if (m.role === 'assistant') loadChats().then(() => { title.textContent = chats.find((c) => c.id === app.chatId)?.title ?? 'New chat'; }, () => {});
    if (m.chat !== app.chatId || app.messages.some((x) => x.id === m.id)) return;
    app.messages.push(m);
    if (!send.disabled) paint();
  };
  view.onChatDeleted = forget;
  view.refresh = async () => { if (send.disabled || recording) return; await loadChats(); if (app.chatId) await open(app.chatId, true); };
  app.messages = []; app.chatId = null; paint();
  // Open the chat that was open last time, or the newest one.
  const turn = loading;
  loadChats().then(() => { if (turn === loading && !send.disabled && !input.value) open((chats.find((c) => String(c.id) === store.get(lastChat)) ?? chats[0])?.id ?? null); }).catch((e) => say(e.message, 'bad'));
};

// Press, talk, check the words, send. Nothing is sent to the AI before you tap Send.
ROUTES.voice = (root) => {
  const b = selected();
  if (!b) return root.append(h('h1', {}, 'Voice'), noBoard('talk to Gamma'));
  let session = null, busy = false;
  const talk = h('button', { class: 'talk', type: 'button', 'aria-label': 'Start talking' }, h('span', { class: 'talk-ico', 'aria-hidden': 'true' }), h('span', { class: 'talk-label' }, 'Tap to talk'));
  const label = talk.querySelector('.talk-label');
  const status = h('p', { class: 'status', role: 'status' });
  const words = h('textarea', { id: 'voice-text', rows: '3', maxlength: '1000', placeholder: 'What you say appears here. You can correct it before sending.', 'aria-label': 'What you said' });
  const send = h('button', { class: 'btn btn-accent grow', type: 'button', disabled: true }, 'Send to Gamma');
  const clear = h('button', { class: 'btn', type: 'button' }, 'Clear');
  const answer = h('div', { class: 'msg assistant hidden', id: 'voice-answer', role: 'log', 'aria-live': 'polite' });
  const say = (t, cls = '') => { status.className = 'status ' + cls; status.textContent = t; };
  const paint = () => { send.disabled = busy || Boolean(session) || !words.value.trim(); };
  words.addEventListener('input', paint);
  clear.addEventListener('click', () => { words.value = ''; answer.classList.add('hidden'); say(''); paint(); });

  talk.addEventListener('click', async () => {
    if (session) return session.stop();
    if (busy) return;
    busy = true; paint(); say('');
    session = await dictate({
      level: (v) => talk.style.setProperty('--level', v.toFixed(2)),
      on: () => { talk.classList.add('on'); label.textContent = 'Listening… tap to stop'; talk.setAttribute('aria-label', 'Stop'); },
      working: () => { talk.classList.remove('on'); label.textContent = 'One moment…'; },
      done: () => { session = null; busy = false; talk.classList.remove('on'); talk.style.setProperty('--level', 0); label.textContent = 'Tap to talk'; talk.setAttribute('aria-label', 'Start talking'); paint(); },
    }, (text) => { words.value = (words.value.trim() ? words.value.trim() + ' ' : '') + text; say('Check the words, then send.', 'good'); }, (t) => say(t, 'bad'));
    if (session && !root.isConnected) session.drop();
  });
  view.leave = () => session?.drop();

  send.addEventListener('click', async () => {
    const text = words.value.trim(); if (!text || busy) return;
    busy = true; paint(); say('Gamma is working on it…');
    try {
      const out = await call('POST', boardPath('/chat'), { message: text });
      if (out.state) app.state = out.state;
      answer.textContent = out.reply; answer.classList.remove('hidden'); words.value = ''; say('');
    } catch (e) { say(e.message, 'bad'); }
    finally { busy = false; paint(); }
  });

  const card = h('div', {});
  let shown = '';
  const paintCard = () => {
    const v = app.state?.voice, key = JSON.stringify([v?.on, v?.word, v?.sensitivity, v?.volume, selected()?.online]);
    if (key !== shown) { shown = key; card.replaceChildren(...boardVoice(v)); }
    const s = $('board-hears'); if (s && v) { s.textContent = !selected()?.online ? 'Board offline' : v.on ? `${v.status}${v.wakes ? ` · heard "${v.word}" ${v.wakes} time${v.wakes === 1 ? '' : 's'}` : ''}` : 'Off'; }
  };
  root.append(h('h1', {}, 'Voice'), h('p', { class: 'muted' }, 'Tell Gamma what to do. Your recording is turned into text and not kept.'), offlineBanner(),
    h('div', { class: 'card voice-card' }, talk, status, words, h('div', { class: 'row' }, send, clear), answer), h('h2', {}, 'The board\'s own ears'), card);
  view.update = paintCard; paintCard();
};

const WAKE_WORDS = ['Gamma', 'Computer', 'Jarvis', 'Atlas', 'Zara', 'Friday', 'Titan'];
function boardVoice(v) {
  if (!v) return [h('div', { class: 'card' }, h('p', {}, 'This board has older firmware without a wake word. '), h('p', {}, h('a', { class: 'btn', href: '#firmware' }, 'Update it over USB')))];
  const online = Boolean(selected()?.online), st = h('p', { class: 'status', role: 'status' });
  const on = h('input', { type: 'checkbox', id: 'bv-on', checked: v.on, disabled: !online });
  const sens = h('select', { id: 'bv-sens', disabled: !online }, ...[['1', 'Low: fewer false alarms'], ['2', 'Normal'], ['3', 'High: hears you more easily']].map(([k, t]) => h('option', { value: k, selected: Number(k) === v.sensitivity }, t)));
  const vol = h('input', { type: 'range', id: 'bv-vol', min: '0', max: '100', step: '5', value: String(v.volume), disabled: !online });
  const save = async (body) => { st.className = 'status'; st.textContent = ''; try { app.state = await call('POST', boardPath('/voice'), body); toast('Saved on the board.'); view.update?.(); } catch (e) { st.className = 'status bad'; st.textContent = e.message; } };
  // wake word: a suggestion or any word of your own
  const known = WAKE_WORDS.find((w) => w.toLowerCase() === v.word.toLowerCase());
  const pick = h('select', { id: 'bv-word', disabled: !online }, ...WAKE_WORDS.map((w) => h('option', { value: w, selected: w === known }, w)), h('option', { value: '', selected: !known }, 'Another word…'));
  const own = h('input', { id: 'bv-own', maxlength: '20', placeholder: 'Type a word or name', autocomplete: 'off', value: known ? '' : v.word, class: known ? 'hidden' : '', 'aria-label': 'Your wake word', disabled: !online });
  const set = h('button', { class: 'btn btn-accent btn-sm', type: 'submit', disabled: !online }, 'Save wake word');
  pick.addEventListener('change', () => { own.classList.toggle('hidden', pick.value !== ''); if (!pick.value) own.focus(); });
  const wordForm = h('form', { class: 'field', onsubmit: async (e) => {
    e.preventDefault(); const word = (pick.value || own.value).trim(); if (!word) return own.focus();
    set.disabled = true; st.className = 'status'; st.textContent = 'Teaching the board…';
    try { app.state = await call('POST', boardPath('/voice'), { word }); st.textContent = ''; toast(`Saved. Now say "${word}".`); view.update?.(); }
    catch (err) { st.className = 'status bad'; st.textContent = err.message; } finally { set.disabled = false; }
  } }, h('label', { for: 'bv-word' }, 'Wake word'), h('div', { class: 'row' }, h('div', { class: 'grow' }, pick), set), own, h('p', { class: 'hint' }, 'Gamma, Computer and Jarvis are the most reliable. For your own word, use two or more syllables and adjust the sensitivity. "Hey" in front works too.'));
  on.addEventListener('change', () => save({ on: on.checked })); sens.addEventListener('change', () => save({ sensitivity: Number(sens.value) })); vol.addEventListener('change', () => save({ volume: Number(vol.value) }));
  return [h('div', { class: 'card' }, h('div', { class: 'row' }, on, h('label', { for: 'bv-on', class: 'grow' }, `Listen for "${v.word}"`)),
    h('p', { class: 'hint', id: 'board-hears' }), wordForm, h('div', { class: 'field' }, h('label', { for: 'bv-sens' }, 'Sensitivity'), sens),
    h('div', { class: 'field' }, h('label', { for: 'bv-vol' }, 'Speaker volume'), vol), st,
    h('p', { class: 'hint' }, 'The board waits for the word on its own chip. After you say it, what you say is sent to the AI until the conversation ends, and only the words are kept, in Ask Gamma.'))];
}

const GPIO_LABEL = { mic_sck: 'Mic clock (SCK)', mic_ws: 'Mic word select (WS)', mic_sd: 'Mic data (SD)',
  amp_bclk: 'Speaker clock (BCLK)', amp_lrc: 'Speaker word select (LRC)', amp_din: 'Speaker data (DIN)',
  oled_sda: 'Screen SDA', oled_scl: 'Screen SCL', batt_adc: 'Battery sense (ADC)' };

function deviceCard(d, online) {
  const status = h('span', { class: 'meta' }, d.type === 'servo' ? `${d.angle}°` : d.on ? 'ON' : 'OFF');
  const err = h('p', { class: 'status bad', role: 'status' });
  let control;
  if (d.type === 'button' || d.type === 'switch') {
    const t = (app.state?.devices ?? []).find((x) => x.gpio === d.target);
    const does = { toggle: 'toggles', on: 'turns on', off: 'turns off', follow: 'controls' }[d.action];
    status.textContent = `${d.on ? (d.type === 'button' ? 'PRESSED' : 'ON') : (d.type === 'button' ? 'RELEASED' : 'OFF')} · ${does && t ? `${does} ${t.name}` : 'message only'}`;
    control = h('span', { class: 'dot' + (d.on ? ' live' : '') });
  } else if (d.type === 'servo') {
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

function climateCard(c, online) {
  const live = online && c.ok;
  return h('div', { class: 'card thing' },
    h('div', { class: 'row' }, h('div', { class: 'grow' }, h('div', { class: 'name' }, c.name), h('div', { class: 'meta' }, `TEMPERATURE${c.chip ? ` · ${c.chip}` : ''}`)),
      h('span', { class: 'reading' }, c.ok ? `${c.tempC.toFixed(1)} °C` : '--')),
    h('span', { class: 'meta' }, !c.ok ? 'Sensor not answering. Check its wiring.' : [c.humidity === undefined ? null : `Humidity ${Math.round(c.humidity)} %`, c.pressure ? `${Math.round(c.pressure)} hPa` : null, live ? null : 'last known'].filter(Boolean).join(' · ')));
}

ROUTES.things = (root) => {
  if (!selected()) return root.append(h('h1', {}, 'Things'), noBoard('see and control your devices'));
  const list = h('div', { class: 'grid' });
  const paint = () => {
    const ds = app.state?.devices ?? [];
    const c = app.state?.climate;
    const cards = [...(c ? [climateCard(c, selected()?.online)] : []), ...ds.map((d) => deviceCard(d, selected()?.online))];
    list.replaceChildren(...(cards.length ? cards : [h('div', { class: 'card empty', style: 'grid-column:1/-1' },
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
  const type = h('select', { id: 'dev-type' }, h('option', { value: 'led' }, 'LED'), h('option', { value: 'relay' }, 'Relay'), h('option', { value: 'servo' }, 'Servo'), h('option', { value: 'button' }, 'Push button'), h('option', { value: 'switch' }, 'Switch'));
  const action = h('select', { id: 'dev-action' });
  const target = h('select', { id: 'dev-target' });
  const targetField = h('div', { class: 'field' }, h('label', { for: 'dev-target' }, 'Device it controls'), target);
  const rule = h('div', { class: 'hidden' }, h('div', { class: 'field' }, h('label', { for: 'dev-action' }, 'When it changes'), action), targetField, h('p', { class: 'hint' }, 'Wire it between the pin and GND.'));
  const paintRule = () => {
    const input = type.value === 'button' || type.value === 'switch';
    rule.classList.toggle('hidden', !input);
    if (!input) return;
    const opts = type.value === 'button'
      ? [['none', 'Only show a message'], ['toggle', 'Toggle a device'], ['on', 'Turn a device on'], ['off', 'Turn a device off'], ['follow', 'On while pressed, otherwise off']]
      : [['none', 'Only show a message'], ['follow', 'Switch on: device on. Switch off: device off'], ['toggle', 'Toggle a device when switched on']];
    const keep = action.value;
    action.replaceChildren(...opts.map(([v, t]) => h('option', { value: v }, t)));
    if (opts.some(([v]) => v === keep)) action.value = keep;
    const outs = (app.state?.devices ?? []).filter((d) => d.type === 'led' || d.type === 'relay');
    target.replaceChildren(...outs.map((d) => h('option', { value: d.gpio }, d.name)));
    targetField.classList.toggle('hidden', action.value === 'none');
  };
  type.addEventListener('change', paintRule); action.addEventListener('change', paintRule);
  const addStatus = h('p', { class: 'status', role: 'status' });
  const addBtn = h('button', { class: 'btn btn-accent', type: 'submit' }, 'Add device');
  gpio.addEventListener('input', () => { const why = st.blocked?.[gpio.value]; addStatus.className = 'status' + (why ? ' bad' : ''); addStatus.textContent = why ? `GPIO ${gpio.value} ${why}.` : ''; });
  root.append(h('h2', {}, 'Add a device'), h('form', { class: 'card', onsubmit: async (e) => {
    e.preventDefault();
    await run(addBtn, addStatus, async () => {
      app.state = await call('POST', boardPath('/devices'), { gpio: Number(gpio.value), name: name.value.trim(), type: type.value,
        ...(rule.classList.contains('hidden') ? {} : { action: action.value, ...(action.value === 'none' ? {} : { target: Number(target.value) }) }) });
      name.value = ''; gpio.value = ''; paintDevices(); paintRule();
    }, 'Added. It now appears in Things.');
  } },
    h('div', { class: 'field' }, h('label', { for: 'dev-name' }, 'Name (the AI uses this name)'), name),
    h('div', { class: 'field' }, h('label', { for: 'dev-gpio' }, 'GPIO pin'), gpio),
    h('div', { class: 'field' }, h('label', { for: 'dev-type' }, 'Type'), type), rule,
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

  // temperature sensor
  const cName = h('input', { id: 'env-name', maxlength: '23', placeholder: 'Room', autocomplete: 'off', required: true });
  const cWires = h('select', { id: 'env-wires' }, h('option', { value: 'screen' }, 'Same two wires as the screen'), h('option', { value: 'own' }, 'Its own pins'));
  const cSda = h('input', { id: 'env-sda', type: 'number', min: '0', max: '48', inputmode: 'numeric' });
  const cScl = h('input', { id: 'env-scl', type: 'number', min: '0', max: '48', inputmode: 'numeric' });
  const cPins = h('div', { class: 'pins' }, h('div', { class: 'field' }, h('label', { for: 'env-sda' }, 'SDA pin'), cSda), h('div', { class: 'field' }, h('label', { for: 'env-scl' }, 'SCL pin'), cScl));
  const cStatus = h('p', { class: 'status', role: 'status' });
  const cSave = h('button', { class: 'btn btn-accent', type: 'submit' }, 'Save sensor');
  const cOff = h('button', { class: 'btn btn-danger', type: 'button' }, 'Remove');
  const paintClimate = () => {
    const c = app.state?.climate, p = app.state?.pins ?? {};
    cName.value = c?.name ?? '';
    cWires.value = p.sensor_sda == null ? 'screen' : 'own';
    cSda.value = p.sensor_sda ?? ''; cScl.value = p.sensor_scl ?? '';
    cPins.classList.toggle('hidden', cWires.value === 'screen'); cOff.classList.toggle('hidden', !c);
  };
  cWires.addEventListener('change', () => cPins.classList.toggle('hidden', cWires.value === 'screen'));
  cOff.addEventListener('click', () => run(cOff, cStatus, async () => { app.state = await call('POST', boardPath('/sensor/remove'), {}); paintClimate(); }, 'Removed.'));
  root.append(h('h2', {}, 'Temperature sensor'), h('form', { class: 'card', onsubmit: async (e) => {
    e.preventDefault();
    const own = cWires.value === 'own';
    if (own && (cSda.value === '' || cScl.value === '')) { cStatus.className = 'status bad'; cStatus.textContent = 'Enter both the SDA and SCL pins.'; return; }
    await run(cSave, cStatus, async () => {
      app.state = await call('POST', boardPath('/sensor'), { name: cName.value.trim(), ...(own ? { sda: Number(cSda.value), scl: Number(cScl.value) } : {}) });
      paintClimate();
      const c = app.state.climate;
      toast(`${c.chip} found: ${c.tempC.toFixed(1)} °C`);
    }, 'Saved. It now appears in Things.');
  } },
    h('p', { class: 'hint' }, 'One BMP280 or BME280 on I2C. Power it from 3.3 V. The board checks that the sensor answers before saving.'),
    h('div', { class: 'field' }, h('label', { for: 'env-name' }, 'Name (the AI uses this name)'), cName),
    h('div', { class: 'field' }, h('label', { for: 'env-wires' }, 'Connected to'), cWires), cPins,
    h('div', { class: 'row' }, cSave, cOff), cStatus));
  paintClimate();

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
  const batNow = h('p', { id: 'bat-now' }, batteryText());
  const pinStatus = h('p', { class: 'status', role: 'status' });
  const pinBtn = h('button', { class: 'btn btn-accent', type: 'submit' }, 'Save pins');
  root.append(h('h2', {}, 'Hardware pins'), h('form', { class: 'card', onsubmit: async (e) => {
    e.preventDefault();
    const pins = {};
    for (const [k, inp] of Object.entries(inputs)) pins[k] = inp.value.trim() === '' ? null : Number(inp.value);
    await run(pinBtn, pinStatus, async () => {
      app.state = await call('POST', boardPath('/pins'), { pins, hw: { batteryFitted: fitted.checked, batteryRatio: Number(ratio.value) || 2 } });
    }, 'Saved on the board.');
  } },
    h('p', { class: 'hint' }, 'Match these to how your PCB is wired. Leave a pin empty if it is not used. Pins on the flash, PSRAM, USB or serial console are refused.'),
    h('div', { class: 'pins' }, ...pinFields),
    h('div', { class: 'group-title' }, 'Battery'), batNow,
    h('p', { class: 'hint' }, 'One lithium cell (3.0 to 4.2 V): battery + to 100 kΩ, to the battery sense pin, to 100 kΩ, to GND. Never connect the battery straight to the pin.'),
    h('div', { class: 'row field' }, fitted, h('label', { for: 'bat-fitted', style: 'margin:0' }, 'A battery voltage divider is wired to the sense pin')),
    h('div', { class: 'field' }, h('label', { for: 'bat-ratio' }, 'Divider ratio (2 for two equal resistors)'), ratio),
    pinBtn, pinStatus));

  view.update = () => { batNow.textContent = batteryText(); };     // the rest stays: keep what you are typing
  view.refresh = render;                             // asked for by pulling down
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
        h('div', { class: 'row' }, h('span', { class: 'dot' + (b.online ? ' live' : '') }), h('b', { class: 'grow' }, b.name), isSel && b.online && batteryLevel() !== null ? batteryTag(batteryLevel()) : null, isSel ? h('span', { class: 'chip ok' }, 'selected') : null,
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

// Updates (Android app only). Screens arrive by themselves and start with the next launch; a new Android part needs a tap.
const updates = { apk: '', screens: '', note: '' };
function paintUpdateBar() {
  document.querySelector('.update-bar')?.remove();
  if (!updates.apk && !updates.screens) return;
  const later = h('button', { class: 'btn btn-sm', type: 'button', onclick: () => document.querySelector('.update-bar').remove() }, 'Later');
  const now = h('button', { class: 'btn btn-sm btn-accent', type: 'button', onclick: () => { if (updates.apk) window.GammaApp.install(); else window.GammaApp.restart(); } }, updates.apk ? 'Update' : 'Refresh');
  document.body.append(h('div', { class: 'update-bar', role: 'status' }, h('span', { class: 'grow' }, updates.apk ? `Gamma ${updates.apk} is available` : 'Gamma has new features'), later, now));
}
window.gammaUpdateEvent = (e) => {
  if (e.type === 'apk' || e.type === 'screens') { updates[e.type] = e.text; updates.note = ''; paintUpdateBar(); }
  else { updates.note = e.text; if (route !== 'settings') toast(e.text); }
  if (route === 'settings') view.update?.();
};
function updateCard() {
  const info = JSON.parse(window.GammaApp.info());
  const note = h('p', { class: 'status', role: 'status' });
  const paint = () => { note.textContent = updates.apk ? `Gamma ${updates.apk} is available.` : updates.screens ? 'New features are ready. Refresh to use them.' : updates.note; };
  paint();
  return { paint, card: h('div', { class: 'card' }, h('p', {}, `Gamma ${info.version}`, h('span', { class: 'hint mono' }, info.build ? `  build ${info.build}` : '')),
    h('p', { class: 'hint' }, 'New features arrive by themselves the next time you open the app.'),
    h('button', { class: 'btn', type: 'button', onclick: () => { updates.note = 'Checking…'; paint(); window.GammaApp.check(); } }, 'Check for updates'), note) };
}

const APK_URL = 'https://github.com/Izahben/Gamma-AIIOT-Board/releases/latest/download/Gamma.apk';

ROUTES.settings = (root) => {
  const live = h('b', {});
  const up = window.GammaApp ? updateCard() : null;
  const paint = () => { live.textContent = app.live ? 'connected' : 'reconnecting…'; up?.paint(); };
  paint();
  root.append(h('h1', {}, 'Settings'),
    h('h2', {}, 'Connection'), h('div', { class: 'card' }, h('p', {}, 'Live updates: ', live), h('p', { class: 'hint mono' }, backendBase().replace(/^https?:\/\//, ''))),
    up && h('h2', {}, 'App version'), up?.card,
    window.GammaBoard ? null : h('h2', {}, 'Android app'),
    window.GammaBoard ? null : h('div', { class: 'card' }, h('p', {}, 'Install Gamma on your phone. It can also flash a board over a USB cable.'), h('p', {}, h('a', { class: 'btn btn-accent', href: APK_URL, rel: 'noopener' }, 'Download the APK'))),
    h('h2', {}, 'About'), h('div', { class: 'card' }, h('p', { class: 'hint' }, 'What you type or say to Gamma is sent to an AI service to be answered. Recordings from the Voice page are turned into text and not kept. Chat history is kept with your board and deleted when you unlink it.')));
  view.update = paint;
};

// Plug in, flash, Wi-Fi, link. Kept outside the page so moving around the app does not lose the cable.
const cable = { port: null, con: null };
// ---------------------------------------------------------------- update without a cable
const shortVersion = (v) => (v ? String(v).replace(/^gamma-/, '') : 'unknown');
function newer(a, b) {
  const n = (v) => shortVersion(v).split('.').map((x) => Number(x) || 0), x = n(a), y = n(b);
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  return false;
}
const updateWaiting = () => Boolean(selected() && app.latest && app.state?.info?.fw && newer(app.latest.version, app.state.info.fw));
async function loadLatest() { try { app.latest = await call('GET', '/v1/firmware'); paintBoardChip(); } catch { /* shown on the page itself */ } }
function updateNews(m) {
  if (!app.state) return;
  app.state.update = m.done || m.error ? null : { version: m.version, percent: m.percent };
  app.updateResult = m.done ? { ok: true, text: `Done. This board now runs version ${shortVersion(m.version)}.` } : m.error ? { ok: false, text: m.error } : null;
  if (m.done) { app.state.info = { ...app.state.info, fw: m.version }; toast('Your board is up to date'); } else if (m.error) toast(m.error);
  paintBoardChip(); view.update?.();
}
ROUTES.update = (root) => {
  if (!selected()) return root.append(h('h1', {}, 'Update board'), noBoard('update it'));
  const now = h('dd'), next = h('dd'), notes = h('ul', { class: 'hint' }), say = h('p', { class: 'status', role: 'status' });
  const bar = h('progress', { max: '100', value: '0', 'aria-label': 'Update progress' }), btn = h('button', { class: 'btn btn-accent', type: 'button' }, 'Update now');
  let sending = false;
  const tell = (text, cls = '') => { say.className = 'status ' + cls; say.textContent = text; };
  const paint = () => {
    if (app.state?.update && app.state.info?.fw === app.state.update.version) updateNews({ version: app.state.info.fw, done: true });
    const s = app.state, u = s?.update, l = app.latest, fw = s?.info?.fw, online = Boolean(selected()?.online), r = app.updateResult;
    now.textContent = shortVersion(fw); next.textContent = l ? shortVersion(l.version) : '…';
    notes.replaceChildren(...(updateWaiting() ? l.notes : []).map((t) => h('li', {}, t)));
    bar.classList.toggle('hidden', !u); bar.value = u?.percent ?? 0;
    btn.classList.toggle('hidden', !updateWaiting() || Boolean(u)); btn.disabled = sending || !online || !s?.info?.ota;
    if (u) return tell(u.percent < 100 ? `Updating: ${u.percent}%. Keep the board switched on.` : 'Restarting with the new version. This takes up to a minute…');
    if (r) return tell(r.text, r.ok ? 'good' : 'bad');
    if (!l || !fw) return tell(l ? 'This board has not told its version yet. Switch it on.' : 'Looking for the newest version…');
    if (!updateWaiting()) return tell('This board is up to date.', 'good');
    if (!s.info.ota) return tell('This version cannot update itself yet. Flash it once more with the USB cable on the Firmware page. After that, updates work from here.');
    tell(online ? 'A new version is ready. Your devices may switch off for a few seconds when the board restarts.' : 'A new version is ready, but the board is offline. Switch it on first.');
  };
  btn.addEventListener('click', async () => {
    sending = true; app.updateResult = null; paint();
    try { const r = await call('POST', boardPath('/update'), {}); app.state.update ??= { version: r.version, percent: 0 }; }
    catch (e) { app.updateResult = { ok: false, text: e.message }; } finally { sending = false; paint(); }
  });
  app.updateResult = null;
  root.append(h('h1', {}, 'Update board'), h('p', { class: 'muted' }, `Send the newest Gamma software to ${selected().name} over the internet. No cable needed.`),
    h('div', { class: 'card', style: 'margin-top:14px' }, h('dl', { class: 'facts' }, h('dt', {}, 'On this board'), now, h('dt', {}, 'Newest version'), next), notes, h('div', { class: 'row' }, btn), bar, say));
  view.update = paint;
  view.refresh = async () => { await loadLatest(); paint(); };
  paint(); void loadLatest().then(() => { if (view.update === paint) { paint(); if (!app.latest) tell('Could not look for updates. Pull down to try again.', 'bad'); } });
};

ROUTES.firmware = (root) => {
  view.noPull = true;                                // never while a board is being written
  root.append(h('h1', {}, 'Firmware'), h('p', { class: 'muted' }, 'Install Gamma on a board with a USB cable, then link it to your account.'));
  if (!GammaUsbLink.supported()) {
    return root.append(h('div', { class: 'card', style: 'margin-top:14px' }, h('p', {}, 'This browser cannot use USB. Open Gamma in Chrome or Edge on a computer, or use the Android app with a USB OTG cable.'),
      h('p', {}, h('a', { class: 'btn btn-accent', href: APK_URL }, 'Get the Android app'))));
  }

  // 1. flash
  const status = h('p', { class: 'status', role: 'status' });
  const bar = h('progress', { max: '1', value: '0', class: 'hidden', 'aria-label': 'Flashing progress' });
  const erase = h('input', { id: 'fw-erase', type: 'checkbox' });
  const flashBtn = h('button', { class: 'btn btn-accent', type: 'button' }, 'Flash the board');
  const skipBtn = h('button', { class: 'btn', type: 'button' }, 'Already flashed: connect');
  const logBox = h('pre', { class: 'log' });
  const log = (t) => { logBox.textContent = (logBox.textContent + t + '\n').slice(-6000); };
  const setStatus = (t, cls = '') => { status.className = 'status ' + cls; status.textContent = t; };
  const busy = (on) => { flashBtn.disabled = skipBtn.disabled = on; };

  async function connect(doFlash) {
    busy(true); bar.classList.add('hidden'); setup.replaceChildren();
    try {
      if (cable.con) { await cable.con.close(); cable.con = null; }
      cable.port = await GammaUsbLink.choosePort();        // must be first: browsers only allow it right after a tap
      if (doFlash) {
        setStatus('Downloading the firmware…');
        const fw = await GammaUsbLink.loadFirmware([backendBase() + '/', './']);
        bar.value = 0; bar.classList.remove('hidden');
        await GammaUsbLink.flash(cable.port, fw, { erase: erase.checked, onStatus: setStatus, onProgress: (v) => { bar.value = v; }, onLog: log });
        setStatus('Flashed. Waiting for Gamma to start…');
      } else setStatus('Looking for Gamma on this board…');
      cable.con = await GammaUsbLink.openConsole(cable.port);
      setStatus(doFlash ? 'Gamma is installed and running.' : 'Connected.', 'good');
      if (route === 'firmware') paintSetup();
    } catch (e) {
      setStatus(doFlash || !/answer|come back/.test(e.message) ? e.message : 'Gamma did not answer. If this board has never been flashed, use “Flash the board”.', 'bad');
    } finally { busy(false); }
  }
  flashBtn.addEventListener('click', () => connect(true));
  skipBtn.addEventListener('click', () => connect(false));
  root.append(h('h2', {}, '1. Install'), h('div', { class: 'card' },
    h('p', {}, GammaUsbLink.native() ? 'Connect the board to this phone with a USB cable (use an OTG adapter if needed).' : 'Connect the board to this computer with a USB cable.'),
    h('div', { class: 'row field' }, erase, h('label', { for: 'fw-erase', style: 'margin:0' }, 'Erase everything first (saved Wi-Fi, devices and account link)')),
    h('div', { class: 'row' }, flashBtn, skipBtn), bar, status,
    h('details', {}, h('summary', { class: 'hint' }, 'Details'), logBox)));

  // 2. Wi-Fi, 3. link
  const setup = h('div', {});
  root.append(setup);
  let timer;
  async function paintSetup() {
    clearInterval(timer);
    const con = cable.con;
    const ssid = h('input', { id: 'wifi-ssid', maxlength: '32', required: true, autocomplete: 'off', list: 'wifi-list' });
    const nets = h('datalist', { id: 'wifi-list' });
    const pass = h('input', { id: 'wifi-pass', type: 'password', maxlength: '63', autocomplete: 'off' });
    const wst = h('p', { class: 'status', role: 'status' });
    const save = h('button', { class: 'btn btn-accent', type: 'submit' }, 'Connect the board');
    const scan = h('button', { class: 'btn', type: 'button' }, 'Search networks');
    scan.addEventListener('click', () => run(scan, wst, async () => {
      const { networks } = await con.ask('networks', {}, 15000);
      nets.replaceChildren(...networks.map((n) => h('option', { value: n.ssid })));
      if (networks[0] && !ssid.value) ssid.value = networks[0].ssid;
      wst.textContent = `${networks.length} found. Pick one in the name field.`;
    }));
    const codeBox = h('div', {});
    const linkStatus = h('p', { class: 'status', role: 'status' });
    const find = h('button', { class: 'btn btn-sm', type: 'button' }, 'Screen is blank? Find it');
    find.addEventListener('click', () => run(find, linkStatus, async () => {
      const r = await con.ask('findscreen', {}, 15000);
      if (!r.ok) throw new Error('No screen answered. Check its wiring; you can still link with the code shown here.');
      linkStatus.className = 'status good'; linkStatus.textContent = `Found the screen on SDA ${r.sda}, SCL ${r.scl} and saved it.`;
    }));
    const useCode = h('button', { class: 'btn btn-sm', type: 'button' }, 'Read the code over USB');
    setup.replaceChildren(
      h('h2', {}, '2. Wi-Fi'), h('form', { class: 'card', onsubmit: async (e) => {
        e.preventDefault();
        await run(save, wst, async () => {
          await con.ask('wifi', { ssid: ssid.value, pass: pass.value, host: new URL(backendBase()).hostname });
          pass.value = '';
        }, 'Saved on the board. Connecting…');
      } }, h('div', { class: 'field' }, h('label', { for: 'wifi-ssid' }, 'Network name (2.4 GHz)'), ssid, nets), h('div', { class: 'field' }, h('label', { for: 'wifi-pass' }, 'Password'), pass), h('div', { class: 'row' }, save, scan), wst),
      h('h2', {}, '3. Link to your account'), h('div', { class: 'card' }, codeBox, h('div', { class: 'row' }, find, useCode), linkStatus));

    let stage = '', latest = '';
    useCode.addEventListener('click', () => { const i = $('pair-code'); if (i && latest) i.value = latest; else { linkStatus.className = 'status bad'; linkStatus.textContent = 'The board has no code yet. It needs to be online first.'; } });
    const poll = async () => {
      if (route !== 'firmware' || cable.con !== con || !setup.isConnected) return clearInterval(timer);
      let i; try { i = await con.ask('info', {}, 2500); } catch { if (!con.alive) { clearInterval(timer); setStatus('The cable was unplugged. That is fine once the board is online.'); } return; }
      latest = i.code;
      if (!ssid.value && i.ssid && document.activeElement !== ssid) ssid.value = i.ssid;
      if (i.ssid && !save.disabled) { wst.className = 'status' + (i.online ? ' good' : ''); wst.textContent = i.online ? `Online through ${i.ssid}.` : i.why ? `On Wi-Fi, but the board cannot reach Gamma (try ${i.tries}). ${i.why}` : i.wifi ? 'On Wi-Fi. Reaching the Gamma server…' : `Joining ${i.ssid}… If this takes more than 30 seconds, check the password.`; }
      const next = i.paired ? 'paired' : i.code ? 'code' : 'wait';
      if (next !== stage) {
        stage = next;
        if (next === 'paired') codeBox.replaceChildren(h('p', {}, 'This board is linked. '), h('p', {}, h('a', { class: 'btn btn-accent', href: '#things' }, 'Open Things')));
        else if (next === 'code') codeBox.replaceChildren(pairForm(() => {}));
        else codeBox.replaceChildren(h('p', { class: 'muted' }, 'When the board is online, its screen shows a code to type here.'));
      }
    };
    await poll(); timer = setInterval(poll, 2000);
  }
  if (cable.con?.alive) { setStatus('Connected.', 'good'); paintSetup(); }
};

ROUTES.account = (root) => {
  const out = h('button', { class: 'btn btn-danger', type: 'button', onclick: async () => { await auth.signOut(); resetSession(); showAuth(); } }, 'Sign out');
  root.append(h('h1', {}, 'Account'), h('div', { class: 'card stack' },
    h('p', { class: 'muted' }, 'Signed in as'), h('p', { class: 'mono' }, auth.session?.user?.email ?? ''), out),
    h('p', { class: 'hint', style: 'margin-top:14px' }, 'Signing out does not unlink your boards. They stay linked to this account.'));
};

// ---------------------------------------------------------------- pull down to refresh (touch screens)
async function refreshNow() {
  if (!auth.session || !$('auth-screen').classList.contains('hidden')) return location.reload();
  const before = app.boardId, on = view;
  if (!app.live) { wsDelay = 1000; clearTimeout(wsTimer); connectLive(); }
  await loadBoards();
  if (view !== on) return;                            // another page was opened meanwhile
  if (app.boardId !== before) render(); else if (view.refresh) await view.refresh(); else view.update?.();
}
(function pullToRefresh() {
  const ring = $('pull'), FULL = 76; let from = null, pulled = 0, spinning = false;
  const place = (y, seen) => { ring.style.transform = `translateY(${y - 50}px)`; ring.style.opacity = seen; };
  const hide = () => { ring.className = 'pull'; ring.style.transform = ring.style.opacity = ''; pulled = 0; };
  const scrolled = (el) => { for (; el && el !== document.documentElement; el = el.parentElement) if (el.scrollTop > 0) return true; return window.scrollY > 0; };
  document.addEventListener('touchstart', (e) => {
    const t = e.touches[0];
    from = spinning || e.touches.length !== 1 || view.noPull || mode === 'reset' || $('sidebar').classList.contains('open')
      || e.target.closest?.('input[type=range],textarea,.log') || scrolled(e.target) ? null : { x: t.clientX, y: t.clientY, sure: false };
  }, { passive: true });
  document.addEventListener('touchmove', (e) => {
    if (!from) return;
    const dx = e.touches[0].clientX - from.x, dy = e.touches[0].clientY - from.y;
    if (!from.sure) {
      if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
      if (e.touches.length !== 1 || dy <= Math.abs(dx)) { from = null; return; }        // scrolling or swiping, not pulling
      from.sure = true;
    }
    if (e.cancelable) e.preventDefault();
    pulled = Math.min(120, Math.max(0, dy) * 0.55);
    const part = Math.min(1, pulled / FULL);
    ring.className = 'pull drag' + (part === 1 ? ' ready' : ''); ring.style.setProperty('--turn', part.toFixed(2)); place(pulled, part);
  }, { passive: false });
  const drop = async (e) => {
    const go = from?.sure && pulled >= FULL && e.type === 'touchend'; from = null;
    if (spinning) return;
    if (!go) return hide();
    spinning = true; ring.className = 'pull spin'; place(FULL, 1);
    try { await Promise.all([refreshNow(), new Promise((r) => setTimeout(r, 600))]); } catch (err) { if (err.status !== 401) toast(err.message); } finally { spinning = false; hide(); }
  };
  document.addEventListener('touchend', drop); document.addEventListener('touchcancel', drop);
})();

// ---------------------------------------------------------------- sign-in screen
const MODES = {
  signin: { title: 'Sign in', button: 'Sign in' },
  signup: { title: 'Create your account', button: 'Sign up' },
  forgot: { title: 'Forgot your password?', button: 'Send reset link', note: 'Enter the email of your account. We will send you a link to choose a new password.' },
  reset: { title: 'Choose a new password', button: 'Save new password' },
};
let mode = 'signin', recovery = null;       // recovery: { token, email } from a reset link, kept in memory only
function authSay(text, cls = '') { $('auth-status').className = 'status ' + cls; $('auth-status').textContent = text; }
function setMode(m) {
  mode = m;
  const show = (id, on) => $(id).classList.toggle('hidden', !on), tabs = m === 'signin' || m === 'signup', twice = m === 'signup' || m === 'reset';
  $('tab-signin').setAttribute('aria-selected', String(m === 'signin'));
  $('tab-signup').setAttribute('aria-selected', String(m === 'signup'));
  show('auth-tabs', tabs); show('email-field', m !== 'reset'); show('password-field', m !== 'forgot'); show('confirm-field', twice); show('forgot-link', m === 'signin');
  $('auth-title').textContent = MODES[m].title; $('auth-submit').textContent = MODES[m].button;
  const note = m === 'reset' && recovery ? `For ${recovery.email}` : MODES[m].note ?? '';
  $('auth-note').textContent = note; show('auth-note', note);
  $('switch-link').textContent = m === 'signin' ? 'New to Gamma? Sign up' : m === 'signup' ? 'Have an account? Sign in' : 'Back to sign in';
  $('auth-password-label').textContent = m === 'reset' ? 'New password' : 'Password';
  $('auth-password').autocomplete = twice ? 'new-password' : 'current-password';
  $('auth-password').value = ''; $('auth-confirm').value = '';
  authSay('');
}
$('tab-signin').addEventListener('click', () => setMode('signin'));
$('tab-signup').addEventListener('click', () => setMode('signup'));
$('forgot-link').addEventListener('click', () => { setMode('forgot'); $('auth-email').focus(); });
$('switch-link').addEventListener('click', () => {
  const leaving = mode; recovery = null; setMode(mode === 'signin' ? 'signup' : 'signin');
  if (leaving === 'reset' && auth.session) enterApp();          // was signed in before opening the link
});
$('auth-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const email = $('auth-email').value.trim(), password = $('auth-password').value;
  if (mode !== 'reset' && !/^\S+@\S+\.\S+$/.test(email)) return authSay('Enter a valid email address.', 'bad');
  if (mode !== 'forgot' && password.length < 8) return authSay('Use a password with at least 8 characters.', 'bad');
  if ((mode === 'signup' || mode === 'reset') && password !== $('auth-confirm').value) return authSay('Your passwords must match.', 'bad');
  await run($('auth-submit'), $('auth-status'), async () => {
    if (mode === 'forgot') {
      await auth.forgot(email);
      return authSay(`If ${email} has an account, a reset link is on its way. Check your spam folder too. Open the link, choose a new password, then sign in here.`, 'good');
    }
    if (mode === 'reset') {
      const who = recovery.email;
      await auth.setPassword(recovery.token, password); recovery = null; resetSession();
      try { await auth.signIn(who, password); } catch { setMode('signin'); $('auth-email').value = who; return authSay('Your password was changed. Sign in with the new one.', 'good'); }
      toast('Your password was changed.');
    } else if (mode === 'signup') {
      if (await auth.signUp(email, password) === 'confirm-email') { setMode('signin'); return authSay('Check your email to confirm your account, then sign in here. If you already had an account, just sign in.', 'good'); }
    } else await auth.signIn(email, password);
    setMode('signin');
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
  connectLive(); void loadLatest();
  try { await loadBoards(); } catch (e) { if (e.status !== 401) toast(e.message); }
  render();
}

// ---------------------------------------------------------------- start
// Tell the Android app these screens work, so it keeps them.
if (window.GammaApp) {
  const healthy = setInterval(() => {
    if ($('auth-screen').classList.contains('hidden') && !$('view').childElementCount) return;
    clearInterval(healthy); window.GammaApp.ready();
  }, 500);
  const { apk, screens } = JSON.parse(window.GammaApp.info());
  Object.assign(updates, { apk, screens }); paintUpdateBar();
}

if (window.GammaBoard) $('about')?.remove();      // the introduction is for the website

(async function start() {
  // Emailed links come back with tokens in the address. Take them out of it at once; only a password reset uses them.
  const link = new URLSearchParams(location.hash.slice(1));
  if (/access_token|error_description/.test(location.hash) || /[?&]code=/.test(location.search)) history.replaceState(null, '', location.pathname);
  try {
    const res = await fetch('config.json', { cache: 'no-store' });
    cfg = { ...cfg, ...(await res.json()) };
  } catch { /* fall through to the message below */ }
  auth.load();
  if (!cfg.publishableKey || !cfg.publishableKey.startsWith('sb_publishable_')) {
    $('auth-screen').classList.remove('hidden');
    $('auth-status').className = 'status bad';
    $('auth-status').textContent = 'Sign-in is not set up on this server yet.';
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
  if (link.get('type') === 'recovery' && link.get('access_token')) {
    showAuth();
    try { recovery = { token: link.get('access_token'), email: (await auth.whose(link.get('access_token'))).email }; setMode('reset'); }
    catch (e) { setMode('forgot'); authSay(e.message, 'bad'); }
    return;
  }
  if (auth.session) return enterApp();
  showAuth();
  if (link.get('error') || link.get('error_description')) { setMode('forgot'); authSay('This link has expired or was already used. If you forgot your password, ask for a new link here.', 'bad'); }
  else if (link.get('type') === 'signup') authSay('Your email is confirmed. Sign in to continue.', 'good');
})();
