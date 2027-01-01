// A whole spoken conversation: the real firmware on an emulated ESP32-S3, the real server code, and a pretend Qwen.
// Somebody says "Gamma", gives two orders and says good night.
//   node cloud/tools/talk-check.mjs <qemu-system-xtensa> <firmware build folder>      (needs pico2wave and sox)
import assert from 'node:assert/strict'; import fs from 'node:fs'; import net from 'node:net'; import os from 'node:os'; import path from 'node:path'; import { execFileSync, spawn } from 'node:child_process';
import { startServer, TOKEN_A, sleep } from '../test/helpers.js'; import { startFakeQwen } from './fake-qwen.mjs';
const [qemu, build] = process.argv.slice(2), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gamma-talk-'));

const say = (t) => { execFileSync('pico2wave', ['-l', 'en-US', '-w', `${dir}/a.wav`, t]); return execFileSync('sox', [`${dir}/a.wav`, '-t', 'raw', '-r', '16000', '-c', '1', '-b', '16', '-e', 'signed', '-', 'gain', '-n', '-6'], { maxBuffer: 1 << 26 }); };
const quiet = (ms) => { const b = Buffer.alloc(ms * 32); for (let i = 0; i < b.length; i += 2) b.writeInt16LE((i * 7919 >> 3) % 21 - 10, i); return b; };
const tape = Buffer.concat([quiet(1500), say('Hey Gamma'), quiet(1800), say('Turn on Beta please'), quiet(2500), say('Create a relay on pin thirteen'), quiet(2500), say('Good night'), quiet(3000)]);
const head = Buffer.alloc(4); head.writeUInt32LE((0x80000000 | tape.length / 2) >>> 0);

const flash = Buffer.alloc(16 * 1024 * 1024, 0xff), put = (f, at) => (Buffer.isBuffer(f) ? f : fs.readFileSync(f)).copy(flash, at), app = new URL('../../app/firmware/', import.meta.url);
put(path.join(build, 'bootloader.bin'), 0); put(path.join(build, 'partitions.bin'), 0x8000); put(new URL('boot_app0.bin', app), 0xe000); put(path.join(build, 'firmware.bin'), 0x10000);
put(new URL('../../firmware/models/voice.bin', import.meta.url), 0x810000); put(Buffer.concat([head, tape]), 0xc10000); fs.writeFileSync(`${dir}/flash.bin`, flash);

