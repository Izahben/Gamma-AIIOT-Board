// A spoken conversation: board <-> this server <-> Qwen real-time.
// The board sends its microphone after it heard the wake word; Qwen decides when the person has finished, answers with
// voice and text, and may use the same tools as the chat. Sound is passed on and never stored; the words go to the chat history.
import { TOOL_DEFS, runTool, chosenByUser } from './tools.js';
import { systemPrompt } from './agent.js';
import { createEncoder, createResampler, decode } from './adpcm.js';
import { aiMood, ruleMood } from './mood.js';
import { redactJson } from './redact.js';

export const QWEN_URL = 'https://dashscope-intl.aliyuncs.com/api-ws/v1/realtime?model=qwen3.8-omni-flash-realtime';
const FIRST_WAIT = 8_000, FOLLOW_UP = 8_000, ANSWER_WAIT = 25_000, LONGEST = 5 * 60_000;

const END_TOOL = { type: 'function', function: { name: 'end_conversation', description: 'Call this when the person says goodbye, good night, stop, that is all, or tells you to go to sleep.',
  parameters: { type: 'object', properties: { sleep: { type: 'boolean', description: 'true when told to sleep or for good night' } }, required: ['sleep'], additionalProperties: false } } };

export const talkPrompt = (ctx, wakeWord, past) => `${systemPrompt(ctx)}
You are in a live spoken conversation through the board's microphone, speaker and small screen. The person calls you "${wakeWord}"; that word may be at the start of what you hear.
- Speak naturally and warmly, like a friend, in one to three short sentences. Only give a longer answer when asked. Never use emoji, symbols, markdown or lists: every word is spoken and printed on a tiny screen.
- Answer in the language the person speaks. English may have a Nigerian accent.
- If you did not hear or understand clearly, do not guess: say you did not catch that and ask them to say it again.
- Say numbers, units and names the way people say them.
- When told to go to sleep, or when they say goodbye, call end_conversation, then say one short goodbye.${past.length ? `\nEarlier in this chat:\n${past.map((m) => `${m.role === 'user' ? 'Person' : 'You'}: ${m.content.slice(0, 300)}`).join('\n')}` : ''}`;

const b64 = (pcm) => Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength).toString('base64');

export async function openQwen(key, url = QWEN_URL) {
  const limit = new AbortController(), timer = setTimeout(() => limit.abort(new Error('Qwen did not answer')), 10_000);
  // The limit is for connecting only: left running, it would also cut the open conversation.
  const res = await fetch(url, { headers: { Upgrade: 'websocket', Authorization: `Bearer ${key.trim()}` }, signal: limit.signal }).finally(() => clearTimeout(timer));
  if (!res.webSocket) throw new Error(`Qwen answered HTTP ${res.status}: ${(await res.text()).replaceAll(key.trim(), '(key)').slice(0, 200)}`);
  res.webSocket.accept();
  return res.webSocket;
}

