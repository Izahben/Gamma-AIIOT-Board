import test from 'node:test'; import assert from 'node:assert/strict';
import { startServer, TOKEN_A, TOKEN_B, sleep, text, toolCall, lastRole } from './helpers.js';
import { startFakeQwen } from '../tools/fake-qwen.mjs';
import { createEncoder, createResampler, decode } from '../src/adpcm.js'; import { ruleMood } from '../src/mood.js'; import { createTalk } from '../src/talk.js'; import { translate } from '../src/openrouter-voice.js';

const tone = (ms, amp = 8000, rate = 16000) => Int16Array.from({ length: rate * ms / 1000 }, (_, i) => Math.sin(i / rate * 2 * Math.PI * 300) * amp);
const until = async (f, ms = 6000) => { for (const t = Date.now(); Date.now() - t < ms; await sleep(20)) { const v = f(); if (v) return v; } throw new Error('waited too long for ' + f); };

test('sound codec: a quarter of the size, close to the original, frames stand alone', () => {
  const pcm = tone(500), enc = createEncoder(), frames = [...enc.push(pcm.subarray(0, 3000)), ...enc.push(pcm.subarray(3000)), ...enc.flush()];
  const back = Int16Array.from(frames.flatMap((f) => [...decode(f)])); let err = 0, sig = 0;
  for (let i = 200; i < pcm.length; i++) { err += (back[i] - pcm[i]) ** 2; sig += pcm[i] ** 2; }
  assert.ok(10 * Math.log10(sig / err) > 25, 'signal to noise'); assert.equal(frames[0].length, 516); assert.equal(decode(new Uint8Array(3)), null); assert.equal(decode(new Uint8Array([1, 99, 0, 0, 1])), null);
  assert.equal(Math.round(createResampler(24000)(tone(1000, 8000, 24000)).length / 100), 160);
});

test('mood rules', () => { for (const [t, m] of [['please go to sleep', 'sleepy'], ['I love you', 'love'], ['tell me a joke', 'laughing'], ['thank you so much', 'happy'], ['set the arm to 45', null]]) assert.equal(ruleMood(t), m, t); });

async function setup(t, script, extra = {}) {
  const qwen = await startFakeQwen(script); t.after(() => qwen.close());
  const s = await startServer({ bindings: { QWEN_API_KEY: ' test-key ', QWEN_URL: 'https://qwen.test/', QWEN_FAKE: qwen.url }, ...extra }); t.after(() => s.close());
  const b = await s.pairedBoard(TOKEN_A, (x) => { x.devices.push({ gpio: 12, name: 'Beta', type: 'led', on: false }); });
  const speak = async (ms = 600) => { const e = createEncoder(); for (const f of e.push(Int16Array.from([...tone(ms), ...new Int16Array(16000)]))) b.board.sound(f); };
  return { qwen, s, ...b, speak, log: b.board.talkLog, said: () => b.board.talkLog.filter((x) => x.s === 'said').length };
}

test('spoken conversation: hears, acts on the board, answers with voice, captions and a face, and keeps the words', async (t) => {
  const { qwen, s, id, board, speak, log, said } = await setup(t, [{ hears: 'Turn on Beta, thank you', calls: [{ name: 'set_device', args: { name: 'Beta', on: true } }], says: 'Done, Beta is on.' }, { hears: 'And now?', says: 'It is still on.' }, { hears: 'Go to sleep', calls: [{ name: 'end_conversation', args: { sleep: true } }], says: 'Good night.' }]);
  board.talk('start'); await speak(); await until(() => said() === 1);
  assert.equal(board.devices[0].on, true); assert.equal(qwen.log.auth[0], 'Bearer test-key'); assert.ok(qwen.log.loud > 6000 && qwen.log.loud < 9000, 'sound arrives undamaged');
  assert.deepEqual(log.filter((x) => x.t === 'talk').map((x) => x.s), ['hear', 'think', 'speak', 'said']);
  assert.equal(log.filter((x) => x.t === 'cap' && x.who === 'gamma').map((x) => x.text).join(''), 'Done, Beta is on.'); assert.ok(log.some((x) => x.t === 'face' && x.f === 'happy')); assert.ok(log.filter((x) => x.audio).length > 5);
  const session = qwen.log.sessions[0]; assert.match(session.instructions, /Beta/); assert.ok(session.tools.some((x) => x.function.name === 'add_device')); assert.ok(session.tools.every((x) => Object.values(x.function.parameters.properties).every((p) => p.description)));
  board.talk('played'); await speak(); await until(() => said() === 2); board.talk('played'); await speak(); await until(() => said() === 3);
  board.talk('played'); const end = await until(() => log.find((x) => x.s === 'end')); assert.equal(end.why, 'sleep'); assert.ok(log.some((x) => x.f === 'sleepy'));
  const chats = (await s.call('GET', `/v1/boards/${id}/chats`, TOKEN_A)).json; assert.equal(chats.length, 1);
  const msgs = (await s.call('GET', `/v1/boards/${id}/messages?chat=${chats[0].id}`, TOKEN_A)).json; assert.deepEqual(msgs.map((m) => m.content), ['Turn on Beta, thank you', 'Done, Beta is on.', 'And now?', 'It is still on.', 'Go to sleep', 'Good night.']); assert.ok(msgs.every((m) => m.source === 'board'));
  board.close();
});

