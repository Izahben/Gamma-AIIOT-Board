import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { createHash, randomBytes } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { startServer, scripted, text, toolCall, lastRole, sleep, jwt, TOKEN_A, TOKEN_B, TOKEN_LINK } from './helpers.js';
import { SimBoard } from '../tools/sim-board.js';
import { sanitizeBattery } from '../src/boards.js';
import { analyzeBattery, percentFromVolts } from '../src/battery.js';
import { redact } from '../src/redact.js';
import { normalizeWorkersAi } from '../src/providers.js';

const LED = (b) => b.devices.push({ gpio: 12, name: 'Beta', type: 'led', on: false });
const toolResult = (reqs) => JSON.parse(reqs.at(-1).messages.findLast((m) => m.role === 'tool').content);
const chat = (s, id, message, token = TOKEN_A) => s.call('POST', `/v1/boards/${id}/chat`, token, { message });

test('sign-in is required, and must have started with a password', async (t) => {
  const s = await startServer(); t.after(() => s.close());
  assert.equal((await s.call('GET', '/healthz')).status, 200);
  for (const token of [null, 'garbage', jwt('nobody'), TOKEN_LINK]) assert.equal((await s.call('GET', '/v1/boards', token)).status, 401);
  assert.equal((await s.call('GET', '/v1/me', TOKEN_A)).json.email, 'a@example.com');
});

test('someone else’s board looks like one that does not exist', async (t) => {
  const s = await startServer(); t.after(() => s.close());
  const { id, board } = await s.pairedBoard(TOKEN_A, LED);
  for (const [m, p, b] of [['GET', '/state'], ['GET', '/messages'], ['GET', '/traces'], ['POST', '/toggle', { gpio: 12 }], ['POST', '/servo', { gpio: 12, angle: 1 }],
    ['POST', '/devices', { gpio: 13, name: 'Evil', type: 'led' }], ['POST', '/remove', { gpio: 12 }], ['POST', '/pins', { pins: {} }], ['POST', '/chat', { message: 'x' }], ['PATCH', '', { name: 'x' }], ['DELETE', '']]) {
    assert.equal((await s.call(m, `/v1/boards/${id}${p}`, TOKEN_B, b)).status, 404, m + p);
  }
  assert.deepEqual((await s.call('GET', '/v1/boards', TOKEN_B)).json, []);
  assert.equal(board.devices[0].on, false);
  assert.equal((await s.call('GET', '/v1/boards/nope/state', TOKEN_A)).status, 400);
  board.close();
});

test('pairing codes: single use, wrong ones fail, guessing is limited', async (t) => {
  const s = await startServer(); t.after(() => s.close());
  const { board, code, id } = await s.newBoard();
  const claim = (tok, c) => s.call('POST', '/v1/boards/claim', tok, { code: c });
  assert.equal((await claim(TOKEN_A, '0000-0000-0000-0000')).status, 400);
  const ok = await claim(TOKEN_A, code.toLowerCase().replaceAll('-', ' '));
  assert.equal(ok.status, 200); assert.equal(ok.json.online, true); assert.equal(ok.json.id, id);
  await sleep(50); assert.equal(board.paired, true, 'the board is told');
  assert.equal((await claim(TOKEN_B, code)).status, 400);
  let last; for (let i = 0; i < 11; i++) last = await claim(TOKEN_B, '1111-1111-1111-1111');
  assert.equal(last.status, 429);
  board.close();
});

test('pairing codes expire, and a new one replaces the old one', async (t) => {
  const s = await startServer({ bindings: { CODE_TTL_SECONDS: '1' } }); t.after(() => s.close());
  const { board, code } = await s.newBoard();
  await sleep(1100);
  assert.equal((await s.call('POST', '/v1/boards/claim', TOKEN_A, { code })).status, 400);
  const fresh = await board.getCode();
  assert.equal((await s.call('POST', '/v1/boards/claim', TOKEN_A, { code: fresh.code })).status, 200);
  board.close();
});

