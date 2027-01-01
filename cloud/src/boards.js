// Everything about a board's stored state and conversation, in one place so the HTTP routes,
// the board socket and the AI tools all go through the same checks.
import { BoardError } from './hub.js';

const TYPES = new Set(['led', 'relay', 'servo', 'button', 'switch', 'sensor']);
const int = (n, lo, hi) => Number.isInteger(n) && n >= lo && n <= hi;

// Keep only fields we know about, so a buggy or hostile board cannot store junk.
// What a push button or switch does to its target device when it changes.
export const ACTIONS = ['none', 'toggle', 'on', 'off', 'follow'];
export const PIN_KEYS = ['mic_sck', 'mic_ws', 'mic_sd', 'amp_bclk', 'amp_lrc', 'amp_din', 'oled_sda', 'oled_scl', 'batt_adc', 'sensor_sda', 'sensor_scl'];

export function sanitizeState(raw) {
  if (!raw || !Array.isArray(raw.devices) || raw.devices.length > 64) return null;
  const devices = [];
  for (const d of raw.devices) {
    if (!d || !int(d.gpio, 0, 48) || typeof d.name !== 'string' || d.name.length > 40 || !TYPES.has(d.type)) return null;
    const out = { gpio: d.gpio, name: d.name, type: d.type, on: d.on === true };
    if (d.type === 'servo') out.angle = int(d.angle, 0, 180) ? d.angle : 90;
    if (d.type === 'button' || d.type === 'switch') {
      out.action = ACTIONS.includes(d.action) ? d.action : 'none';
      out.target = int(d.target, 0, 48) ? d.target : null;
    }
    devices.push(out);
  }
  const i = raw.info && typeof raw.info === 'object' ? raw.info : {};
  const str = (v, n = 40) => (typeof v === 'string' ? v.slice(0, n) : undefined);
  const num = (v) => (Number.isFinite(v) ? v : undefined);
  const info = { fw: str(i.fw), chip: str(i.chip), flashMB: num(i.flashMB), ssid: str(i.ssid), ip: str(i.ip, 45), heap: num(i.heap), uptime: num(i.uptime), rssi: num(i.rssi),
    screen: typeof i.screen === 'boolean' ? i.screen : undefined, ota: i.ota === true ? true : undefined };
  for (const k of Object.keys(info)) if (info[k] === undefined) delete info[k];
  const blocked = {};
  if (raw.blocked && typeof raw.blocked === 'object') {
    for (const [k, v] of Object.entries(raw.blocked).slice(0, 64)) if (int(Number(k), 0, 48) && typeof v === 'string') blocked[k] = v.slice(0, 60);
  }
  const pins = {};
  if (raw.pins && typeof raw.pins === 'object') {
    for (const k of PIN_KEYS) if (k in raw.pins) pins[k] = int(raw.pins[k], 0, 48) ? raw.pins[k] : null;
  }
  const hw = {};
  if (raw.hw && typeof raw.hw === 'object') {
    if (typeof raw.hw.batteryFitted === 'boolean') hw.batteryFitted = raw.hw.batteryFitted;
    if (Number.isFinite(raw.hw.batteryRatio) && raw.hw.batteryRatio >= 1 && raw.hw.batteryRatio <= 10) hw.batteryRatio = raw.hw.batteryRatio;
  }
  return { info, devices, blocked, pins, hw, climate: sanitizeClimate(raw.climate), battery: sanitizeBattery(raw.battery), voice: sanitizeVoice(raw.voice) };
}

// The board's microphone and wake word: null on firmware without them.
export function sanitizeVoice(v) {
  if (!v || typeof v !== 'object' || typeof v.on !== 'boolean') return null;
  return { on: v.on, word: typeof v.word === 'string' && v.word ? v.word.slice(0, 20) : 'Gamma', sensitivity: int(v.sensitivity, 1, 3) ? v.sensitivity : 2, volume: int(v.volume, 0, 100) ? v.volume : 60,
    status: typeof v.status === 'string' ? v.status.slice(0, 80) : '', level: int(v.level, 0, 32767) ? v.level : 0, wakes: int(v.wakes, 0, 1e9) ? v.wakes : 0 };
}