test('spoken conversation: interrupting, starting again, and boards that may not talk', async (t) => {
  const { qwen, s, board, speak, log, said } = await setup(t, [{ hears: 'Tell me a story', says: 'Once upon a time there was a long story.' }, { hears: 'Stop, what time is it', says: 'I do not know.' }]);
  board.talk('start'); await speak(); await until(() => said() === 1); board.talk('interrupt'); await speak(); await until(() => said() === 2);
  board.talk('start'); await until(() => qwen.log.sessions.length === 2); await sleep(200); assert.ok(!log.some((x) => x.s === 'end'), 'restarting does not end the new conversation');
  const fresh = await s.newBoard(); fresh.board.talk('start'); assert.match((await until(() => fresh.board.talkLog.find((x) => x.s === 'end'))).text, /Link me/);
  fresh.board.sound(new Uint8Array(516)); board.sound(new Uint8Array(9000)); await sleep(100); assert.equal(fresh.board.closed, undefined); assert.equal(board.closed, undefined); board.close(); fresh.board.close();
});

test('spoken conversation: no key, wrong key, silence', async (t) => {
  const s = await startServer(); t.after(() => s.close()); const a = await s.pairedBoard(TOKEN_A); a.board.talk('start'); assert.match((await until(() => a.board.talkLog.find((x) => x.s === 'end'))).text, /not set up/); a.board.close();
  const z = await startServer({ bindings: { QWEN_API_KEY: 'k', QWEN_URL: 'https://nowhere.test/' } }); t.after(() => z.close()); const c = await z.pairedBoard(TOKEN_A); c.board.talk('start'); assert.match((await until(() => c.board.talkLog.find((x) => x.s === 'end'))).text, /not available/); c.board.close();
  const { board, log } = await setup(t, []); board.talk('start'); assert.match((await until(() => log.find((x) => x.s === 'again'), 14000)).text, /did not catch/); assert.equal((await until(() => log.find((x) => x.s === 'end'), 12000)).why, 'quiet'); board.close();
});

test('the AI sets up devices: asks for the name, never invents one, renames and removes', async (t) => {
  const plan = { 'Create an LED on GPIO 12': toolCall('add_device', { gpio: 12, type: 'led', name: 'LED1' }), 'Kitchen light': toolCall('add_device', { gpio: 12, type: 'led', name: 'Kitchen light' }),
    'Add a relay on 13, you choose the name': toolCall('add_device', { gpio: 13, type: 'relay', name: 'Pump' }), 'Add servo Arm on 12': toolCall('add_device', { gpio: 12, type: 'servo', name: 'Arm' }), 'servo Arm on pin 26': toolCall('add_device', { gpio: 26, type: 'servo', name: 'Arm' }),
    'Put a switch called Wall on 14 that toggles the pump': toolCall('add_device', { gpio: 14, type: 'switch', name: 'Wall', rule: 'toggle', controls: 'pump' }), 'Rename Pump to Fan': toolCall('rename_device', { name: 'Pump', new_name: 'Fan' }), 'Delete Fan': toolCall('remove_device', { name: 'Fan' }) };
  const seen = []; const s = await startServer({ ai: { one: (b) => { if (lastRole(b) === 'tool') { seen.push(JSON.parse(b.messages.at(-1).content)); return text('ok'); } return plan[b.messages.at(-1).content]; } } }); t.after(() => s.close());
  const { id, board } = await s.pairedBoard(TOKEN_A); const say = async (m) => { await s.call('POST', `/v1/boards/${id}/chat`, TOKEN_A, { message: m }); return seen.at(-1); };
  assert.match((await say('Create an LED on GPIO 12')).error, /not chosen a name/); assert.equal(board.devices.length, 0);
  assert.equal((await say('Kitchen light')).ok, true); assert.deepEqual([board.devices[0].name, board.devices[0].gpio], ['Kitchen light', 12]);
  assert.equal((await say('Add a relay on 13, you choose the name')).ok, true); assert.match((await say('Add servo Arm on 12')).error, /already has the led "Kitchen light"/); assert.match((await say('servo Arm on pin 26')).error, /flash/);
  assert.equal((await say('Put a switch called Wall on 14 that toggles the pump')).ok, true); assert.deepEqual([board.devices[2].action, board.devices[2].target], ['toggle', 13]);
  assert.equal((await say('Rename Pump to Fan')).ok, true); assert.equal((await say('Delete Fan')).ok, true); assert.deepEqual(board.devices.map((d) => d.name), ['Kitchen light', 'Wall']); board.close();
});