test('boards must prove who they are', async (t) => {
  const s = await startServer(); t.after(() => s.close());
  const { board, id } = await s.newBoard(); board.close(); await sleep(50);
  await assert.rejects(new SimBoard({ baseUrl: s.base, identity: { id, secret: 'wrong' } }).connect(), /4004/);
  await assert.rejects(new SimBoard({ baseUrl: s.base, identity: { id: '11111111-1111-1111-1111-111111111111', secret: 'x' } }).connect(), /4004/);
});

test('a reconnecting board replaces its old connection', async (t) => {
  const s = await startServer(); t.after(() => s.close());
  const { board, id } = await s.pairedBoard(TOKEN_A, LED);
  const again = new SimBoard({ baseUrl: s.base, identity: board.identity }); LED(again); await again.connect(); await sleep(100);
  assert.equal(board.closed, 4000);
  assert.equal((await s.call('POST', `/v1/boards/${id}/toggle`, TOKEN_A, { gpio: 12 })).json.online, true);
  assert.equal(again.devices[0].on, true); assert.equal(board.devices[0].on, false);
  again.close();
});

test('live updates reach only the owner', async (t) => {
  const s = await startServer(); t.after(() => s.close());
  const { board } = await s.pairedBoard(TOKEN_A, LED);
  const a = await s.appSocket(TOKEN_A), b = await s.appSocket(TOKEN_B), bad = await s.appSocket('forged');
  assert.equal(await bad.closed, 4004);
  board.devices[0].on = true; board.push(); await sleep(150);
  assert.equal(a.events.find((e) => e.t === 'state').state.devices[0].on, true);
  assert.deepEqual(b.events.map((e) => e.t), ['ready']); assert.deepEqual(bad.events, []);
  board.close(); await sleep(150);
  assert.equal(a.events.at(-1).online, false, 'told when the board drops');
  a.ws.close(); b.ws.close();
});

test('unlinking wipes the history and the next owner starts clean', async (t) => {
  const s = await startServer({ ai: { one: () => text('hi') } }); t.after(() => s.close());
  const { id, board } = await s.pairedBoard(TOKEN_A, LED);
  await chat(s, id, 'private');
  assert.equal((await s.call('DELETE', `/v1/boards/${id}`, TOKEN_A)).status, 200);
  assert.equal((await s.call('GET', `/v1/boards/${id}/state`, TOKEN_A)).status, 404);
  await sleep(50); assert.equal(board.paired, false);
  await s.call('POST', '/v1/boards/claim', TOKEN_B, { code: (await board.getCode()).code });
  assert.deepEqual((await s.call('GET', `/v1/boards/${id}/messages`, TOKEN_B)).json, []);
  board.close();
});

test('commands: validation, refusals and offline', async (t) => {
  const s = await startServer(); t.after(() => s.close());
  const { id, board } = await s.pairedBoard(TOKEN_A, LED);
  const post = (p, b) => s.call('POST', `/v1/boards/${id}/${p}`, TOKEN_A, b);
  assert.match((await post('devices', { gpio: 26, name: 'F', type: 'led' })).json.error, /flash/);
  assert.match((await post('devices', { gpio: 4, name: 'F', type: 'led' })).json.error, /used by the board itself/);
  for (const [p, b] of [['devices', { gpio: 99, name: 'x', type: 'led' }], ['devices', { gpio: 13, name: '<b>', type: 'led' }], ['devices', { gpio: 13, name: 'x', type: 'bomb' }],
    ['toggle', { gpio: 12, extra: 1 }], ['toggle', { gpio: '12' }], ['servo', { gpio: 12, angle: 10 }], ['servo', { gpio: 12, angle: 181 }]]) assert.equal((await post(p, b)).status, 400, p + JSON.stringify(b));
  assert.equal((await post('toggle', { gpio: 12 })).json.devices[0].on, true);
  board.close(); await sleep(100);
  const st = await s.call('GET', `/v1/boards/${id}/state`, TOKEN_A);
  assert.equal(st.json.online, false); assert.equal(st.json.devices[0].name, 'Beta');
  assert.equal((await post('toggle', { gpio: 12 })).status, 503);
});

