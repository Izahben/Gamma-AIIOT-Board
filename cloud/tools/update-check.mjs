// Updates the real firmware on an emulated ESP32-S3 without a cable: a good version, a damaged file, and a version that cannot start.
//   node cloud/tools/update-check.mjs <qemu-system-xtensa> <firmware build folder>
import assert from 'node:assert/strict'; import fs from 'node:fs'; import net from 'node:net'; import os from 'node:os'; import path from 'node:path'; import { createHash } from 'node:crypto'; import { spawn } from 'node:child_process';
import { startServer, TOKEN_A, sleep } from '../test/helpers.js';
const [qemu, build] = process.argv.slice(2), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gamma-update-')), app = new URL('../../app/firmware/', import.meta.url);
const image = fs.readFileSync(path.join(build, 'firmware.bin')), old = /gamma-\d+\.\d+\.\d+/.exec(image.toString('latin1'))[0];

// The same firmware under another number: change the text, then the image's own checksum and hash.
function renamed(digit, entry) {
  const b = Buffer.from(image), version = old.replace(/gamma-\d/, `gamma-${digit}`); let sum = b[b.length - 33];
  for (let i = b.indexOf(old); i >= 0; i = b.indexOf(old, i + 1)) { sum ^= b[i + 6] ^ version.charCodeAt(6); b[i + 6] = version.charCodeAt(6); }
  if (entry) b.writeUInt32LE(entry, 4);
  b[b.length - 33] = sum; createHash('sha256').update(b.subarray(0, -32)).digest().copy(b, b.length - 32);
  return { version, b };
}
fs.mkdirSync(`${dir}/firmware`);
const offer = ({ version, b }, damaged) => { fs.writeFileSync(`${dir}/firmware/gamma.bin`, b); fs.writeFileSync(`${dir}/firmware/manifest.json`, JSON.stringify({ version, parts: [{ file: 'gamma.bin', size: b.length, sha256: damaged ? '0'.repeat(64) : createHash('sha256').update(b).digest('hex') }] })); };

const flash = Buffer.alloc(16 * 1024 * 1024, 0xff), put = (f, at) => fs.readFileSync(f).copy(flash, at);
put(path.join(build, 'bootloader.bin'), 0); put(path.join(build, 'partitions.bin'), 0x8000); put(new URL('boot_app0.bin', app), 0xe000); put(path.join(build, 'firmware.bin'), 0x10000); put(new URL('../../firmware/models/voice.bin', import.meta.url), 0x810000);
fs.writeFileSync(`${dir}/flash.bin`, flash);
offer(renamed(7), true);
const s = await startServer({ port: 8787, appDir: dir }), port = 20000 + Math.floor(Math.random() * 20000);
const chip = spawn(qemu, ['-nographic', '-machine', 'esp32s3', '-m', '8M', '-global', 'driver=ssi_psram,property=is_octal,value=true', '-nic', 'user,model=open_eth', '-drive', `file=${dir}/flash.bin,if=mtd,format=raw`, '-serial', `tcp:127.0.0.1:${port},server,nowait`, '-monitor', `tcp:127.0.0.1:${port + 1},server,nowait`], { stdio: 'ignore' });
process.on('exit', () => { chip.kill(); fs.rmSync(dir, { recursive: true, force: true }); });
let io; for (let i = 0; i < 50 && !io; i++) { await sleep(100); io = await new Promise((r) => { const c = net.connect(port, '127.0.0.1', () => r(c)); c.once('error', () => r(null)); }); }
let buf = '', info = null; const lines = [], ask = (o) => io.write(JSON.stringify(o) + '\n');
io.on('data', (d) => { buf += d; for (let n; (n = buf.indexOf('\n')) >= 0; buf = buf.slice(n + 1)) { const l = buf.slice(0, n).trim(), at = l.indexOf('@{'); if (at >= 0) { try { const m = JSON.parse(l.slice(at + 1)); if (m.re === 'info') info = m; } catch { /* cut off */ } } else if (l) lines.push(l); } });
const until = async (what, f, ms = 90_000) => { for (const t = Date.now(); Date.now() - t < ms; await sleep(250)) { const v = await f(); if (v) return v; } throw new Error(`never happened: ${what}\n${lines.slice(-25).join('\n')}`); };
const ok = (t) => console.log('  ok ', t);
try {
  await until('the board answers over USB', () => { ask({ cmd: 'info' }); return info; });
  ask({ cmd: 'wifi', ssid: 'x', pass: '', host: '10.0.2.2' }); await sleep(500); ask({ cmd: 'block' }); await until('a pairing code', () => { ask({ cmd: 'info' }); return info?.host === '10.0.2.2' && info.code; });
  const claim = await s.call('POST', '/v1/boards/claim', TOKEN_A, { code: info.code }); assert.equal(claim.status, 200); const at = `/v1/boards/${claim.json.id}`;
  await s.call('POST', `${at}/devices`, TOKEN_A, { gpio: 12, name: 'Beta', type: 'led' });
  const state = async () => (await s.call('GET', `${at}/state`, TOKEN_A)).json, go = async () => { const r = await s.call('POST', `${at}/update`, TOKEN_A, {}); assert.equal(r.status, 200, JSON.stringify(r.json)); }, seen = new Set();
  const over = (want) => until(`the end of the update (${want})`, async () => { const x = await state(); if (x.update) seen.add(x.update.percent); return x.online && !x.update && x.info.fw === want; }, 240_000);
  await go(); await over(old); assert.ok(seen.size > 3, 'progress was shown'); ok('a damaged file is refused and the board goes on');
  await sleep(61_000); const good = renamed(8); offer(good); await sleep(500); let t = Date.now(); await go(); await over(good.version);
  const after = await state(); assert.equal(after.devices[0].name, 'Beta'); ok(`updated over the network from ${old} to ${good.version} in ${Math.round((Date.now() - t) / 1000)} s, still linked, devices kept`);
  await sleep(61_000); offer(renamed(9, 0x3fc88000)); t = Date.now(); await go(); await until('the broken version is started', async () => (await state()).update?.percent === 100, 240_000);
  await until('the crash', () => lines.some((l) => l.startsWith('Guru'))); const m = net.connect(port + 1, '127.0.0.1'); m.write('system_reset\n');      // the chip's watchdog does this; the emulator has none
  await over(good.version); ok('a version that cannot start: the board went back to the one that works');
  console.log('\nThe board can be updated without a cable'); process.exit(0);
} catch (e) { console.error('\nFAILED:', e.message); process.exit(1); }
