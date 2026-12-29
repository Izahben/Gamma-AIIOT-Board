// A stand-in for Qwen real-time that follows its protocol. script: list of turns {hears, says, calls: [{name, args}]}.
// A turn starts when it has heard loud sound followed by half a second of quiet, as the real one does.
import { WebSocketServer } from 'ws';
export async function startFakeQwen(script, port = 0, refusal = null) {
  const wss = new WebSocketServer({ port, host: '127.0.0.1' }); await new Promise((r) => wss.once('listening', r));
  const log = { sessions: [], outputs: [], loud: 0, samples: 0, cancels: 0, auth: [] };
  wss.on('connection', (ws, req) => {
    log.auth.push(req.headers.authorization); let turn = 0, speech = 0, quiet = 0, current = null, rate = 16000;
    const send = (type, more = {}) => ws.readyState === 1 && ws.send(JSON.stringify({ type, ...more }));
    const answer = (text) => {
      send('response.created', { response: { id: 'r' + turn } });
      const n = Math.round(rate * Math.min(6, 0.6 + text.length * 0.06)), pcm = Buffer.alloc(n * 2);
      for (let i = 0; i < n; i++) pcm.writeInt16LE(Math.round(Math.sin(i / rate * 2 * Math.PI * 220) * 9000 * (0.5 + 0.5 * Math.sin(i / rate * 25))), i * 2);
      const words = text.split(/(?<= )/); const size = Math.ceil(pcm.length / words.length / 2) * 2;
      words.forEach((w, i) => { send('response.audio_transcript.delta', { delta: w }); send('response.audio.delta', { delta: pcm.subarray(i * size, (i + 1) * size).toString('base64') }); });
      send('response.audio_transcript.done', { transcript: text }); send('response.done', { response: { status: 'completed' } });
    };
    send('session.created', { session: { model: 'fake' } });
    if (refusal) { ws.send(JSON.stringify(refusal)); setTimeout(() => ws.terminate(), 2000); return; }
    ws.on('message', (d) => {
      const m = JSON.parse(d);
      if (m.type === 'session.update') { log.sessions.push(m.session); rate = m.session.audio.output.format.sample_rate; send('session.updated', { session: { audio: { output: { format: { sample_rate: rate } } } } }); }
      else if (m.type === 'input_audio_buffer.append') {
        const b = Buffer.from(m.audio, 'base64'); let peak = 0; for (let i = 0; i < b.length; i += 2) peak = Math.max(peak, Math.abs(b.readInt16LE(i)));
        log.samples += b.length / 2; log.loud = Math.max(log.loud, peak);
        if (peak > 1500) { if (!speech) send('input_audio_buffer.speech_started'); speech += b.length / 2; quiet = 0; } else if (speech) quiet += b.length / 2;
        if (speech > 3000 && quiet > 8000) {
          speech = quiet = 0; current = script[turn++]; if (!current) return;
          send('input_audio_buffer.speech_stopped'); send('input_audio_buffer.committed'); send('conversation.item.input_audio_transcription.completed', { transcript: current.hears });
          if (current.calls) { send('response.created', { response: {} }); current.calls.forEach((c, i) => send('response.function_call_arguments.done', { call_id: 'c' + i, name: c.name, arguments: JSON.stringify(c.args) })); send('response.done', { response: { status: 'completed' } }); }
          else answer(current.says);
        }
      } else if (m.type === 'conversation.item.create') log.outputs.push(JSON.parse(m.item.output));
      else if (m.type === 'response.create') answer(current.says);
      else if (m.type === 'response.cancel') { log.cancels++; send('response.done', { response: { status: 'incomplete' } }); }
    });
  });
  return { url: `ws://127.0.0.1:${wss.address().port}/`, log, close: () => { for (const c of wss.clients) c.terminate(); wss.close(); } };
}