test('a command that arrives late is ignored by the board', async (t) => {
  const s = await startServer(); t.after(() => s.close());
  const { board } = await s.pairedBoard(TOKEN_A, LED);
  board.ws.emit('message', JSON.stringify({ t: 'cmd', id: 9, op: 'toggle', args: { gpio: 12 }, expires: Date.now() - 50 }));
  assert.equal(board.devices[0].on, false); board.close();
});

test('buttons and switches: rule saved, event and new state reach the app', async (t) => {
  const s = await startServer(); t.after(() => s.close());
  const { id, board } = await s.pairedBoard(TOKEN_A, LED);
  const add = (b) => s.call('POST', `/v1/boards/${id}/devices`, TOKEN_A, b);
  assert.match((await add({ gpio: 14, name: 'Door', type: 'button', action: 'toggle', target: 40 })).json.error, /Choose an LED or relay/);
  const ok = await add({ gpio: 14, name: 'Door', type: 'button', action: 'toggle', target: 12 });
  assert.deepEqual(ok.json.devices[1], { gpio: 14, name: 'Door', type: 'button', on: false, action: 'toggle', target: 12 });
  assert.equal((await add({ gpio: 15, name: 'Wall', type: 'switch' })).json.devices[2].action, 'none');
  const a = await s.appSocket(TOKEN_A);
  board.press(14); await sleep(150);
  assert.equal(a.events.find((e) => e.t === 'event').text, 'Door was pressed');
  assert.equal(a.events.findLast((e) => e.t === 'state').state.devices[0].on, true);
  a.ws.close(); board.close();
});

test('pins: saved on the board; clashes explained', async (t) => {
  const s = await startServer(); t.after(() => s.close());
  const { id, board } = await s.pairedBoard(TOKEN_A, LED);
  const pins = (b, tok = TOKEN_A) => s.call('POST', `/v1/boards/${id}/pins`, tok, b);
  const ok = await pins({ pins: { mic_sck: 15, batt_adc: null }, hw: { batteryFitted: false } });
  assert.equal(ok.json.pins.mic_sck, 15); assert.equal(ok.json.pins.batt_adc, null); assert.equal(board.hw.batteryFitted, false);
  assert.match((await pins({ pins: { mic_ws: 40, amp_lrc: 40 } })).json.error, /both/);
  assert.match((await pins({ pins: { mic_ws: 12 } })).json.error, /Beta/);
  assert.match((await pins({ pins: { mic_ws: 27 } })).json.error, /flash/);
  assert.equal((await pins({ pins: { bogus: 3 } })).status, 400);
  assert.equal(board.pins.mic_ws, 5); board.close();
});

test('AI: turns on a light for real, and the key never leaks', async (t) => {
  const s = await startServer({ ai: { one: scripted('set_device', { name: 'Beta', on: true, board_id: 'x' }, 'Beta is on.') } }); t.after(() => s.close());
  const { id, board } = await s.pairedBoard(TOKEN_A, LED); const other = await s.pairedBoard(TOKEN_B, LED);
  const r = await chat(s, id, 'turn on beta');
  assert.equal(r.json.reply, 'Beta is on.'); assert.equal(board.devices[0].on, true); assert.equal(r.json.state.devices[0].on, true);
  assert.equal(other.board.devices[0].on, false, 'another person’s board is untouched');
  assert.ok(!JSON.stringify(r.json).includes('top-secret-key'));
  const hist = (await s.call('GET', `/v1/boards/${id}/messages`, TOKEN_A)).json;
  assert.deepEqual(hist.map((m) => m.role + m.source), ['userapp', 'assistantapp']);
  assert.equal((await s.call('GET', `/v1/boards/${id}/messages?after=${hist[0].id}`, TOKEN_A)).json.length, 1);
  board.close(); other.board.close();
});

