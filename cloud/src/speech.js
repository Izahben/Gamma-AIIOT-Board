// Speech: turning a recording into text (Workers AI, no key needed), and checking the Qwen voice key.
const STT = '@cf/openai/whisper-large-v3-turbo';
export const MAX_AUDIO = 1_000_000;                        // 30 s of 16 kHz mono WAV
const QWEN_URL = 'https://dashscope-intl.aliyuncs.com/api-ws/v1/realtime?model=qwen3.8-omni-flash-realtime';

const late = (ms, what) => new Promise((_, no) => setTimeout(() => no(new Error(what)), ms));

// names: the user's device names, so that "Beta" is not written as "better".
export async function transcribe(ai, bytes, names = []) {
  const out = await Promise.race([ai.run(STT, {
    audio: Buffer.from(bytes).toString('base64'), task: 'transcribe', language: 'en', vad_filter: true, condition_on_previous_text: false,
    initial_prompt: `A person talks to Gamma, a home assistant: turn on the LED, create a relay on GPIO 12, set the servo to 45 degrees.${names.length ? ` Their devices: ${names.join(', ')}.` : ''}`,
  }), late(25_000, 'timed out')]);
  return String(out?.text ?? '').trim();
}

export const isWav = (b) => b.length > 44 && String.fromCharCode(...b.subarray(0, 4)) === 'RIFF' && String.fromCharCode(...b.subarray(8, 12)) === 'WAVE';

// A machine voice says a command and the speech model must understand it.
export async function speechCheck(ai) {
  const t0 = Date.now();
  try {
    const spoken = await ai.run('@cf/deepgram/aura-1', { text: 'Set the arm to forty five degrees.', encoding: 'linear16', container: 'wav', sample_rate: 16000 });
    const text = await transcribe(ai, new Uint8Array(await new Response(spoken instanceof Response ? spoken.body : spoken).arrayBuffer()), ['Arm', 'Beta']);
    return { ok: /arm/i.test(text) && /45|forty/i.test(text), heard: text.slice(0, 200), ms: Date.now() - t0 };
  } catch (err) { return { ok: false, error: String(err.message).slice(0, 300), ms: Date.now() - t0 }; }
}

// Opens a Qwen real-time session and closes it again. Says whether the key works, never what it is.
export async function qwenCheck(key) {
  if (!key) return { ok: false, error: 'QWEN_API_KEY is not set' };
  const t0 = Date.now();
  try {
    const res = await fetch(QWEN_URL, { headers: { Upgrade: 'websocket', Authorization: `Bearer ${key.trim()}` }, signal: AbortSignal.timeout(10_000) });
    const ws = res.webSocket;
    if (!ws) return { ok: false, error: `Qwen answered HTTP ${res.status}: ${(await res.text()).replaceAll(key.trim(), '(key)').slice(0, 200)}` };
    ws.accept();
    const first = await Promise.race([late(10_000, 'Qwen did not start a session'), new Promise((yes, no) => {
      ws.addEventListener('message', (e) => { try { yes(JSON.parse(e.data)); } catch (err) { no(err); } });
      ws.addEventListener('close', (e) => no(new Error(`Qwen closed the link: ${e.code} ${String(e.reason).slice(0, 200)}`)));
    })]);
    ws.close(1000);
    return first.type === 'session.created' ? { ok: true, model: first.session?.model, ms: Date.now() - t0 } : { ok: false, error: JSON.stringify(first.error ?? first.type).slice(0, 300) };
  } catch (err) { return { ok: false, error: String(err.message).replaceAll(key.trim(), '(key)').slice(0, 300) }; }
}