// The battery level: null when no divider is set up, or on firmware older than 1.5. A percentage only when the reading can be trusted.
const BATTERY = ['ok', 'floating', 'unstable', 'no_battery', 'too_low', 'too_high'];
export function sanitizeBattery(b) {
  if (!b || typeof b !== 'object' || !BATTERY.includes(b.status)) return null;
  const volts = Number.isFinite(b.volts) && b.volts >= 0 && b.volts <= 50 ? b.volts : undefined;
  if (b.status !== 'ok') return { status: b.status, volts };
  return int(b.percent, 0, 100) ? { status: 'ok', volts, percent: b.percent } : null;
}

// The temperature sensor: null when none is set up, ok:false when it does not answer.
export function sanitizeClimate(c) {
  if (!c || typeof c !== 'object' || typeof c.name !== 'string' || !c.name || c.name.length > 40) return null;
  const within = (v, lo, hi) => Number.isFinite(v) && v >= lo && v <= hi;
  if (c.ok !== true || !within(c.tempC, -40, 85)) return { name: c.name, ok: false };
  return { name: c.name, ok: true, chip: c.chip === 'BME280' ? 'BME280' : 'BMP280', tempC: c.tempC,
    ...(within(c.humidity, 0, 100) ? { humidity: c.humidity } : {}), ...(within(c.pressure, 200, 1200) ? { pressure: c.pressure } : {}) };
}