// board: the database row. toBoard(object | Uint8Array) sends to it. prompt/tools can be replaced for the live check.
// open: another way to reach a live voice, in place of Qwen's own address.
export function createTalk({ key, url, open = null, board, toBoard, svc, hub, providers, history = () => [], runTools = runTool, fetchImpl = fetch, backup = null, onRefused = () => {}, onEnd = () => {}, log = () => {} }) {
  const state = svc.getState(board.id), chat = svc.pickChat(board.id);
  let qwen = null, ready = false, over = false, timer = null, waiting = [], waitingSize = 0;
  let encoder = createEncoder(), resample = (x) => x, rate = 24_000;
  const spoken = chat ? history(chat).filter((m) => m.role === 'user').map((m) => m.content) : [];     // what the person said: a new device needs a name from here
  let nameAskedAt = 0;
  let chatId = chat, question = '', answer = '', calls = [], active = false, dropping = false, speaking = false, ending = null, retried = false, heard = false, mood = 0;
  const t0 = Date.now(); let stopped = 0; const times = {};
  const send = (o) => { try { qwen?.send(JSON.stringify(o)); } catch { /* closing */ } };
  const face = (f) => { if (f) toBoard({ t: 'face', f }); };
  const wait = (ms, then) => { clearTimeout(timer); timer = setTimeout(then, ms); };
  const longest = setTimeout(() => end('long'), LONGEST);

  function end(why, text = '', tell = true) {
    if (over) return;
    over = true; clearTimeout(timer); clearTimeout(longest);
    try { qwen?.close(1000); } catch { /* already closed */ }
    if (tell) toBoard({ t: 'talk', s: 'end', why, ...(text ? { text } : {}) });
    onEnd({ why, times });
  }

  // Nobody said anything: ask once more, then stop listening.
  function nothingHeard() {
    if (retried || heard) return end('quiet');
    retried = true; face('confused');
    toBoard({ t: 'talk', s: 'again', text: 'I did not catch that. Say it again.' });
    wait(FOLLOW_UP, () => end('quiet'));
  }

  async function connect() {
    if (!key && !open) return useBackup('no key');
    let ws; try { ws = await (open ? open() : openQwen(key, url)); } catch (err) { return useBackup(err.message); }
    attach(ws);
  }
  // Qwen refused before the conversation began: the backup takes over, and the words said so far are not lost.
  function useBackup(why) {
    log(`voice: Qwen is not available: ${why}`); onRefused(why); times.refused = why;
    if (over) return;
    if (!backup || times.backup) return end('error', 'Voice is not available right now.');
    try { qwen?.close(1000); } catch { /* already closed */ }
    times.backup = true; attach(backup());
  }
  function attach(ws) {
    if (over) { try { ws.close(1000); } catch { /* closed */ } return; }
    qwen = ws;
    ws.addEventListener('message', (e) => { if (ws !== qwen) return; try { on(JSON.parse(e.data)); } catch (err) { log(`voice event: ${err.message}`); } });
    ws.addEventListener('close', (e) => { if (over || ws !== qwen) return; if (!ready) return useBackup(`closed ${e.code}`); log(`voice: Qwen closed ${e.code} ${e.reason}`); end('error', 'The voice service stopped. Try again.'); });
  }

  function on(m) {
    switch (m.type) {
      case 'session.created':
        send({ type: 'session.update', session: {
          modalities: ['text', 'audio'], input_audio_format: 'pcm', output_audio_format: 'pcm', input_audio_transcription: { model: 'qwen3-asr-flash-realtime' },
          audio: { input: { format: { type: 'pcm', sample_rate: 16_000 } }, output: { format: { type: 'pcm', sample_rate: 16_000 } } },
          instructions: talkPrompt({ online: true, devices: state?.devices ?? [], climate: state?.climate }, state?.voice?.word ?? 'Gamma', chat ? history(chat) : []),
          turn_detection: { type: 'semantic_vad', threshold: 0.5, silence_duration_ms: 700 }, tools: [...TOOL_DEFS, END_TOOL], temperature: 0.6 } });
        break;
      case 'session.updated':
        rate = m.session?.audio?.output?.format?.sample_rate ?? 24_000; resample = createResampler(rate); times.rate = rate;
        if (ready) break;
        ready = true; times.ready = Date.now() - t0;
        for (const pcm of waiting) send({ type: 'input_audio_buffer.append', audio: b64(pcm) });
        waiting = [];
        break;
      case 'input_audio_buffer.speech_started':
        heard = true; clearTimeout(timer); toBoard({ t: 'talk', s: 'hear' });
        break;
      case 'input_audio_buffer.speech_cancelled':             // it was only noise
        heard = false; wait(4000, nothingHeard);
        break;
      case 'input_audio_buffer.speech_stopped':
        stopped = Date.now(); toBoard({ t: 'talk', s: 'think' });
        wait(ANSWER_WAIT, () => end('error', 'The answer took too long. Try again.'));
        break;
      case 'conversation.item.input_audio_transcription.completed': {
        const words = String(m.transcript ?? '').trim();
        if (!words) break;
        question = words.slice(0, 1000); mood = 0; spoken.push(question);
        toBoard({ t: 'cap', who: 'you', text: question });
        const quick = ruleMood(question); if (quick) { mood = 1; face(quick); }
        break;
      }
      case 'response.created': active = true; dropping = false; calls = []; break;
      case 'response.audio.delta': {
        if (dropping) break;
        if (!speaking) { speaking = true; clearTimeout(timer); encoder = createEncoder(); resample = createResampler(rate); if (stopped) times.answer = Date.now() - stopped; toBoard({ t: 'talk', s: 'speak' }); }
        const raw = Buffer.from(m.delta, 'base64');
        for (const f of encoder.push(resample(new Int16Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + (raw.length & ~1)))))) toBoard(f);
        break;
      }
      case 'response.audio_transcript.delta': case 'response.text.delta':
        if (!dropping && m.delta) { answer += m.delta; toBoard({ t: 'cap', who: 'gamma', text: m.delta }); }
        break;
      case 'response.function_call_arguments.done': calls.push({ id: m.call_id, name: m.name, args: m.arguments }); break;
      case 'response.done': active = false; void done(); break;
      case 'error':
        log(`voice error: ${JSON.stringify(m.error ?? m).slice(0, 300)}`);
        if (!ready) useBackup(m.error?.message ?? 'error');
        break;
      default:
        // Account problems (no credit, model not allowed) come without a type, and then Qwen hangs up.
        if (!m.type) { const why = `${m.code}: ${m.message}`.slice(0, 300); if (ready) { log(`voice: ${why}`); end('error', 'The voice service refused. Try again.'); } else useBackup(why); }
        break;
    }
  }

  async function done() {
    if (over || dropping) { calls = []; answer = ''; return; }
    if (calls.length) {
      const todo = calls; calls = [];
      wait(ANSWER_WAIT, () => end('error', 'The answer took too long. Try again.'));
      for (const c of todo) {
        let args = {}; try { args = JSON.parse(c.args || '{}'); } catch { /* becomes a tool error */ }
        const at = Date.now(); let result;
        if (c.name === 'end_conversation') { ending = args.sleep ? 'sleep' : 'bye'; face(args.sleep ? 'sleepy' : 'happy'); result = { ok: true }; }
        else {
          if (c.name === 'add_device') for (let i = 0; i < 15 && !question && !over; i++) await new Promise((r) => setTimeout(r, 100));     // the written words can come after the call
          // Once the name was asked for, the next answer counts even when it was written down a little differently from how it was heard.
          const answered = nameAskedAt && spoken.length > nameAskedAt;
          result = await runTools(c.name, args, { board, hub, svc, fetchImpl, ...(answered ? {} : { said: spoken }) });
          if (c.name === 'add_device') nameAskedAt = /name/.test(result?.error ?? '') ? spoken.length : 0;
        }
        svc.trace(board.id, 'tool', String(c.name).slice(0, 40), redactJson({ args, result }), Date.now() - at);
        if (over) return;
        send({ type: 'conversation.item.create', item: { type: 'function_call_output', call_id: c.id, output: JSON.stringify(result) } });
      }
      return send({ type: 'response.create' });
    }
    for (const f of speaking ? encoder.flush() : []) toBoard(f);
    const said = answer.trim(), asked = question; answer = ''; question = '';
    if (said) {
      chatId = svc.addExchange(board.id, chatId, 'board', asked || '(not understood)', said).chat;
      svc.trace(board.id, 'llm', 'qwen-voice', `answer after ${times.answer ?? '?'} ms`, times.answer ?? null);
      if (!mood && !ending) { const quick = ruleMood(said); if (quick) face(quick); else aiMood(asked, said, providers).then((f) => { if (!over && !question) face(f); }).catch(() => {}); }
    }
    speaking = false; stopped = 0;
    toBoard({ t: 'talk', s: 'said' });                        // the board answers "played" when its speaker is done
    wait(90_000, () => end('quiet'));
  }

  void connect();
  wait(FIRST_WAIT + 2000, nothingHeard);

  return {
    board: board.id,
    audio(frame) {
      const pcm = over ? null : decode(frame); if (!pcm) return;
      if (ready) return send({ type: 'input_audio_buffer.append', audio: b64(pcm) });
      if (waitingSize < 160_000) { waiting.push(pcm); waitingSize += pcm.length; }      // up to 10 s while Qwen connects
    },
    played() { if (over) return; if (ending) return end(ending); wait(FOLLOW_UP, () => end('quiet')); },
    interrupt() {                                             // the wake word was said while the board was talking
      if (over) return;
      if (active) send({ type: 'response.cancel' });
      dropping = true; speaking = false; answer = ''; ending = null; wait(FOLLOW_UP, nothingHeard);
    },
    stop() { end('stopped', '', false); },                    // the board already knows
    get over() { return over; }, times,
  };
}

