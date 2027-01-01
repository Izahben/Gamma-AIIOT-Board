// A pretend Gamma board for testing the backend and the app without hardware.
// It speaks the same protocol as the real firmware (see docs/PROTOCOL.md).
//
//   node tools/sim-board.js http://localhost:8787
//
// It registers, prints a pairing code to enter in the app, then answers commands.
// Its identity is saved in .sim-board.json so it stays the same board between runs.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import WebSocket from 'ws';

const BLOCKED = (g) => {
  if (!Number.isInteger(g) || g < 0 || g > 48 || (g >= 22 && g <= 25)) return 'does not exist on the ESP32-S3';
  if (g >= 26 && g <= 32) return 'is used by the flash chip';
  if (g >= 33 && g <= 37) return 'is used by the octal PSRAM';
  if (g === 19 || g === 20) return 'is the USB D-/D+ pair';
  if (g === 43 || g === 44) return 'is the serial console (UART0)';
  return null;
};

export class SimBoard {
  constructor({ baseUrl, identity = null, fw = 'gamma-sim', log = () => {} }) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.identity = identity;
    this.fw = fw;
    this.log = log;
    this.devices = [];
    this.pins = { mic_sck: 4, mic_ws: 5, mic_sd: 6, amp_bclk: 7, amp_lrc: 8, amp_din: 9, oled_sda: 10, oled_scl: 11, batt_adc: 1, sensor_sda: null, sensor_scl: null };
    this.climate = null;
    this.ota = true; this.broken = null;       // broken: 'sum' damages the download, 'boot' means the new version does not start
    this.level = { status: 'ok', volts: 3.92, percent: 66 };
    this.talkLog = [];
    this.voice = { on: true, word: 'Gamma', sensitivity: 2, volume: 60, status: 'listening', level: 40, wakes: 0 };
    this.plugged = { chip: 'BME280', tempC: 28.4, humidity: 61, pressure: 1008.2 };   // what is wired up; null = nothing
    this.hw = { batteryFitted: true, batteryRatio: 2 };
    this.pending = new Map();
    this.rid = 0;
    this.onCode = null;
    // What the battery divider would read. Change these in tests to simulate a floating pin and so on.
    this.battery = { fitted: true, ratio: 2, samplesMv: [1960, 1962, 1958, 1961, 1959, 1960, 1963, 1957], probe: { upMv: 2610, downMv: 880 } };
  }

  // First contact: get an identity, then connect with it and ask for a pairing code.
  async register() {
    const out = await new Promise((resolve, reject) => {
      const ws = new WebSocket(this.baseUrl.replace(/^http/, 'ws') + '/v1/board/ws');
      ws.on('open', () => ws.send(JSON.stringify({ t: 'register', fw: this.fw })));
      ws.on('message', (d) => { const m = JSON.parse(d.toString()); if (m.t === 'registered') { resolve(m); ws.close(); } });
      ws.on('close', (c) => reject(new Error(`register refused (${c})`)));
      ws.on('error', reject);
    });
    this.identity = { id: out.id, secret: out.secret };
    return this.identity;
  }

  getCode() {
    return new Promise((resolve) => { const old = this.onCode; this.onCode = (m) => { this.onCode = old; old?.(m); resolve(m); }; this.ws.send(JSON.stringify({ t: 'code' })); });
  }

  info() {
    return { fw: this.fw, chip: 'ESP32-S3 (simulated)', flashMB: 16, ssid: 'Gamma', ip: '192.168.4.1', heap: 200000, uptime: 42, ota: this.ota };
  }

  readClimate() { return this.climate && (this.plugged ? { name: this.climate, ok: true, ...this.plugged } : { name: this.climate, ok: false }); }

  fullState() {
    const blocked = {};
    for (let g = 0; g <= 48; g++) { const why = BLOCKED(g); if (why) blocked[g] = why; }
    return { info: this.info(), devices: this.devices.map((d) => ({ ...d })), blocked, pins: { ...this.pins }, hw: { ...this.hw }, climate: this.readClimate(), battery: this.level, voice: this.voice };
  }

  connect() {
    return new Promise((resolve, reject) => {
      const url = this.baseUrl.replace(/^http/, 'ws') + '/v1/board/ws';
      const ws = new WebSocket(url, { headers: { 'X-Gamma-Board': this.identity?.id ?? '' } });
      this.ws = ws;
      let welcomed = false;
      ws.on('open', () => ws.send(JSON.stringify({ t: 'hello', ...this.identity, fw: this.fw, state: this.fullState() })));
      ws.on('message', (data, binary) => {
        if (binary && data[0] === 2) return this.#piece(data);
        if (binary) { this.talkLog.push({ audio: data.length }); return; }
        if (data.toString() === 'pong') return;
        const msg = JSON.parse(data.toString());
        if (msg.t === 'welcome') { welcomed = true; this.clockOffset = msg.time - Date.now(); this.paired = msg.paired; resolve(msg); }
        else if (msg.t === 'cmd') this.#handle(msg);
        else if (msg.t === 'fw_error') { this.job = null; this.ws.send(JSON.stringify({ t: 'update', percent: 0, error: msg.error })); }
        else if (['talk', 'cap', 'face'].includes(msg.t)) { this.talkLog.push(msg); this.onTalk?.(msg); }
        else if (msg.t === 'reply') { this.pending.get(msg.rid)?.(msg); this.pending.delete(msg.rid); }
        else if (msg.t === 'paired') { this.paired = true; this.log('paired'); }
        else if (msg.t === 'unpaired') { this.paired = false; this.log('unpaired'); this.onUnpaired?.(); }
        else if (msg.t === 'code') this.onCode?.(msg);
      });
      ws.on('close', (code) => { this.closed = code; if (!welcomed) reject(new Error(`closed during hello (${code})`)); });
      ws.on('error', (err) => { if (!welcomed) reject(err); });
    });
  }

  // A spoken conversation: start it, send microphone frames (see src/adpcm.js), and read talkLog.
  talk(act) { this.ws.send(JSON.stringify({ t: 'talk', act })); }
  sound(frame) { this.ws.send(frame); }

  // Send what the user "said" to the board and wait for the AI's answer.
  say(text) {
    const rid = ++this.rid;
    return new Promise((resolve) => {
      this.pending.set(rid, resolve);
      this.ws.send(JSON.stringify({ t: 'say', rid, text }));
    });
  }

  // Someone presses a button or flips a switch wired to the board.
  press(gpio, on = true) {
    const d = this.devices.find((x) => x.gpio === gpio);
    d.on = on;
    const t = this.devices.find((x) => x.gpio === d.target);
    if (t && (on || d.action === 'follow')) t.on = d.action === 'toggle' ? !t.on : d.action === 'follow' ? on : d.action === 'on';
    this.ws.send(JSON.stringify({ t: 'event', name: d.type, text: d.type === 'button' ? `${d.name} was pressed` : `${d.name} switched ${on ? 'on' : 'off'}` }));
    this.push();
  }

  push() { this.ws.send(JSON.stringify({ t: 'state', ...this.fullState() })); }
  close() { try { this.ws.close(); } catch { /* already closed */ } }

  #reply(id, ok, payload) {
    this.ws.send(JSON.stringify({ t: 'res', id, ok, ...(ok ? { data: payload } : { error: payload }) }));
  }

  // An update without a cable, as firmware/src/ota.cpp does it.
  #askPiece() { const j = this.job; this.ws.send(JSON.stringify({ t: 'fw', version: j.version, at: j.got, n: Math.min(16384, j.size - j.got) })); }
  #piece(data) {
    const j = this.job; if (!j || data.readUInt32LE(1) !== j.got) return;
    j.parts.push(data.subarray(5)); j.got += data.length - 5;
    if (j.got < j.size) { if (j.got % 16384 === 0) { if (j.got % 262144 === 0) this.ws.send(JSON.stringify({ t: 'update', percent: Math.floor(j.got * 100 / j.size) })); this.#askPiece(); } return; }
    this.job = null; const sum = createHash('sha256').update(Buffer.concat(j.parts)).update(this.broken === 'sum' ? 'x' : '').digest('hex');
    if (sum !== j.sha256) return this.ws.send(JSON.stringify({ t: 'update', percent: 100, error: 'The download was damaged. Nothing was changed, try again' }));
    this.ws.send(JSON.stringify({ t: 'update', percent: 100 })); if (this.broken !== 'boot') this.fw = j.version;
    setTimeout(() => { this.close(); setTimeout(() => this.connect().catch(() => {}), this.restartMs ?? 100); }, 50);
  }

  #handle({ id, op, args = {}, expires }) {
    if (expires && Date.now() + this.clockOffset > expires) return;   // too late: the app already gave up on it
    const dev = this.devices.find((d) => d.gpio === args.gpio);
    switch (op) {
      case 'state': return this.#reply(id, true, this.fullState());
      case 'update':
        if (args.version === this.fw) return this.#reply(id, false, 'This board already has that version');
        this.job = { ...args, parts: [], got: 0 }; this.#reply(id, true, {}); return this.#askPiece();
      case 'upsert': {
        const why = BLOCKED(args.gpio);
        if (why) return this.#reply(id, false, `GPIO ${args.gpio} ${why}`);
        if (this.devices.some((d) => d.gpio !== args.gpio && d.name.toLowerCase() === String(args.name).toLowerCase())) {
          return this.#reply(id, false, `Name '${args.name}' is already used`);
        }
        const rule = args.type === 'button' || args.type === 'switch' ? { action: args.action ?? 'none', target: args.target ?? null } : {};
        if (dev) Object.assign(dev, { name: args.name, type: args.type }, rule);
        else this.devices.push({ gpio: args.gpio, name: args.name, type: args.type, on: false, ...(args.type === 'servo' ? { angle: 90 } : {}), ...rule });
        return this.#reply(id, true, this.fullState());
      }
      case 'remove':
        if (!dev) return this.#reply(id, false, `GPIO ${args.gpio} has no device`);
        this.devices = this.devices.filter((d) => d !== dev);
        return this.#reply(id, true, this.fullState());
      case 'toggle':
        if (!dev) return this.#reply(id, false, `GPIO ${args.gpio} has no device`);
        if (dev.type === 'servo') return this.#reply(id, false, `GPIO ${args.gpio} is a servo: set its angle instead`);
        dev.on = args.state === undefined ? !dev.on : args.state === 1;
        return this.#reply(id, true, this.fullState());
      case 'servo':
        if (!dev || dev.type !== 'servo') return this.#reply(id, false, `GPIO ${args.gpio} is not a servo`);
        if (!Number.isInteger(args.angle) || args.angle < 0 || args.angle > 180) return this.#reply(id, false, 'Angle must be 0-180');
        dev.angle = args.angle;
        return this.#reply(id, true, { gpio: dev.gpio, angle: dev.angle });
      case 'pins': {
        const next = { ...this.pins, ...args.pins };
        const seen = new Set();
        for (const [k, g] of Object.entries(next)) {
          if (g === null) continue;
          const why = BLOCKED(g);
          if (why) return this.#reply(id, false, `GPIO ${g} (${k}) ${why}`);
          if (seen.has(g)) return this.#reply(id, false, `GPIO ${g} is assigned twice`);
          seen.add(g);
        }
        this.pins = next;
        if (args.hw) this.hw = { ...this.hw, ...args.hw };
        return this.#reply(id, true, this.fullState());
      }
      case 'sensors': return this.#reply(id, true, { battery: this.battery, climate: this.readClimate() });
      case 'climate':
        if (!this.plugged) return this.#reply(id, false, 'No BMP280 or BME280 answered. Check VCC (3.3 V), GND, SDA and SCL');
        this.climate = args.name; this.pins.sensor_sda = args.sda; this.pins.sensor_scl = args.scl;
        return this.#reply(id, true, this.fullState());
      case 'voice': Object.assign(this.voice, args); return this.#reply(id, true, this.fullState());
      case 'climate_off':
        this.climate = this.pins.sensor_sda = this.pins.sensor_scl = null;
        return this.#reply(id, true, this.fullState());
      default: return this.#reply(id, false, `Unknown command ${op}`);
    }
  }
}

// ---- command line ----
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const baseUrl = process.argv[2] || 'http://localhost:8787';
  const file = '.sim-board.json';
  const saved = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
  const board = new SimBoard({ baseUrl, identity: saved, log: (m) => console.log('[sim]', m) });
  board.onCode = (c) => console.log(`[sim] pairing code: ${c.code} (valid ${c.expiresIn / 60} min)`);

  if (!saved) { await board.register(); fs.writeFileSync(file, JSON.stringify(board.identity)); }
  board.onUnpaired = () => board.ws.send('{"t":"code"}');
  const connectLoop = async () => {
    try {
      const w = await board.connect();
      console.log(`[sim] online (${w.paired ? 'linked' : 'not linked yet'})`);
      if (!w.paired) board.ws.send('{"t":"code"}');
      const beat = setInterval(() => { try { board.ws.send('ping'); } catch { clearInterval(beat); } }, 25_000);
      board.ws.on('close', () => { console.log('[sim] disconnected, retrying in 3 s'); setTimeout(connectLoop, 3000); });
    } catch (err) {
      console.log('[sim] cannot connect:', err.message, '- retrying in 3 s');
      setTimeout(connectLoop, 3000);
    }
  };
  connectLoop();
}