test('Qwen refuses the account: the backup voice takes over with the same words and tools', async (t) => {
  const refusing = await startFakeQwen([], 0, { code: 'AccessDenied.Unpurchased', message: 'Access to model denied.' }); t.after(() => refusing.close());
  const s = await startServer({ hears: 'Turn on Beta.', ai: { one: (b) => (lastRole(b) === 'tool' ? text('Beta is on. Anything else?') : toolCall('set_device', { name: 'Beta', on: true })) }, bindings: { QWEN_API_KEY: 'k', QWEN_URL: 'https://qwen.test/', QWEN_FAKE: refusing.url } }); t.after(() => s.close());
  const { board, id } = await s.pairedBoard(TOKEN_A, (x) => { x.devices.push({ gpio: 12, name: 'Beta', type: 'led', on: false }); }); const log = board.talkLog;
  const speak = () => { const e = createEncoder(); for (const f of e.push(Int16Array.from([...tone(400, 60), ...tone(700), ...tone(1300, 60)]))) board.sound(f); };
  for (let round = 1; round <= 2; round++) {
    board.talk('start'); speak(); await until(() => log.filter((x) => x.s === 'said').length === round); assert.equal(board.devices[0].on, true); board.devices[0].on = false;
    assert.deepEqual(log.filter((x) => x.t === 'talk').slice(-4).map((x) => x.s), ['hear', 'think', 'speak', 'said']);
  }
  assert.equal(log.filter((x) => x.who === 'gamma').map((x) => x.text).join(''), 'Beta is on. Anything else?'.repeat(2)); assert.ok(log.some((x) => x.audio)); assert.ok(log.some((x) => x.who === 'you' && x.text === 'Turn on Beta.'));
  assert.equal(refusing.log.auth.length, 1, 'does not ask Qwen again right away'); assert.equal((await s.call('GET', `/v1/boards/${id}/messages`, TOKEN_A)).json.length, 4); board.close();
});

test('backup voice: "good night" puts the board to sleep even when the model forgets to', async (t) => {
  const s = await startServer({ hears: 'Good night. Go to sleep.', ai: { one: () => text('Good night.') } }); t.after(() => s.close());
  const { board } = await s.pairedBoard(TOKEN_A); const log = board.talkLog, e = createEncoder();
  board.talk('start'); for (const f of e.push(Int16Array.from([...tone(400, 60), ...tone(700), ...tone(1300, 60)]))) board.sound(f);
  await until(() => log.some((x) => x.s === 'said')); board.talk('played'); await until(() => log.some((x) => x.why === 'sleep')); board.close();
});

test('spoken conversation: a new device waits for a name from the person', async (t) => {
  const add = (name) => [{ name: 'add_device', args: { gpio: 14, type: 'led', name } }];
  const { board, speak, said } = await setup(t, [{ hears: 'Create an LED on GPIO 14', calls: add('LED1'), says: 'What should I call it?' }, { hears: 'Kitchen lite', calls: add('Kitchen light'), says: 'Done.' }]);
  board.talk('start'); await speak(); await until(() => said() === 1); assert.equal(board.devices.length, 1, 'nothing created with a name nobody said');
  board.talk('played'); await speak(); await until(() => said() === 2); assert.equal(board.devices.find((d) => d.gpio === 14)?.name, 'Kitchen light'); board.close();
});