export function createBoardService({ db, hub, now = () => Date.now() }) {
  const q = {
    getState: db.prepare('SELECT json, updated_at FROM board_state WHERE board_id = ?'),
    putState: db.prepare(`INSERT INTO board_state (board_id, json, updated_at) VALUES (?, ?, ?)
                          ON CONFLICT(board_id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at`),
    owner: db.prepare('SELECT owner_id FROM boards WHERE id = ?'),
    addMsg: db.prepare('INSERT INTO messages (board_id, chat_id, role, source, content, ts) VALUES (?, ?, ?, ?, ?, ?) RETURNING id'),
    trimMsgs: db.prepare('DELETE FROM messages WHERE board_id = ? AND id <= (SELECT id FROM messages WHERE board_id = ? ORDER BY id DESC LIMIT 1 OFFSET 3000)'),
    dropEmpty: db.prepare('DELETE FROM chats WHERE board_id = ? AND NOT EXISTS (SELECT 1 FROM messages WHERE chat_id = chats.id)'),
    chat: db.prepare('SELECT id FROM chats WHERE id = ? AND board_id = ?'),
    recent: db.prepare('SELECT id FROM chats WHERE board_id = ? AND updated_at > ? ORDER BY updated_at DESC, id DESC LIMIT 1'),
    newChat: db.prepare('INSERT INTO chats (board_id, title, created_at, updated_at) VALUES (?, ?, ?, ?) RETURNING id'),
    touch: db.prepare('UPDATE chats SET updated_at = ? WHERE id = ?'),
    trimTraces: db.prepare('DELETE FROM traces WHERE board_id = ? AND id <= (SELECT id FROM traces WHERE board_id = ? ORDER BY id DESC LIMIT 1 OFFSET 200)'),
    addTrace: db.prepare('INSERT INTO traces (ts, board_id, kind, name, detail, ms) VALUES (?, ?, ?, ?, ?, ?)'),
  };

  const ownerOf = (id) => q.owner.get(id)?.owner_id ?? null;

  function getState(id) {
    const row = q.getState.get(id);
    if (!row) return null;
    try { return { ...JSON.parse(row.json), updatedAt: row.updated_at }; } catch { return null; }
  }

  function saveState(id, raw) {
    const state = sanitizeState(raw);
    if (!state) return null;
    q.putState.run(id, JSON.stringify(state), now());
    hub.pushToUser(ownerOf(id), { t: 'state', id, state: { ...state, online: hub.isOnline(id) } });
    return state;
  }

  function patchServo(id, gpio, angle) {
    const state = getState(id);
    const dev = state?.devices.find((d) => d.gpio === gpio);
    if (!dev || dev.type !== 'servo' || !int(angle, 0, 180)) return;
    dev.angle = angle;
    saveState(id, state);
  }

  // Send a command to the board and keep the stored state in step with its answer.
  async function command(id, op, args) {
    const data = await hub.call(id, op, args);
    if (data && Array.isArray(data.devices)) {
      if (!saveState(id, data)) throw new BoardError('The board sent a state I could not understand.');
    } else if (op === 'servo' && int(data?.gpio, 0, 48) && int(data?.angle, 0, 180)) {
      patchServo(id, data.gpio, data.angle);
    }
    return data;
  }

  // Which conversation a message belongs to: a chat id, 'new', or nothing said (the board itself): the one in use now,
  // or a new one after half an hour of silence. null means that it still has to be made.
  function pickChat(id, wanted) {
    if (wanted === 'new') return null;
    return (wanted ? q.chat.get(wanted, id) : q.recent.get(id, now() - 30 * 60_000))?.id ?? null;
  }

  // Save a question with its answer. A new chat is named after its first question.
  function addExchange(id, chatId, source, question, answer) {
    const ts = now();
    const chat = (chatId && q.chat.get(chatId, id)?.id) || q.newChat.get(id, question.length > 48 ? question.slice(0, 47).trimEnd() + '…' : question, ts, ts).id;
    const [, reply] = [['user', question], ['assistant', answer]].map(([role, content]) => {
      const message = { id: Number(q.addMsg.get(id, chat, role, source, content, ts).id), chat, role, source, content, ts };
      hub.pushToUser(ownerOf(id), { t: 'message', id, message });
      return message;
    });
    q.touch.run(ts, chat);
    if (q.trimMsgs.run(id, id).changes) q.dropEmpty.run(id);
    return reply;
  }

  // Create or change a device. Throws BoardError with a sentence for the user.
  async function addDevice(id, { gpio, name, type, action, target }) {
    const state = getState(id), clean = typeof name === 'string' ? name.trim() : '';
    if (state?.climate?.name.toLowerCase() === clean.toLowerCase()) throw new BoardError(`Name '${clean}' is already used`);
    if (!int(gpio, 0, 48) || !/^[A-Za-z0-9 _-]{1,23}$/.test(clean) || !['led', 'relay', 'servo', 'button', 'switch'].includes(type)) {
      throw new BoardError('Check the name (letters, digits, spaces, _ or -), pin and type.');
    }
    const args = { gpio, name: clean, type };
    if (type === 'button' || type === 'switch') {
      args.action = action ?? 'none';
      if (!ACTIONS.includes(args.action)) throw new BoardError('That rule is not valid.');
      if (args.action !== 'none') {
        const t = (state?.devices ?? []).find((d) => d.gpio === target);
        if (!t || (t.type !== 'led' && t.type !== 'relay')) throw new BoardError('Choose an LED or relay for this rule to control.');
        args.target = target;
      }
    }
    const pin = Object.entries(state?.pins ?? {}).find(([, v]) => v === gpio);
    if (pin) throw new BoardError(`GPIO ${gpio} is used by the board itself (${pin[0]}). Change it under Hardware pins or pick another pin.`);
    await command(id, 'upsert', args);
  }

  function trace(id, kind, name, detail, ms = null) {
    q.addTrace.run(now(), id, kind, name, detail, ms);
    q.trimTraces.run(id, id);
  }

  return { getState, saveState, patchServo, command, addDevice, pickChat, addExchange, trace, ownerOf };
}