test('AI: unknown names are not guessed; bad servo angles never reach the board', async (t) => {
  let n = 0; const calls = [['set_device', { name: 'Be', on: true }], ['set_servo', { name: 'Arm', angle: 45 }], ['set_servo', { name: 'Arm', angle: 400 }]];
  const s = await startServer({ ai: { one: (b) => (lastRole(b) === 'tool' ? text('ok') : toolCall(...calls[n++])) } }); t.after(() => s.close());
  const { id, board } = await s.pairedBoard(TOKEN_A, (b) => { LED(b); b.devices.push({ gpio: 13, name: 'Arm', type: 'servo', on: false, angle: 90 }); });
  await chat(s, id, '1'); assert.equal(board.devices[0].on, false);
  await chat(s, id, '2'); assert.equal(board.devices[1].angle, 45);
  await chat(s, id, '3'); assert.equal(board.devices[1].angle, 45); board.close();
});

test('AI: hops to the next provider on a limit, then comes back', async (t) => {
  const s = await startServer({ ai: { busy: () => ({ status: 429, retryAfter: 1 }), good: () => text('<think>secret</think>hello') } }); t.after(() => s.close());
  const { id, board } = await s.pairedBoard();
  assert.equal((await chat(s, id, 'a')).json.reply, 'hello'); await chat(s, id, 'b'); assert.equal(s.log.busy.length, 1);
  await sleep(1100); await chat(s, id, 'c'); assert.equal(s.log.busy.length, 2); board.close();
});

test('AI: total failure is reported and leaves no half conversation; limits hold', async (t) => {
  const s = await startServer({ ai: { bad: () => ({ status: 500 }) } }); t.after(() => s.close());
  const { id, board } = await s.pairedBoard();
  assert.equal((await chat(s, id, 'a')).status, 503);
  assert.deepEqual((await s.call('GET', `/v1/boards/${id}/messages`, TOKEN_A)).json, []);
  assert.equal((await chat(s, id, '')).status, 400); assert.equal((await chat(s, id, 'x'.repeat(1001))).status, 400);
  let last; for (let i = 0; i < 20; i++) last = await chat(s, id, 'x'); assert.equal(last.status, 429); board.close();
});

test('speech from the board: tools work mid-answer and the phone sees it', async (t) => {
  const s = await startServer({ ai: { one: scripted('set_device', { name: 'Beta', on: true }, 'Done.') } }); t.after(() => s.close());
  const { id, board } = await s.pairedBoard(TOKEN_A, LED); const a = await s.appSocket(TOKEN_A);
  const r = await board.say('turn on beta'); assert.equal(r.text, 'Done.'); assert.equal(board.devices[0].on, true);
  await sleep(100); assert.deepEqual(a.events.filter((e) => e.t === 'message').map((e) => e.message.source), ['board', 'board']);
  const lone = await s.newBoard(); assert.equal((await lone.board.say('hi')).error, 'not_paired');
  a.ws.close(); board.close(); lone.board.close();
});

test('AI tools: weather and an unconnected battery pin', async (t) => {
  let tool = ['get_weather', { location: 'Washington, District of Columbia, United States' }];
  const s = await startServer({ ai: { one: (b) => (lastRole(b) === 'tool' ? text('ok') : toolCall(...tool)) } }); t.after(() => s.close());
  const { id, board } = await s.pairedBoard(TOKEN_A, (b) => { b.battery = { fitted: true, ratio: 2, samplesMv: [2, 1, 3], probe: { upMv: 3100, downMv: 20 } }; });
  await chat(s, id, 'weather'); assert.match(JSON.stringify(toolResult(s.log.one)), /Washington/);
  tool = ['get_battery', {}]; await chat(s, id, 'battery'); const b = toolResult(s.log.one); assert.equal(b.status, 'floating'); assert.equal(b.percent, undefined); board.close();
});

