// The hub: every board and phone connects to this object. It owns the database, checks who owns what,
// relays commands and runs the AI.
import { DurableObject } from 'cloudflare:workers';
import { openDb, createLimiter } from './db.js';
import { Hub, BoardOffline, BoardTimeout, BoardError } from './hub.js';
import { createBoardService, PIN_KEYS } from './boards.js';
import { createAgent, AgentUnavailable } from './agent.js';
import { supabaseVerifier, AuthUnavailable } from './auth.js';
import { openrouterVoice } from './openrouter-voice.js';
import { openrouterCheck } from './openrouter.js';
import { buildProviders } from './providers.js';
import { createFirmware } from './firmware.js';
import { aiCheck } from './ai-check.js';
import { cleanWord, soundsFor } from './wakeword.js';
import { createBackupVoice } from './backup-voice.js';
import { createTalk, talkCheck } from './talk.js';
import { MAX_AUDIO, isWav, qwenCheck, speechCheck, transcribe } from './speech.js';
import config from '../../app/config.json';
import * as pairing from './pairing.js';

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const NAME = /^[A-Za-z0-9 _-]{1,23}$/;
const HOUR = 3_600_000;

class Fail extends Error { constructor(status, message) { super(message); this.status = status; } }
const bad = (message = 'That request was not valid.') => new Fail(400, message);
const isInt = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;
const isPin = (v) => isInt(v, 0, 48);