test('OpenRouter voice: its message names are translated and the spoken words are written down before the answer is saved', async () => {
  const sent = [], on = {}, ws = { addEventListener: (t, f) => { on[t] = f; }, send: (d) => sent.push(JSON.parse(d)), close() {} }, from = (m) => on.message({ data: JSON.stringify(m) });
  let heard = 0; const link = translate(ws, async (pcm) => { heard = pcm.length; await sleep(50); return 'Turn on Beta.'; });
  const board = [], saved = [], used = [];
  const svc = { getState: () => ({ devices: [], voice: { word: 'Gamma' } }), pickChat: () => null, addExchange: (b, c, s, q, a) => { saved.push([q, a]); return { chat: 1 }; }, trace() {} };
  const talk = createTalk({ open: async () => link, board: { id: 'x' }, svc, hub: {}, providers: [], toBoard: (o) => board.push(o), runTools: async (name, args) => { used.push([name, args]); return { ok: true }; } });
  await sleep(10); from({ type: 'session.created' }); const s = sent[0].session;
  assert.equal(s.type, 'realtime'); assert.ok(s.tools.every((t) => t.type === 'function' && t.name && !t.function)); assert.equal(s.audio.input.transcription, undefined); assert.equal(s.modalities, undefined);
  from({ type: 'session.updated', session: { audio: { output: { format: { type: 'audio/pcm', rate: 24000 } } } } }); assert.equal(talk.times.rate, 24000);
  const e = createEncoder(); for (const f of e.push(tone(2000))) talk.audio(f); from({ type: 'input_audio_buffer.speech_started' }); for (const f of e.push(tone(1000))) talk.audio(f); from({ type: 'input_audio_buffer.speech_stopped' });
  assert.ok(heard > 20000 && heard < 28000, `only what was said: ${heard}`);
  from({ type: 'response.created' }); from({ type: 'response.function_call_arguments.done', call_id: '1', name: 'set_device', arguments: '{"name":"Beta","on":true}' }); from({ type: 'response.done', response: {} });
  await sleep(100); assert.deepEqual(used, [['set_device', { name: 'Beta', on: true }]]); assert.equal(sent.at(-1).type, 'response.create');
  from({ type: 'response.created' }); from({ type: 'response.output_audio_transcript.delta', delta: 'Beta is on.' }); from({ type: 'response.output_audio.delta', delta: Buffer.from(tone(300, 8000, 24000).buffer).toString('base64') }); from({ type: 'response.done', response: {} });
  await sleep(20); assert.deepEqual(saved, [['Turn on Beta.', 'Beta is on.']]); assert.ok(board.some((x) => x instanceof Uint8Array)); talk.stop();
});

test('backup voice: notices the end of a sentence in a noisy room, and noise alone is not a question', async () => {
  const { createBackupVoice } = await import('../src/backup-voice.js');
  let seed = 1; const hiss = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 1073741824 - 1; };
  const go = async (speech, words) => {                          // syllables of 160 ms with short dips, in hiss as loud as a big fan
    const pcm = Int16Array.from({ length: 16000 * 12 }, (_, i) => hiss() * 1400 + (i > 16000 && i < 16000 * (1 + speech) && i % 3840 < 2560 ? Math.sin(i * 0.2) * 5000 : 0)), seen = [];
    let at = 0; const v = createBackupVoice({ ai: { run: async (m) => (m.includes('whisper') ? { text: words && at / 16000 < 1 + speech ? `${words} ${at}` : words } : new Promise(() => {})) }, providers: [{ name: 'p', run: () => new Promise(() => {}) }] });
    v.addEventListener('message', (e) => { const m = JSON.parse(e.data); if (/speech_|completed/.test(m.type)) seen.push([m.type.split('.').pop(), at / 16000 - 1 - speech]); });
    for (; at < pcm.length; at += 1024) { v.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: Buffer.from(pcm.buffer, at * 2, Math.min(2048, pcm.byteLength - at * 2)).toString('base64') })); await sleep(0); }
    v.close(); return seen;
  };
  const seen = await go(2, 'Turn on the light.'); assert.deepEqual(seen.slice(0, 3).map((x) => x[0]), ['speech_started', 'speech_stopped', 'completed']); assert.ok(seen[1][1] > 0 && seen[1][1] < 1.1, `noticed after ${seen[1][1]} s`);
  assert.ok(!(await go(0, '')).some((x) => x[0] === 'speech_stopped'), 'noise alone');
});