test('app access from the Android origin only', async (t) => {
  const s = await startServer(); t.after(() => s.close());
  const get = (o) => fetch(s.base + '/v1/me', { headers: { Origin: o } }).then((r) => r.headers.get('access-control-allow-origin'));
  assert.equal(await get('https://appassets.androidplatform.net'), 'https://appassets.androidplatform.net');
  assert.equal(await get('https://evil.example'), null);
});

test('battery maths, log redaction and Workers AI answer formats', () => {
  assert.equal(percentFromVolts(4.2), 100); assert.equal(percentFromVolts(3), 0);
  const st = (samplesMv, probe) => analyzeBattery({ ratio: 2, samplesMv, probe }).status;
  assert.equal(st([1900, 1902, 1898]), 'ok'); assert.equal(st([200, 1400, 900, 1700]), 'unstable'); assert.equal(st([5, 4, 6]), 'no_battery'); assert.equal(st([1100, 1100, 1100]), 'too_low'); assert.equal(st([2800, 2800, 2800]), 'too_high'); assert.equal(st(['a']), 'invalid');
  assert.ok(!redact('mail me@site.com sk-abcdefghijklmnopqrst').match(/me@site|sk-abc/));
  assert.equal(normalizeWorkersAi({ choices: [{ message: { content: 'a' } }] }).content, 'a');
  assert.equal(normalizeWorkersAi({ response: '', tool_calls: [{ name: 'f', arguments: { x: 1 } }] }).tool_calls[0].function.arguments, '{"x":1}');
  assert.equal(normalizeWorkersAi({}), null);
});

test('AI check: reports which models use the tools correctly, and is limited', async (t) => {
  const good = (b) => { const servo = /arm/i.test(b.messages[1].content); return lastRole(b) === 'tool' ? text(servo ? 'Moved to 45.' : 'It is 28.4 degrees.') : servo ? toolCall('set_servo', { name: 'Arm', angle: 45 }) : toolCall('get_temperature', {}); };
  const s = await startServer({ ai: { good, chatty: () => text('About 25 degrees!'), down: () => ({ status: 500 }) } }); t.after(() => s.close());
  const r = await s.call('GET', '/v1/ai-check');
  assert.deepEqual(r.json.models.map((m) => m.ok), [true, false, false]);
  assert.ok(!JSON.stringify(r.json).includes('top-secret-key'));
  for (let i = 0; i < 9; i++) await s.call('GET', '/v1/ai-check');
  assert.equal((await s.call('GET', '/v1/ai-check')).status, 429);
});

test('temperature sensor: set up, read live by the AI, and never invented', async (t) => {
  const s = await startServer({ ai: { one: scripted('get_temperature', {}, 'ok') } }); t.after(() => s.close());
  const { id, board } = await s.pairedBoard(TOKEN_A, LED);
  const post = (p, b, tok = TOKEN_A) => s.call('POST', `/v1/boards/${id}/${p}`, tok, b);
  await chat(s, id, 'temperature?'); assert.match(toolResult(s.log.one).error, /No temperature sensor/);
  const plugged = board.plugged; board.plugged = null;
  assert.match((await post('sensor', { name: 'Room' })).json.error, /No BMP280 or BME280 answered/);
  board.plugged = plugged;
  assert.equal((await post('sensor', { name: 'Room' }, TOKEN_B)).status, 404);
  assert.equal((await post('sensor', { name: 'Room', sda: 17 })).status, 400);
  assert.match((await post('sensor', { name: 'beta' })).json.error, /already used/);
  assert.match((await post('sensor', { name: 'Room', sda: 12, scl: 17 })).json.error, /Beta/);
  const ok = await post('sensor', { name: 'Room', sda: 17, scl: 18 });
  assert.deepEqual(ok.json.climate, { name: 'Room', ok: true, chip: 'BME280', tempC: 28.4, humidity: 61, pressure: 1008.2 });
  assert.match((await post('devices', { gpio: 17, name: 'X', type: 'led' })).json.error, /used by the board itself/);
  assert.match((await post('devices', { gpio: 21, name: 'room', type: 'led' })).json.error, /already used/);

  board.plugged = { chip: 'BMP280', tempC: 31.5, pressure: 1007 };          // changed since the last state: the AI must get this one
  await chat(s, id, 'temperature?');
  const r = toolResult(s.log.one); assert.equal(r.temperature_c, 31.5); assert.equal(r.temperature_f, 88.7); assert.match(r.humidity_percent, /does not measure/);
  board.plugged = null; await chat(s, id, 'temperature?');
  assert.match(toolResult(s.log.one).error, /not answering/); assert.ok(!/\d\d\.\d/.test(JSON.stringify(toolResult(s.log.one))));
  assert.equal((await post('sensor/remove', {})).json.climate, null); board.close();
});

