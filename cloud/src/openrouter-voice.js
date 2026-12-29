// Live voice through OpenRouter. It speaks the newer names of the real-time messages and does not write down what the
// person said, so this translates to and from the Qwen messages that talk.js knows, and adds the written words itself.
import { OR_LIVE } from './openrouter.js';
import { openQwen } from './talk.js';
import { transcribe } from './speech.js';
import { wav } from './backup-voice.js';

const NAMES = { 'response.output_audio.delta': 'response.audio.delta', 'response.output_audio_transcript.delta': 'response.audio_transcript.delta', 'response.output_text.delta': 'response.text.delta' };
const BEFORE = 8_000, MOST = 480_000;                       // half a second from before the first word, at most 30 s

export const openrouterVoice = ({ key, ai, names = [], log = () => {}, url = OR_LIVE }) => async () => translate(await openQwen(key, url), (pcm) => transcribe(ai, wav([pcm]), names), log);

export function translate(ws, hear, log = () => {}) {
  const listeners = { message: [], close: [] }, emit = (m) => { for (const f of listeners.message) f({ data: JSON.stringify(m) }); };
  let sound = [], size = 0, talking = false, words = Promise.resolve();
  const drop = (most) => { while (sound.length > 1 && size - sound[0].length >= most) size -= sound.shift().length; };
  const all = () => { const out = new Int16Array(size); let at = 0; for (const p of sound) { out.set(p, at); at += p.length; } return out; };

  ws.addEventListener('close', (e) => { for (const f of listeners.close) f(e); });
  ws.addEventListener('message', (e) => {
    let m; try { m = JSON.parse(e.data); } catch { return; }
    if (m.type === 'session.updated') { const f = m.session?.audio?.output?.format; return emit({ type: m.type, session: { audio: { output: { format: { sample_rate: f?.rate ?? f?.sample_rate ?? 24_000 } } } } }); }
    if (m.type === 'input_audio_buffer.speech_started') { talking = true; drop(BEFORE); }
    if (m.type === 'input_audio_buffer.speech_stopped' && talking) {
      talking = false; const said = all(); sound = []; size = 0;
      words = Promise.race([hear(said), new Promise((r) => setTimeout(r, 4000))]).then((t) => { if (t) emit({ type: 'conversation.item.input_audio_transcription.completed', transcript: t }); }).catch((err) => log(`words: ${err.message}`));
    }
    if (m.type === 'response.done') return void words.then(() => emit(m));       // the answer is saved together with the question
    emit(NAMES[m.type] ? { ...m, type: NAMES[m.type] } : m);
  });

  return {
    addEventListener: (type, f) => listeners[type]?.push(f),
    close: (code) => ws.close(code),
    send(data) {
      let m = JSON.parse(data);
      if (m.type === 'input_audio_buffer.append') {
        const b = Buffer.from(m.audio, 'base64'), pcm = new Int16Array(b.buffer.slice(b.byteOffset, b.byteOffset + (b.length & ~1)));
        sound.push(pcm); size += pcm.length; drop(talking ? MOST : BEFORE);
      } else if (m.type === 'session.update') {
        m = { type: m.type, session: { type: 'realtime', instructions: m.session.instructions, output_modalities: ['audio'],
          audio: { input: { format: { type: 'audio/pcm', rate: 16_000 }, turn_detection: { type: 'server_vad', silence_duration_ms: 700 } }, output: { format: { type: 'audio/pcm', rate: 24_000 } } },
          tools: m.session.tools.map((t) => ({ type: 'function', ...t.function })), tool_choice: 'auto' } };
      }
      ws.send(JSON.stringify(m));
    },
  };
}