// Reads a JSON body and refuses fields that are not expected.
async function readBody(req, required, optional = []) {
  const text = await req.text();
  if (text.length > 16_384) throw new Fail(413, 'That request was too large.');
  let body; try { body = JSON.parse(text || '{}'); } catch { throw bad(); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad();
  for (const k of required) if (!(k in body)) throw bad();
  for (const k of Object.keys(body)) if (!required.includes(k) && !optional.includes(k)) throw bad();
  return body;
}

export class GammaHub extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    const db = this.db = openDb(ctx.storage);
    this.hub = new Hub(ctx);
    this.svc = createBoardService({ db, hub: this.hub });
    this.allow = createLimiter(db);
    this.firmware = createFirmware(env.ASSETS);
    this.updates = new Map();                              // board id -> its update without a cable: { version, percent, error? }
    this.talks = new Map();                                // board id -> its spoken conversation
    this.providers = buildProviders(env);
    this.agent = createAgent({ db, hub: this.hub, svc: this.svc, providers: this.providers, log: (m) => console.warn(m) });
    this.verify = supabaseVerifier({ url: String(env.SUPABASE_URL || config.projectUrl).replace(/\/$/, ''), key: env.SUPABASE_PUBLISHABLE_KEY || config.publishableKey });
    this.codeTtl = Number(env.CODE_TTL_SECONDS || 600) * 1000;
    // Answered without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    this.q = {
      board: db.prepare('SELECT * FROM boards WHERE id = ?'),
      owned: db.prepare('SELECT * FROM boards WHERE id = ? AND owner_id = ?'),
      mine: db.prepare('SELECT * FROM boards WHERE owner_id = ? ORDER BY paired_at DESC'),
      insert: db.prepare("INSERT INTO boards (id, name, secret_hash, created_at, fw) VALUES (?, 'Gamma', ?, ?, ?)"),
      sweep: db.prepare('DELETE FROM boards WHERE owner_id IS NULL AND COALESCE(last_seen, created_at) < ?'),
      setCode: db.prepare('INSERT INTO pairings VALUES (?, ?, ?) ON CONFLICT(board_id) DO UPDATE SET code_hash = excluded.code_hash, expires_at = excluded.expires_at'),
      findCode: db.prepare('SELECT board_id FROM pairings WHERE code_hash = ? AND expires_at > ?'),
      delCode: db.prepare('DELETE FROM pairings WHERE board_id = ?'),
      claim: db.prepare('UPDATE boards SET owner_id = ?, name = ?, paired_at = ? WHERE id = ? AND owner_id IS NULL RETURNING id'),
      unlink: db.prepare('UPDATE boards SET owner_id = NULL, paired_at = NULL WHERE id = ? AND owner_id = ?'),
      rename: db.prepare('UPDATE boards SET name = ? WHERE id = ? AND owner_id = ?'),
      seen: db.prepare('UPDATE boards SET last_seen = ?, fw = COALESCE(?, fw) WHERE id = ?'),
      wipe: ['messages', 'chats', 'board_state', 'traces'].map((t) => db.prepare(`DELETE FROM ${t} WHERE board_id = ?`)),
      // chat 0 means every chat of the board
      tail: db.prepare('SELECT id, chat_id AS chat, role, source, content, ts FROM messages WHERE board_id = ?1 AND (?2 = 0 OR chat_id = ?2) ORDER BY id DESC LIMIT ?3'),
      after: db.prepare('SELECT id, chat_id AS chat, role, source, content, ts FROM messages WHERE board_id = ?1 AND (?2 = 0 OR chat_id = ?2) AND id > ?4 ORDER BY id LIMIT ?3'),
      chats: db.prepare('SELECT id, title, updated_at AS updatedAt FROM chats WHERE board_id = ? ORDER BY updated_at DESC, id DESC LIMIT ?'),
      chat: db.prepare('SELECT id FROM chats WHERE id = ? AND board_id = ?'),
      lately: db.prepare('SELECT role, content FROM messages WHERE chat_id = ? ORDER BY id DESC LIMIT 8'),
      delChat: ['DELETE FROM messages WHERE chat_id = ? AND board_id = ?', 'DELETE FROM chats WHERE id = ? AND board_id = ?'].map((x) => db.prepare(x)),
      traces: db.prepare('SELECT id, ts, kind, name, detail, ms FROM traces WHERE board_id = ? ORDER BY id DESC LIMIT ?'),
    };
  }

  // ------------------------------------------------------------------ HTTP

  async fetch(req) {
    try {
      const url = new URL(req.url);
      const ip = req.headers.get('CF-Connecting-IP') || 'local';
      if (url.pathname === '/v1/board/ws' || url.pathname === '/v1/ws') return this.openSocket(req, url.pathname === '/v1/ws' ? 'app' : 'board', ip);
      const out = await this.route(req, url);
      return Response.json(out, { headers: { 'Cache-Control': 'no-store' } });
    } catch (err) {
      const [status, message] = err instanceof Fail ? [err.status, err.message]
        : err instanceof AuthUnavailable ? [503, 'The sign-in service is unreachable. Try again.']
        : err instanceof BoardOffline ? [503, 'Gamma board is offline']
        : err instanceof BoardTimeout ? [504, err.message]
        : err instanceof BoardError ? [400, err.message]
        : err instanceof AgentUnavailable ? [503, err.message] : [500, 'Something went wrong on the server.'];
      if (status === 500) console.error(err.stack);
      return Response.json({ error: message }, { status, headers: { 'Cache-Control': 'no-store' } });
    }
  }

  async route(req, url) {
    if (req.method === 'GET' && url.pathname === '/v1/ai-check') {        // public, so few runs for everyone together
      if (!this.allow('aicheck', 10, HOUR)) throw new Fail(429, 'The AI check ran recently. Try again later.');
      const { AI, QWEN_API_KEY } = this.env, failed = (e) => ({ ok: false, error: String(e.message).slice(0, 300) });
      const [models, speech, voice, backup, openrouter, openrouter_voice] = await Promise.all([aiCheck(this.providers), AI ? speechCheck(AI) : null,
        AI && QWEN_API_KEY ? talkCheck(AI, QWEN_API_KEY, this.providers).catch(failed) : qwenCheck(QWEN_API_KEY), AI ? talkCheck(AI, null, this.providers, this.backupVoice(['Arm'])).catch(failed) : null, openrouterCheck(this.env.OPENROUTER_API_KEY),
        AI && this.env.OPENROUTER_API_KEY ? talkCheck(AI, null, this.providers, null, this.openrouterVoice(['Arm'])).catch(failed) : null]);
      return { models, speech, voice, backup, openrouter, openrouter_voice };
    }
    const token = /^Bearer (.+)$/.exec(req.headers.get('Authorization') ?? '')?.[1];
    const user = token ? await this.verify(token) : null;
    if (!user) throw new Fail(401, 'Sign in to Gamma first.');
    const parts = url.pathname.split('/').slice(2);       // after /v1/
    const at = `${req.method} ${parts.length > 1 && parts[0] === 'boards' && parts[1] !== 'claim' ? ['boards', ':id', ...parts.slice(2)].join('/') : parts.join('/')}`;

    if (at === 'GET me') return { id: user.id, email: user.email };
    if (at === 'GET firmware') { const { version, size, notes } = await this.firmware.latest(); return { version, size, notes }; }
    if (at === 'GET boards') return this.q.mine.all(user.id).map((b) => this.summary(b));
    if (at === 'POST boards/claim') return this.claim(user, await readBody(req, ['code']));
    if (!at.includes(':id')) throw new Fail(404, 'Not found.');

    // Ownership check for everything below. Someone else's board looks like one that does not exist.
    if (!UUID.test(parts[1])) throw bad();
    const b = this.q.owned.get(parts[1], user.id);
    if (!b) throw new Fail(404, 'Board not found.');
    const limit = (max, def) => { const v = url.searchParams.get('limit'); if (v === null) return def; if (!isInt(Number(v), 1, max)) throw bad(); return Number(v); };

    switch (at) {
      case 'PATCH boards/:id': {
        const { name } = await readBody(req, ['name']);
        if (typeof name !== 'string' || !NAME.test(name.trim())) throw bad('Use 1-23 letters, digits, spaces, _ or -.');
        this.q.rename.run(name.trim(), b.id, user.id);
        this.hub.sendToBoard(b.id, { t: 'name', name: name.trim() });
        return this.summary(this.q.board.get(b.id));
      }
      case 'DELETE boards/:id':
        this.db.tx(() => { this.q.unlink.run(b.id, user.id); for (const s of this.q.wipe) s.run(b.id); });
        this.hub.sendToBoard(b.id, { t: 'unpaired' });
        this.hub.pushToUser(user.id, { t: 'unlinked', id: b.id });
        return { ok: true };
      case 'GET boards/:id/state': return this.stateOf(b);
      case 'POST boards/:id/devices': return this.addDevice(b, await readBody(req, ['gpio', 'name', 'type'], ['action', 'target']));
      case 'POST boards/:id/remove': {
        const { gpio } = await readBody(req, ['gpio']);
        if (!isPin(gpio)) throw bad();
        await this.svc.command(b.id, 'remove', { gpio });
        return this.stateOf(b);
      }
      case 'POST boards/:id/toggle': {
        const { gpio, state } = await readBody(req, ['gpio'], ['state']);
        if (!isPin(gpio) || (state !== undefined && state !== 0 && state !== 1)) throw bad();
        await this.svc.command(b.id, 'toggle', state === undefined ? { gpio } : { gpio, state });
        return this.stateOf(b);
      }
      case 'POST boards/:id/servo': {
        const { gpio, angle } = await readBody(req, ['gpio', 'angle']);
        if (!isPin(gpio) || !isInt(angle, 0, 180)) throw bad();
        return this.svc.command(b.id, 'servo', { gpio, angle });
      }
      case 'POST boards/:id/sensor': {
        const { name, sda = null, scl = null } = await readBody(req, ['name'], ['sda', 'scl']);
        if (typeof name !== 'string' || !NAME.test(name.trim())) throw bad('Use 1-23 letters, digits, spaces, _ or - for the name.');
        if ([sda, scl].some((v) => v !== null && !isPin(v)) || (sda === null) !== (scl === null)) throw bad('Set both SDA and SCL, or neither.');
        if (sda !== null && sda === scl) throw bad('SDA and SCL must be two different pins.');
        const devices = this.svc.getState(b.id)?.devices ?? [];
        if (devices.some((d) => d.name.toLowerCase() === name.trim().toLowerCase())) throw bad(`Name '${name.trim()}' is already used`);
        const taken = devices.find((d) => sda !== null && (d.gpio === sda || d.gpio === scl));
        if (taken) throw bad(`GPIO ${taken.gpio} is already used by the device "${taken.name}".`);
        await this.svc.command(b.id, 'climate', { name: name.trim(), sda, scl });
        return this.stateOf(b);
      }
      case 'POST boards/:id/update': {
        await readBody(req, []);
        if (!this.allow(`update:${b.id}`, 10, 900_000)) throw new Fail(429, 'Too many tries. Wait a few minutes.');
        const { version, size, sha256 } = await this.firmware.latest();
        this.updates.set(b.id, { version, percent: 0 });
        try { await this.svc.command(b.id, 'update', { version, size, sha256 }); } catch (err) { this.updates.delete(b.id); throw err; }
        return { ok: true, version };
      }
      case 'POST boards/:id/sensor/remove':
        await readBody(req, []);
        await this.svc.command(b.id, 'climate_off', {});
        return this.stateOf(b);
      case 'POST boards/:id/voice': {                       // the board's own microphone and speaker
        const v = await readBody(req, [], ['on', 'sensitivity', 'volume', 'word']);
        if ((v.on !== undefined && typeof v.on !== 'boolean') || (v.sensitivity !== undefined && !isInt(v.sensitivity, 1, 3)) || (v.volume !== undefined && !isInt(v.volume, 0, 100))) throw bad();
        if (v.word !== undefined) {
          const word = cleanWord(v.word);
          if (!word) throw bad('Use 2 to 20 letters for the wake word.');
          if (!this.allow(`word:${user.id}`, 20, HOUR)) throw new Fail(429, 'You changed the wake word many times. Try again later.');
          const found = await soundsFor(word, this.providers);
          if (found.error) throw bad(found.error);
          v.word = word; v.sounds = found.sounds; v.sure = found.sure;
        }
        await this.svc.command(b.id, 'voice', v);
        return this.stateOf(b);
      }
      case 'POST boards/:id/transcribe': {                  // a recording from the Voice page; it is not kept
        if (!this.env.AI) throw new Fail(503, 'Speech is not available on this server.');
        if (Number(req.headers.get('Content-Length')) > MAX_AUDIO) throw new Fail(413, 'That recording is too long. Keep it under 30 seconds.');
        const bytes = new Uint8Array(await req.arrayBuffer());
        if (bytes.length > MAX_AUDIO) throw new Fail(413, 'That recording is too long. Keep it under 30 seconds.');
        if (!isWav(bytes)) throw bad('That is not a recording I can read.');
        if (!this.allow(`stt:${user.id}`, 15, 60_000) || !this.allow(`sttday:${user.id}`, 300, 24 * HOUR)) throw new Fail(429, 'You reached the voice limit for now. Try again later, or type instead.');
        const state = this.svc.getState(b.id);
        const names = [...(state?.devices ?? []).map((d) => d.name), ...(state?.climate ? [state.climate.name] : [])];
        let text; try { text = await transcribe(this.env.AI, bytes, names); } catch (err) { console.warn('speech failed', err.message); throw new Fail(503, 'Could not turn that into text. Try again.'); }
        return { text: text.slice(0, 1000) };
      }
      case 'POST boards/:id/pins': return this.setPins(b, await readBody(req, ['pins'], ['hw']));
      case 'GET boards/:id/messages': {
        const after = Number(url.searchParams.get('after') ?? 0);
        const chat = Number(url.searchParams.get('chat') ?? 0);
        if (!isInt(after, 0, Number.MAX_SAFE_INTEGER) || !isInt(chat, 0, Number.MAX_SAFE_INTEGER)) throw bad();
        if (chat && !this.q.chat.get(chat, b.id)) throw new Fail(404, 'That chat no longer exists.');
        return after > 0 ? this.q.after.all(b.id, chat, limit(100, 50), after) : this.q.tail.all(b.id, chat, limit(100, 50)).reverse();
      }
      case 'GET boards/:id/chats': return this.q.chats.all(b.id, limit(200, 100));
      case 'POST boards/:id/chats/delete': {
        const { chat } = await readBody(req, ['chat']);
        if (!isInt(chat, 1, Number.MAX_SAFE_INTEGER)) throw bad();
        if (!this.q.chat.get(chat, b.id)) throw new Fail(404, 'That chat no longer exists.');
        this.db.tx(() => { for (const s of this.q.delChat) s.run(chat, b.id); });
        this.hub.pushToUser(user.id, { t: 'chat_deleted', id: b.id, chat });
        return { ok: true };
      }
      case 'GET boards/:id/traces': return this.q.traces.all(b.id, limit(200, 50));
      case 'POST boards/:id/chat': {
        const { message, chat } = await readBody(req, ['message'], ['chat']);     // chat: an id, 'new', or left out for the one in use
        const text = typeof message === 'string' ? message.trim() : '';
        if (!text || text.length > 1000) throw bad('Type a message of up to 1000 characters.');
        if (chat !== undefined && chat !== 'new' && !isInt(chat, 1, Number.MAX_SAFE_INTEGER)) throw bad();
        if (isInt(chat, 1, Number.MAX_SAFE_INTEGER) && !this.q.chat.get(chat, b.id)) throw new Fail(404, 'That chat no longer exists. Start a new one.');
        this.checkAiLimits(user.id);
        const out = await this.agent.run({ board: b, text, source: 'app', chat });
        return { chat: out.message.chat, reply: out.reply, message: out.message, toolsUsed: out.toolsUsed, state: this.stateOf(b) };
      }
      default: throw new Fail(404, 'Not found.');
    }
  }

  summary(b) { return { id: b.id, name: b.name, online: this.hub.isOnline(b.id), pairedAt: b.paired_at, lastSeen: b.last_seen, fw: b.fw }; }
  stateOf(b) { return { ...(this.svc.getState(b.id) ?? { info: {}, devices: [], blocked: {}, pins: {}, hw: {} }), name: b.name, online: this.hub.isOnline(b.id), update: this.updates.get(b.id) ?? null }; }

  // Tell the owner how the update goes. It is over when the board comes back with the new version, or with the old one.
  updateNews(row, news) {
    if (news.done || news.error) this.updates.delete(row.id); else this.updates.set(row.id, { version: news.version, percent: news.percent });
    this.hub.pushToUser(row.owner_id, { t: 'update', id: row.id, ...news });
  }

  // The free AI allowance is shared by everyone, so one person cannot use it all up.
  checkAiLimits(userId) {
    if (!this.allow(`ai:${userId}`, 20, 60_000)) throw new Fail(429, 'Slow down a little. Try again in a minute.');
    if (!this.allow(`aiday:${userId}`, Number(this.env.AI_DAILY_LIMIT || 200), 24 * HOUR)) throw new Fail(429, 'You reached today’s AI limit. It resets within 24 hours.');
  }

  async claim(user, { code }) {
    if (!this.allow(`claim:${user.id}`, 10, 900_000)) throw new Fail(429, 'Too many attempts. Wait a few minutes and try again.');
    const invalid = () => new Fail(400, 'This pairing code is invalid, expired or already used.');
    const clean = pairing.normalizeCode(code);
    if (!pairing.isValidCode(clean)) throw invalid();
    const count = this.q.mine.all(user.id).length;
    const id = this.db.tx(() => {
      const row = this.q.findCode.get(pairing.hashCode(clean), Date.now());
      if (!row || !this.q.claim.get(user.id, count ? `Gamma ${count + 1}` : 'Gamma', Date.now(), row.board_id)) return null;
      this.q.delCode.run(row.board_id);
      return row.board_id;
    });
    if (!id) throw invalid();
    const b = this.q.board.get(id);
    this.hub.sendToBoard(id, { t: 'paired', name: b.name });
    // A board that was linked before had its saved state wiped: ask for it now, so its devices and battery show at once.
    if (this.hub.isOnline(id)) await Promise.race([this.svc.command(id, 'state', {}).catch((e) => console.warn(`state after linking: ${e.message}`)), new Promise((r) => setTimeout(r, 3000))]);
    return this.summary(b);
  }

  openrouterVoice(names) { return openrouterVoice({ key: this.env.OPENROUTER_API_KEY, ai: this.env.AI, names, log: (x) => console.warn(x) }); }

  backupVoice(names) { return () => createBackupVoice({ ai: this.env.AI, providers: this.providers, names, log: (x) => console.warn(x) }); }

  async addDevice(b, input) { await this.svc.addDevice(b.id, input); return this.stateOf(b); }

  async setPins(b, { pins, hw }) {
    if (!pins || typeof pins !== 'object' || Array.isArray(pins)) throw bad();
    const seen = new Map();
    for (const [k, v] of Object.entries(pins)) {
      if (!PIN_KEYS.includes(k) || (v !== null && !isPin(v))) throw bad();
      if (v === null) continue;
      if (seen.has(v)) throw bad(`GPIO ${v} is assigned to both ${seen.get(v)} and ${k}. Each pin can do one job.`);
      seen.set(v, k);
    }
    if (hw !== undefined) {
      const ok = hw && typeof hw === 'object' && Object.keys(hw).every((k) => ['batteryFitted', 'batteryRatio'].includes(k))
        && (hw.batteryFitted === undefined || typeof hw.batteryFitted === 'boolean')
        && (hw.batteryRatio === undefined || (typeof hw.batteryRatio === 'number' && hw.batteryRatio >= 1 && hw.batteryRatio <= 10));
      if (!ok) throw bad();
    }
    const taken = (this.svc.getState(b.id)?.devices ?? []).find((d) => seen.has(d.gpio));
    if (taken) throw bad(`GPIO ${taken.gpio} is already used by the device "${taken.name}".`);
    await this.svc.command(b.id, 'pins', { pins, ...(hw ? { hw } : {}) });
    return this.stateOf(b);
  }

  // --------------------------------------------------------------- sockets

  openSocket(req, kind, ip) {
    if (req.headers.get('Upgrade') !== 'websocket') throw new Fail(426, 'WebSocket only.');
    if (!this.allow(`ws:${ip}`, 60, 60_000)) throw new Fail(429, 'Too many connections.');
    const [client, server] = Object.values(new WebSocketPair());
    // The tag is only a hint for finding sockets: who it really is comes from the attachment, set after the check.
    const hint = req.headers.get('X-Gamma-Board') ?? '';
    this.ctx.acceptWebSocket(server, kind === 'app' ? ['app'] : UUID.test(hint) ? ['board', 'b:' + hint] : ['board']);
    server.serializeAttachment({ kind, ip });
    setTimeout(() => {                       // unauthenticated connections do not get to linger
      try { const a = server.deserializeAttachment(); if (!a.user && !a.board && !a.replaced) server.close(4001, 'sign-in timeout'); } catch { /* gone */ }
    }, 10_000);
    return new Response(null, { status: 101, webSocket: client });
  }

  issueCode(boardId) {
    const code = pairing.newCode();
    this.q.setCode.run(boardId, pairing.hashCode(code), Date.now() + this.codeTtl);
    return { code: pairing.formatCode(code), expiresIn: Math.round(this.codeTtl / 1000) };
  }

  async webSocketMessage(ws, data) {
    if (typeof data !== 'string') {                       // the board's microphone, during a conversation
      const from = ws.deserializeAttachment();
      if (from?.board && !from.replaced) this.talks.get(from.board)?.audio(new Uint8Array(data));
      return;
    }
    if (data.length > 32_768) return ws.close(1009, 'too large');
    let m; try { m = JSON.parse(data); } catch { return ws.close(4002, 'bad message'); }
    if (!m || typeof m !== 'object') return ws.close(4002, 'bad message');
    const a = ws.deserializeAttachment() ?? {};
    if (a.replaced) return;
    try { if (a.kind === 'app') await this.fromApp(ws, a, m); else this.fromBoard(ws, a, m); } catch (err) { console.error(err.stack); }
  }

  async fromApp(ws, a, m) {
    if (a.user) return;
    if (m.t !== 'auth') return ws.close(4003, 'sign in first');
    let user; try { user = await this.verify(m.token); } catch { return ws.close(1013, 'sign-in service unreachable'); }
    if (!user) return ws.close(4004, 'unauthorized');
    ws.serializeAttachment({ kind: 'app', user: user.id });
    ws.send(JSON.stringify({ t: 'ready' }));
    for (const b of this.q.mine.all(user.id)) ws.send(JSON.stringify({ t: 'board', id: b.id, online: this.hub.isOnline(b.id) }));
  }

  fromBoard(ws, a, m) {
    const send = (o) => { try { ws.send(JSON.stringify(o)); } catch { /* closing */ } };
    const fw = typeof m.fw === 'string' ? m.fw.slice(0, 40) : null;
    if (!a.board) {
      if (m.t === 'register') {                           // a brand new board: give it an identity, then it reconnects
        if (!this.allow(`reg:${a.ip}`, 10, HOUR)) return ws.close(4029, 'too many registrations');
        this.q.sweep.run(Date.now() - 30 * 24 * HOUR);
        const id = pairing.newBoardId(), secret = pairing.newSecret();
        this.q.insert.run(id, pairing.hashSecret(secret), Date.now(), fw);
        return send({ t: 'registered', id, secret });
      }
      const row = m.t === 'hello' && typeof m.id === 'string' ? this.q.board.get(m.id) : null;
      if (m.t === 'hello' && !row) { send({ t: 'unknown_board' }); return ws.close(4004, 'unauthorized'); }   // forgotten after 30 unlinked days: register again
      const tagged = row && this.ctx.getTags(ws).includes('b:' + row.id);
      if (!row || !tagged || typeof m.secret !== 'string' || !pairing.secretMatches(m.secret, row.secret_hash)) return ws.close(4004, 'unauthorized');
      this.hub.dropOthers(row.id, ws);
      ws.serializeAttachment({ kind: 'board', board: row.id, at: Date.now() });
      this.q.seen.run(Date.now(), fw, row.id);
      send({ t: 'welcome', paired: Boolean(row.owner_id), name: row.name, time: Date.now() });
      if (m.state) this.svc.saveState(row.id, m.state);
      this.hub.pushToUser(row.owner_id, { t: 'board', id: row.id, online: true });
      const u = this.updates.get(row.id);
      if (u && fw === u.version) this.updateNews(row, { version: fw, done: true });
      else if (u?.percent === 100) this.updateNews(row, { version: u.version, error: 'The new version did not work on this board, so it went back to the old one.' });
      return;
    }

    const id = a.board;
    const row = this.q.board.get(id);
    if (!row) return ws.close(4004, 'unauthorized');
    ws.serializeAttachment({ ...a, at: Date.now() });
    switch (m.t) {
      case 'res': this.hub.handleReply(id, m); break;
      case 'state': if (this.allow(`state:${id}`, 120, 60_000)) this.svc.saveState(id, m); break;
      case 'fw': {                                         // the board asks for a piece of its new firmware
        if (!this.allow(`fw:${id}`, 2000, HOUR)) return send({ t: 'fw_error', error: 'Too many downloads. Try again in an hour' });
        this.firmware.pieces(m.version, m.at, m.n).then((list) => {
          if (!list) return send({ t: 'fw_error', error: 'A newer version came out meanwhile. Start the update again' });
          for (const p of list) this.hub.sendAudio(id, p);
        }).catch((err) => console.error(`firmware: ${err.message}`));          // the board asks again
        break;
      }
      case 'update': {
        const u = this.updates.get(id), percent = Number.isInteger(m.percent) ? Math.max(0, Math.min(100, m.percent)) : 0;
        this.updateNews(row, { version: u?.version ?? '', percent, ...(m.error ? { error: String(m.error).slice(0, 200) } : {}) });
        if (m.error || percent === 100) this.firmware.tidy();
        break;
      }
      case 'code':
        if (row.owner_id) send({ t: 'paired', name: row.name });
        else if (this.allow(`code:${id}`, 20, HOUR)) send({ t: 'code', ...this.issueCode(id) });
        else send({ t: 'code_wait', retryIn: 600 });
        break;
      case 'event':
        if (row.owner_id && typeof m.name === 'string' && this.allow(`event:${id}`, 120, 60_000)) {
          this.hub.pushToUser(row.owner_id, { t: 'event', id, name: m.name.slice(0, 40), text: String(m.text ?? '').slice(0, 80) });
        }
        break;
      case 'talk': {
        const now = this.talks.get(id);
        if (m.act === 'start') {
          now?.stop();
          const refuse = (text) => send({ t: 'talk', s: 'end', why: 'error', text });
          if (!row.owner_id) return refuse('Link me to your account first.');
          if (!this.env.QWEN_API_KEY && !this.env.AI) return refuse('Voice is not set up on this server.');
          if (!this.allow(`talk:${row.owner_id}`, 12, 60_000) || !this.allow(`talkday:${row.owner_id}`, Number(this.env.TALK_DAILY_LIMIT || 300), 24 * HOUR)) return refuse('You reached the voice limit for now.');
          const resting = (this.qwenRest ?? 0) > Date.now();
          const talk = createTalk({ key: resting ? null : this.env.QWEN_API_KEY, open: !resting && this.env.LIVE_VOICE === 'openrouter' && this.env.OPENROUTER_API_KEY && this.env.AI ? this.openrouterVoice((this.svc.getState(id)?.devices ?? []).map((d) => d.name)) : null, url: this.env.QWEN_URL || undefined, board: row, svc: this.svc, hub: this.hub, providers: this.providers,
            history: (chat) => this.q.lately.all(chat).reverse(), log: (x) => console.warn(x),
            toBoard: (o) => (o instanceof Uint8Array ? this.hub.sendAudio(id, o) : this.hub.sendToBoard(id, o)),
            backup: this.env.AI ? this.backupVoice((this.svc.getState(id)?.devices ?? []).map((d) => d.name)) : null,
            onRefused: (why) => { if (why !== 'no key') this.qwenRest = Date.now() + 5 * 60_000; },     // do not lose a second on it every time
            onEnd: () => { if (this.talks.get(id) === talk) this.talks.delete(id); } });
          this.talks.set(id, talk);
        } else if (m.act === 'played') now?.played();
        else if (m.act === 'interrupt') now?.interrupt();
        else if (m.act === 'stop') now?.stop();
        break;
      }
      case 'say': {
        const text = typeof m.text === 'string' ? m.text.trim().slice(0, 1000) : '';
        if (!row.owner_id) return send({ t: 'reply', rid: m.rid, ok: false, error: 'not_paired' });
        if (!text) return send({ t: 'reply', rid: m.rid, ok: false, error: 'empty' });
        try { this.checkAiLimits(row.owner_id); } catch (e) { return send({ t: 'reply', rid: m.rid, ok: false, error: e.message }); }
        // Not awaited: the board must stay able to answer the commands the AI sends it meanwhile.
        this.ctx.waitUntil(this.agent.run({ board: row, text, source: 'board' })
          .then((o) => send({ t: 'reply', rid: m.rid, ok: true, text: o.reply }))
          .catch((e) => send({ t: 'reply', rid: m.rid, ok: false, error: e instanceof AgentUnavailable ? e.message : 'ai_failed' })));
        break;
      }
      default: break;
    }
  }

  webSocketClose(ws, code) {
    const a = ws.deserializeAttachment() ?? {};
    try { ws.close(code === 1005 || code === 1006 ? 1000 : code); } catch { /* already closed */ }
    if (!a.board) return;
    ws.serializeAttachment({ replaced: true });
    this.hub.boardGone(a.board);
    if (!this.hub.isOnline(a.board)) this.talks.get(a.board)?.stop();
    if (!this.hub.isOnline(a.board)) this.hub.pushToUser(this.svc.ownerOf(a.board), { t: 'board', id: a.board, online: false });
  }
  webSocketError(ws) { this.webSocketClose(ws, 1011); }
}