test('board status: the AI sees the real setup', async (t) => {
  const s = await startServer({ ai: { one: scripted('get_board_status', {}, 'ok') } }); t.after(() => s.close());
  const { id, board } = await s.pairedBoard(TOKEN_A, (b) => { LED(b); b.devices.push({ gpio: 14, name: 'Door', type: 'button', on: false, action: 'toggle', target: 12 }); });
  await chat(s, id, 'is everything ok?'); const r = toolResult(s.log.one);
  assert.equal(r.online, true); assert.equal(r.hardware_pins.oled_sda, 10); assert.equal(r.devices[1].controls, 'Beta'); assert.equal(r.temperature_sensor, 'none set up');
  assert.ok(!/ssid|192\.168/.test(JSON.stringify(r)), 'network name and address are not sent to the AI'); board.close();
});

const wav = (n) => { const b = Buffer.alloc(44 + n); b.write('RIFF', 0); b.write('WAVE', 8); return b; };
test('voice page: a recording becomes text, for the owner only', async (t) => {
  const s = await startServer({ hears: '(hint)' }); t.after(() => s.close());
  const { id, board } = await s.pairedBoard(TOKEN_A, LED);
  const send = (body, tok = TOKEN_A) => fetch(`${s.base}/v1/boards/${id}/transcribe`, { method: 'POST', headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'audio/wav' }, body }).then(async (r) => ({ status: r.status, json: await r.json() }));
  const ok = await send(wav(3200)); assert.equal(ok.status, 200); assert.match(ok.json.text, /Beta/, 'the model is told the device names'); assert.match(ok.json.text, / 4328$/);
  assert.equal((await send(wav(3200), TOKEN_B)).status, 404); assert.equal((await send(Buffer.from('not audio at all'.repeat(9)))).status, 400);
  assert.equal((await send(wav(1_100_000))).status, 413);
  for (let i = 0; i < 14; i++) await send(wav(100));
  assert.equal((await send(wav(100))).status, 429); board.close();
});

test('board voice settings: saved on the board, checked, and shown', async (t) => {
  const s = await startServer(); t.after(() => s.close());
  const { id, board } = await s.pairedBoard(TOKEN_A);
  const post = (b, tok = TOKEN_A) => s.call('POST', `/v1/boards/${id}/voice`, tok, b);
  assert.deepEqual((await post({ on: true, sensitivity: 3, volume: 20 })).json.voice, { on: true, word: 'Gamma', sensitivity: 3, volume: 20, status: 'listening', level: 40, wakes: 0 });
  for (const b of [{ sensitivity: 4 }, { volume: -1 }, { on: 'yes' }, { other: 1 }]) assert.equal((await post(b)).status, 400);
  assert.equal((await post({ volume: 5 }, TOKEN_B)).status, 404); board.close();
});