const qwen = await startFakeQwen([{ hears: 'Turn on Beta please.', calls: [{ name: 'set_device', args: { name: 'Beta', on: true } }], says: 'Sure, Beta is on now. Enjoy the light!' }, { hears: 'Create a relay on pin 13.', calls: [{ name: 'add_device', args: { gpio: 13, type: 'relay' } }], says: 'What should I call it?' }, { hears: 'Good night.', calls: [{ name: 'end_conversation', args: { sleep: true } }], says: 'Good night. Sleep well.' }]);
const s = await startServer({ port: 8787, bindings: { QWEN_API_KEY: 'k', QWEN_URL: 'https://qwen.test/', QWEN_FAKE: qwen.url } });
const port = 20000 + Math.floor(Math.random() * 20000);
const chip = spawn(qemu, ['-nographic', '-machine', 'esp32s3', '-m', '8M', '-global', 'driver=ssi_psram,property=is_octal,value=true', '-nic', 'user,model=open_eth', '-drive', `file=${dir}/flash.bin,if=mtd,format=raw`, '-serial', `tcp:127.0.0.1:${port},server,nowait`], { stdio: 'ignore' });
process.on('exit', () => { chip.kill(); fs.rmSync(dir, { recursive: true, force: true }); });
let io; for (let i = 0; i < 50 && !io; i++) { await sleep(100); io = await new Promise((r) => { const c = net.connect(port, '127.0.0.1', () => r(c)); c.once('error', () => r(null)); }); }
let buf = '', info = null; const lines = [], t0 = Date.now(), ask = (o) => io.write(JSON.stringify(o) + '\n');
io.on('data', (d) => { buf += d; for (let n; (n = buf.indexOf('\n')) >= 0; buf = buf.slice(n + 1)) { const l = buf.slice(0, n).trim(), at = l.indexOf('@{'); if (at >= 0) { try { const m = JSON.parse(l.slice(at + 1)); if (m.re === 'info') info = m; } catch { /* cut off */ } } else if (/^(TALK|SERVER|WORD|WAKE|Guru|abort|Backtrace)/.test(l)) { lines.push(l); if (process.env.SHOW) console.log(((Date.now() - t0) / 1000).toFixed(1), l); } } });
const until = async (what, f, ms = 60000) => { for (const t = Date.now(); Date.now() - t < ms; await sleep(100)) { if (lines.some((l) => /^(Guru|abort)/.test(l))) throw new Error('the board crashed: ' + lines.slice(-3).join(' | ')); const v = await f(); if (v) return v; } throw new Error(`never happened: ${what}\n${lines.slice(-25).join('\n')}`); };
const ok = (t) => console.log('  ok ', t);
try {
  await until('the board answers over USB', () => { ask({ cmd: 'info' }); return info?.voice?.status === 'listening'; });
  ask({ cmd: 'wifi', ssid: 'x', pass: '', host: '10.0.2.2' }); await sleep(500); ask({ cmd: 'block' });
  await until('a pairing code', () => { ask({ cmd: 'info' }); return info?.host === '10.0.2.2' && info.code; });
  const claim = await s.call('POST', '/v1/boards/claim', TOKEN_A, { code: info.code }); assert.equal(claim.status, 200); const at = `/v1/boards/${claim.json.id}`;
  assert.equal((await s.call('POST', `${at}/devices`, TOKEN_A, { gpio: 12, name: 'Beta', type: 'led' })).status, 200); ok('board linked over its network');
  let level; for (let i = 0; i < 40 && level?.percent === undefined; i++) { level = (await s.call('GET', `${at}/state`, TOKEN_A)).json.battery; await new Promise((r) => setTimeout(r, 250)); } assert.deepEqual(level, { status: 'ok', volts: 3.92, percent: 66 }); ok('battery level measured by the board reaches the app');
  ask({ cmd: 'tape' });
  await until('the wake word', () => lines.some((l) => l.startsWith('WAKE'))); await until('listening', () => lines.includes('TALK LISTEN')); ok('"Hey Gamma" starts a conversation');
  await until('the first answer', () => lines.filter((l) => l === 'SERVER said').length === 1);
  const shown = () => lines.filter((l) => l.startsWith('WORD')).map((l) => l.split(' ').slice(2).join(' ').trim()).filter(Boolean);
  await until('all words shown', () => shown().join(' ').includes('Enjoy the light!')); assert.equal(shown().join(' '), 'Sure, Beta is on now. Enjoy the light!');
  const places = lines.filter((l) => l.startsWith('WORD')).map((l) => Number(l.split(' ')[1])); assert.ok(places.at(-1) - places[0] > 10, 'words follow the voice: ' + places);
  assert.equal((await s.call('GET', `${at}/state`, TOKEN_A)).json.devices[0].on, true); ok('it switched the LED, spoke, and printed the words in step with the voice');
  await until('the second answer', () => shown().join(' ').includes('What should I call it?')); assert.match(qwen.log.outputs[1].error, /not chosen a name/); ok('follow-up without the wake word; asks for the missing name');
  await until('good night', () => lines.filter((l) => l === 'TALK OFF').length === 1); assert.ok(lines.includes('SERVER end')); assert.ok(shown().join(' ').endsWith('Good night. Sleep well.')); ok('goes to sleep when told');
  assert.ok(qwen.log.loud > 8000, 'speech level ' + qwen.log.loud);
  const chat = (await s.call('GET', `${at}/messages`, TOKEN_A)).json; assert.equal(chat.length, 6); assert.equal(chat[0].source, 'board'); ok('the conversation is in the chat history');
  ask({ cmd: 'wake' }); await until('waking up again', () => lines.at(-1) === 'TALK LISTEN'); await until('nobody speaks', () => lines.includes('SERVER again'), 20000); await until('stops listening', () => lines.at(-1) === 'TALK OFF', 20000); ok('silence: "say it again", then it stops listening');
  info = null; ask({ cmd: 'info' }); await until('still healthy', () => info?.online); console.log('\nThe board can hold a conversation'); process.exit(0);
} catch (e) { console.error('\nFAILED:', e.message); process.exit(1); }
