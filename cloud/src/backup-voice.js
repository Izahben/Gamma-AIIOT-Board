// Stands in for Qwen real-time when that is not available (no key, no credit, an outage): speech to text, the chat's own
// models, and text to speech, all on Workers AI. It speaks the same messages as Qwen, so talk.js does not notice the difference.
// Slower than Qwen, because each step waits for the one before.
import { createEars } from './ears.js';
import { transcribe } from './speech.js';

const RATE = 16_000;
const VOICE = '@cf/deepgram/aura-1';
const plain = (t) => String(t ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const UNFINISHED = /\b(and|or|but|the|a|an|to|of|for|my|with|if|because|um|uh)[\s.,]*$/i;      // give them a little longer to go on
const PATIENCE = 6000;      // a person is waiting: when a model is slower than this, the next one is asked
// The whole sentence is a goodbye ("Good night. Go to sleep."), not "turn off the lamp and go to sleep".
const GOODBYE = /^(?:[\s.,!]*(?:ok(?:ay)?|thanks|thank you|gamma|now|good ?night|good ?bye|bye|go to sleep))+[\s.,!]*$/i, LEAVING = /night|bye|sleep/i, SLEEP = /night|sleep/i;

export function wav(chunks) {
  const n = chunks.reduce((a, c) => a + c.length, 0), out = new Uint8Array(44 + n * 2), v = new DataView(out.buffer);
  const put = (at, s) => { for (let i = 0; i < s.length; i++) out[at + i] = s.charCodeAt(i); };
  put(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); put(8, 'WAVEfmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, RATE, true); v.setUint32(28, RATE * 2, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true); put(36, 'data'); v.setUint32(40, n * 2, true);
  let at = 44; for (const c of chunks) { out.set(new Uint8Array(c.buffer, c.byteOffset, c.byteLength), at); at += c.byteLength; }
  return out;
}

const resting = new Map();  // models that were slow or failed go to the back of the line for a while

export function createBackupVoice({ ai, providers, names = [], log = () => {} }) {
  const listeners = { message: [], close: [] };
  const emit = (type, more = {}) => { if (!closed) for (const f of listeners.message) f({ data: JSON.stringify({ type, ...more }) }); };
  let closed = false, tools = [], turn = 0, busy = false; const messages = [];
  // The words are worked out while the person is still speaking, so they are ready when the sentence ends. A draft starts at
  // every short pause, and now and then without one: when a draft has no new words, the person is done, whatever the noise.
  const ears = createEars(); let round = 0, pause = null, last = null, drafting = false, draftAt = 0;

  function draft() {
    const mine = round, length = ears.length, began = Date.now(); drafting = true; draftAt = length;
    const d = { length, text: null, ready: null };
    d.ready = transcribe(ai, wav(ears.sound), names).then((t) => { d.text = t; log(`backup voice: heard ${Math.round(length)} ms of sound in ${Date.now() - began} ms`); return t; });
    d.ready.then(() => { if (mine === round) { drafting = false; compare(d); } }, () => { if (mine === round) { drafting = false; if (pause === d) pause = null; } });
    return d;
  }
  function compare(d) {
    if (busy || closed || !ears.talking) return;
    const words = plain(d.text), before = last; if (!before || d.length - before.length >= 1000) last = d;
    if (pause === d && ears.quiet >= patience(d)) return finish(d);
    if (!before || d.length - before.length < 1000 || plain(before.text) !== words) return;
    if (words) return finish(d);
    if (d.length >= 4000) nobody();
  }
  function stopHearing() { round++; pause = last = null; drafting = false; draftAt = 0; ears.reset(); }
  const patience = (d) => (UNFINISHED.test(d.text ?? '') ? 1500 : 650);
  function nobody() { stopHearing(); emit('input_audio_buffer.speech_cancelled'); }        // it was only noise
  function finish(d) { if (d.text !== null && !plain(d.text)) return nobody(); const text = d.text === null ? d.ready : Promise.resolve(d.text); stopHearing(); emit('input_audio_buffer.speech_stopped'); void answer(text); }

  function hear(pcm) {
    if (busy) return;
    if (ears.push(pcm)) emit('input_audio_buffer.speech_started');
    if (!ears.talking) return;
    if (ears.quiet < 64) pause = null;                       // went on speaking: that draft is not the whole sentence
    if (ears.quiet >= 250 && !pause) pause = draft();
    else if (!drafting && !pause && ears.length >= 2500 && ears.length - draftAt >= 1200) draft();
    if (pause && ears.quiet >= (pause.text === null ? 2000 : patience(pause))) return finish(pause);      // without the words yet: compare() goes on when they come
    if (ears.length >= 20_000) finish(draft());
  }

  async function answer(words) {
    const mine = ++turn; busy = true;
    try {
      const text = await words;
      if (mine !== turn || closed) return;
      if (!/[\p{L}\p{N}]/u.test(text)) return await speak('I did not catch that. Please say it again.', mine);
      emit('conversation.item.input_audio_transcription.completed', { transcript: text });
      messages.push({ role: 'user', content: text });
      if (GOODBYE.test(text) && LEAVING.test(text)) {        // some models only say the words and forget to end the conversation
        return use({ content: '', tool_calls: [{ id: `bye${mine}`, type: 'function', function: { name: 'end_conversation', arguments: JSON.stringify({ sleep: SLEEP.test(text) }) } }] });
      }
      await think(mine);
    } catch (err) { log(`backup voice: ${err.message}`); if (mine === turn) await speak('Sorry, something went wrong. Please try again.', mine); }
  }

  function use(message) {
    messages.push({ role: 'assistant', content: message.content ?? '', tool_calls: message.tool_calls });
    emit('response.created', { response: {} });
    for (const c of message.tool_calls) emit('response.function_call_arguments.done', { call_id: c.id, name: c.function?.name, arguments: c.function?.arguments });
    emit('response.done', { response: { status: 'completed' } });         // goes on at response.create
  }

  async function ask(p) {
    let timer; const began = Date.now(), late = new Promise((r) => { timer = setTimeout(() => r({ error: 'too slow' }), PATIENCE); });
    try { const out = await Promise.race([p.run({ messages, tools, temperature: 0.4 }), late]); if (!out.message) resting.set(p.name, Date.now() + 5 * 60_000); log(`backup voice: ${p.name} ${out.message ? 'answered' : out.error} after ${Date.now() - began} ms`); return out.message; } finally { clearTimeout(timer); }
  }

  async function think(mine) {
    let message = null;
    const tired = (p) => ((resting.get(p.name) ?? 0) > Date.now() ? 1 : 0);
    for (const p of [...providers].sort((a, b) => tired(a) - tired(b))) { message = await ask(p); if (message || mine !== turn || closed) break; }
    if (mine !== turn || closed) return;
    if (!message) return speak('I cannot think right now. Please try again in a moment.', mine);
    if (message.tool_calls?.length) return use(message);
    const text = String(message.content ?? '').replace(/<think>[\s\S]*?(<\/think>|$)/g, '').replace(/[*_#`]/g, '').trim() || 'Done.';
    messages.push({ role: 'assistant', content: text }); if (messages.length > 40) messages.splice(1, 2);
    return speak(text, mine);
  }

  async function speak(text, mine) {
    emit('response.created', { response: {} });
    const parts = text.match(/[^.!?]+[.!?]*\s*/g) ?? [text];
    const voices = parts.map((t) => ai.run(VOICE, { text: t.trim(), encoding: 'linear16', container: 'none', sample_rate: RATE })
      .then((r) => new Response(r instanceof Response ? r.body : r).arrayBuffer()).catch((err) => { log(`backup voice: ${err.message}`); return new ArrayBuffer(0); }));
    const began = Date.now();
    for (let i = 0; i < parts.length; i++) {
      const pcm = Buffer.from(await voices[i]); if (!i) log(`backup voice: first sound in ${Date.now() - began} ms`); if (mine !== turn || closed) return;
      const words = parts[i].match(/\s*\S+\s*/g) ?? [parts[i]], size = Math.max(2, Math.ceil(pcm.length / words.length / 2) * 2);
      words.forEach((w, k) => { emit('response.audio_transcript.delta', { delta: w }); const piece = pcm.subarray(k * size, (k + 1) * size); if (piece.length > 1) emit('response.audio.delta', { delta: piece.toString('base64') }); });
    }
    busy = false; emit('response.done', { response: { status: 'completed' } });
  }

  setTimeout(() => emit('session.created', { session: { model: 'backup' } }), 0);
  return {
    addEventListener: (type, f) => listeners[type]?.push(f),
    close() { closed = true; turn++; },
    send(data) {
      const m = JSON.parse(data);
      if (m.type === 'session.update') { messages.unshift({ role: 'system', content: m.session.instructions }); tools = m.session.tools; setTimeout(() => emit('session.updated', { session: { audio: { output: { format: { sample_rate: RATE } } } } }), 0); }
      else if (m.type === 'input_audio_buffer.append') { const b = Buffer.from(m.audio, 'base64'); hear(new Int16Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length))); }
      else if (m.type === 'conversation.item.create') messages.push({ role: 'tool', tool_call_id: m.item.call_id, content: m.item.output });
      else if (m.type === 'response.create') { const mine = turn; think(mine).catch((err) => { log(`backup voice: ${err.message}`); return speak('Sorry, something went wrong.', mine); }); }
      else if (m.type === 'response.cancel') { turn++; busy = false; setTimeout(() => emit('response.done', { response: { status: 'incomplete' } }), 0); }
    },
  };
}