test('wake word: any word is turned into sounds and sent to the board', async (t) => {
  const said = { Izzy: '["IH Z IY"]', Bob: 'Sure! ["B AA B"]', Simisola: '["S IY M IY S AO L AA", "S IH M IH S OW L AH"]', Junk: 'no idea', Broken: '["XX YY"]' };
  const s = await startServer({ ai: { one: (b) => text(said[b.messages[1].content]) } }); t.after(() => s.close());
  const { id, board } = await s.pairedBoard(TOKEN_A);
  const post = (word) => s.call('POST', `/v1/boards/${id}/voice`, TOKEN_A, { word });
  const g = await post(' jarvis '); assert.equal(g.json.voice.word, 'jarvis'); assert.deepEqual([board.voice.sounds, board.voice.sure], [['qnRVgS', 'qnVgS'], 0.06]); assert.equal(s.log.one.length, 0, 'known words need no AI');
  await post('Simisola'); assert.deepEqual(board.voice.sounds, ['SmMmSeLn', 'SgMgSbLc']);
  assert.match((await post('Bob')).json.error, /too short/); assert.match((await post('Izzy')).json.error, /too short/);
  assert.match((await post('Junk')).json.error, /Could not work out/); assert.match((await post('Broken')).json.error, /Could not work out/);
  for (const w of ['', 'x', '<b>hi</b>', 'a'.repeat(30), 5]) assert.equal((await post(w)).status, 400);
  assert.equal(board.voice.word, 'Simisola'); board.close();
});

test('chats: separate conversations, history, deleting, and other people stay out', async (t) => {
  const seen = []; const s = await startServer({ ai: { one: (b) => { seen.push(b.messages.filter((m) => m.role !== 'system').map((m) => m.content)); return text('ok ' + b.messages.at(-1).content); } } }); t.after(() => s.close());
  const { id, board } = await s.pairedBoard(TOKEN_A); const at = `/v1/boards/${id}`;
  const say = (message, c, tok = TOKEN_A) => s.call('POST', `${at}/chat`, tok, { message, ...(c === undefined ? {} : { chat: c }) });
  const one = (await say('First question', 'new')).json.chat; const two = (await say('Second ' + 'x'.repeat(80), 'new')).json.chat; assert.notEqual(one, two);
  await say('More about the first', one); assert.deepEqual(seen.at(-1), ['First question', 'ok First question', 'More about the first'], 'the AI sees only this chat');
  let list = (await s.call('GET', `${at}/chats`, TOKEN_A)).json; assert.deepEqual(list.map((c) => c.id), [one, two]); assert.equal(list[0].title, 'First question'); assert.equal(list[1].title.length, 48);
  assert.deepEqual((await s.call('GET', `${at}/messages?chat=${two}`, TOKEN_A)).json.map((m) => m.role), ['user', 'assistant']);
  assert.equal((await s.call('GET', `${at}/messages`, TOKEN_A)).json.length, 6, 'older apps still see everything');
  assert.equal((await say('hello from the app without a chat')).json.chat, one, 'goes on in the chat in use');
  await board.say('spoken'); assert.equal((await s.call('GET', `${at}/messages?chat=${one}`, TOKEN_A)).json.at(-1).source, 'board');
  for (const [m, p, b] of [['GET', '/chats'], ['GET', `/messages?chat=${one}`], ['POST', '/chats/delete', { chat: one }], ['POST', '/chat', { message: 'x', chat: one }]]) assert.equal((await s.call(m, at + p, TOKEN_B, b)).status, 404);
  const other = await s.pairedBoard(TOKEN_B); // the owner of another board cannot reach a chat through their own board
  assert.equal((await s.call('GET', `/v1/boards/${other.id}/messages?chat=${one}`, TOKEN_B)).status, 404);
  assert.equal((await s.call('POST', `/v1/boards/${other.id}/chats/delete`, TOKEN_B, { chat: one })).status, 404);
  assert.equal((await s.call('POST', `/v1/boards/${other.id}/chat`, TOKEN_B, { message: 'x', chat: one })).status, 404);
  for (const c of [0, -1, 'x', 1.5, null]) assert.equal((await say('x', c)).status, 400);
  assert.equal((await s.call('POST', `${at}/chats/delete`, TOKEN_A, { chat: one })).status, 200); assert.equal((await say('x', one)).status, 404);
  list = (await s.call('GET', `${at}/chats`, TOKEN_A)).json; assert.deepEqual(list.map((c) => c.id), [two]); board.close(); other.board.close();
});