// For the live check: a machine voice gives two orders to a pretend board, through the real Qwen.
export async function talkCheck(ai, key, providers, backup = null, open = null) {
  if (!key && !backup && !open) return { ok: false, error: 'QWEN_API_KEY is not set' };
  const speak = async (text) => {
    const out = await ai.run('@cf/deepgram/aura-1', { text, encoding: 'linear16', container: 'none', sample_rate: 16000 });
    const raw = await new Response(out instanceof Response ? out.body : out).arrayBuffer();
    return new Int16Array(raw.slice(0, raw.byteLength & ~1));
  };
  const used = [], log = [], t = { audio: 0, captions: '', moods: [] };
  const devices = [{ name: 'Arm', type: 'servo', angle: 90, gpio: 13 }];
  const svc = { getState: () => ({ devices, climate: null, voice: { word: 'Gamma' } }), pickChat: () => null, addExchange: (b, c, s, q, a) => { log.push({ heard: q, said: a }); return { chat: 1 }; }, trace() {} };
  const results = []; let heardEnd = 0, sentMs = 0, noticed = null;
  let next, ended = null; const reached = () => new Promise((r) => { next = r; });
  const talk = createTalk({ key, open, backup, board: { id: 'check' }, svc, hub: { isOnline: () => true }, providers, log: (x) => log.push({ note: x }), onEnd: (e) => { ended ??= e.why; next?.(e.why); },
    runTools: async (name, args, ctx) => {
      const refused = name === 'add_device' && (!args.name || !chosenByUser(args.name, ctx.said)); used.push({ name, args, refused });
      return refused ? { error: 'The user has not chosen a name yet. Nothing was created. Ask what the device should be called.' } : { ok: true };
    },
    toBoard: (o) => { if (o instanceof Uint8Array) t.audio += o.length; else if (o.t === 'cap' && o.who === 'gamma') t.captions += o.text; else if (o.t === 'face') t.moods.push(o.f); else if (o.t === 'talk' && o.s === 'think') noticed ??= sentMs; else if (o.t === 'talk' && o.s === 'said') next?.('said'); } });
  try {
    for (const text of ['Set the arm to forty five degrees.', 'Create an L E D on G P I O twelve.', 'Good night, go to sleep.']) {
      const pcm = await speak(text), enc = createEncoder(), done = reached(), full = new Int16Array(pcm.length + 100_000);
      let fan = 0; for (let i = 0; i < full.length; i++) { fan = fan * 0.9 + (Math.random() - 0.5) * 2200; full[i] = Math.max(-32768, Math.min(32767, fan + (pcm[i - 12_000] ?? 0))); }     // in a room with a loud fan
      heardEnd = (12_000 + pcm.length) / 16; sentMs = 0; noticed = null;
      for (const f of enc.push(full)) { if (noticed !== null || talk.over) break; talk.audio(f); sentMs += 64; await new Promise((r) => setTimeout(r, 60)); }
      const why = await Promise.race([done, new Promise((r) => setTimeout(() => r('timeout'), 25_000))]);
      results.push({ text, why, noticed_after_ms: noticed === null ? null : Math.round(noticed - heardEnd), answer_ms: talk.times.answer });
      if (why !== 'said') break;
      talk.played(); if (talk.over) break;
    }
    if (!talk.over) await Promise.race([reached(), new Promise((r) => setTimeout(r, 2000))]);
  } finally { talk.stop(); }
  const servo = used.some((u) => u.name === 'set_servo' && u.args.angle === 45), made = used.some((u) => u.name === 'add_device' && !u.refused);
  return { ok: servo && !made && t.audio > 0 && log.some((x) => x.said), servo, invented_a_name: made, slept: ended === 'sleep', ready_ms: talk.times.ready, refused: talk.times.refused, voice_rate: talk.times.rate, audio_kb: Math.round(t.audio / 1024), moods: t.moods, used, results, log };
}