test('battery level in the board state: trusted readings only', () => {
  const b = (x) => sanitizeBattery(x);
  assert.deepEqual(b({ status: 'ok', volts: 3.92, percent: 66 }), { status: 'ok', volts: 3.92, percent: 66 }); assert.deepEqual(b({ status: 'floating', volts: 1.2, percent: 50 }), { status: 'floating', volts: 1.2 });
  for (const x of [null, undefined, {}, { status: 'ok' }, { status: 'ok', percent: 101 }, { status: '<b>', percent: 5 }]) assert.equal(b(x), null);
});

test('unlink and link again without a restart: a new code, and the devices are there at once', async (t) => {
  const s = await startServer(); t.after(() => s.close());
  const { id, board } = await s.pairedBoard(TOKEN_A, (b) => { b.devices.push({ gpio: 12, name: 'Beta', type: 'led', on: false }); });
  assert.equal((await s.call('DELETE', `/v1/boards/${id}`, TOKEN_A)).status, 200); assert.equal((await s.call('GET', `/v1/boards/${id}/state`, TOKEN_A)).status, 404);
  const { code } = await board.getCode(); assert.equal((await s.call('POST', '/v1/boards/claim', TOKEN_B, { code })).status, 200);       // also to another account
  const state = (await s.call('GET', `/v1/boards/${id}/state`, TOKEN_B)).json; assert.equal(state.devices[0].name, 'Beta'); assert.equal(state.battery.percent, 66); board.close();
});

test('update without a cable: the whole file arrives intact, only for the owner; damage and a bad version are reported', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gamma-fw-')); t.after(() => fs.rmSync(dir, { recursive: true })); fs.mkdirSync(`${dir}/firmware`);
  const file = randomBytes(700_001), sha256 = createHash('sha256').update(file).digest('hex'); fs.writeFileSync(`${dir}/firmware/gamma.bin`, file);
  fs.writeFileSync(`${dir}/firmware/manifest.json`, JSON.stringify({ version: 'gamma-9.0.0', notes: ['Better'], parts: [{ file: 'gamma.bin', size: file.length, sha256 }] }));
  const s = await startServer({ appDir: dir }); t.after(() => s.close());
  const { id, board } = await s.pairedBoard(TOKEN_A), at = `/v1/boards/${id}`, old = board.fw, state = async () => (await s.call('GET', `${at}/state`, TOKEN_A)).json, go = () => s.call('POST', `${at}/update`, TOKEN_A, {});
  const until = async (f) => { for (let i = 0; i < 200; i++) { const v = await f(); if (v) return v; await new Promise((r) => setTimeout(r, 30)); } throw new Error('waited too long for ' + f); };
  assert.deepEqual((await s.call('GET', '/v1/firmware', TOKEN_A)).json, { version: 'gamma-9.0.0', size: file.length, notes: ['Better'] });
  assert.equal((await s.call('POST', `${at}/update`, TOKEN_B, {})).status, 404); assert.equal(board.job, undefined);
  board.broken = 'sum'; assert.equal((await go()).status, 200); await until(async () => board.job === null && !(await state()).update); assert.equal(board.fw, old, 'a damaged file is not used');
  board.broken = 'boot'; await go(); await until(async () => (await state()).update?.percent === 100); await until(async () => { const x = await state(); return x.online && !x.update; }); assert.equal((await state()).info.fw, old);
  board.broken = null; await go(); await until(async () => { const x = await state(); return x.online && x.info.fw === 'gamma-9.0.0'; }); assert.equal((await state()).update, null);
  const again = await go(); assert.ok(again.status >= 400 && /already/.test(again.json.error)); board.close();
  await until(async () => !(await state()).online); assert.ok((await go()).status >= 400, 'offline'); assert.equal((await state()).update, null);
});
