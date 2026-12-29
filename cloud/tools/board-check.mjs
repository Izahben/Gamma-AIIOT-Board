// Runs the real firmware on an emulated ESP32-S3 and connects it to the live Gamma server: address lookup, secure link
// with the board's own certificate list, registration and pairing code.
//   node tools/board-check.mjs <qemu-system-xtensa> <folder with bootloader.bin partitions.bin firmware.bin>
// The firmware must be built with -DGAMMA_NO_RADIO (emulated network card instead of Wi-Fi).
import fs from 'node:fs'; import net from 'node:net'; import os from 'node:os'; import path from 'node:path'; import { spawn } from 'node:child_process';
const [qemu, build, wait = '120'] = process.argv.slice(2);
const flash = Buffer.alloc(16 * 1024 * 1024, 0xff);
const put = (file, at) => fs.readFileSync(file).copy(flash, at);
put(path.join(build, 'bootloader.bin'), 0); put(path.join(build, 'partitions.bin'), 0x8000);
put(new URL('../../app/firmware/boot_app0.bin', import.meta.url), 0xe000); put(path.join(build, 'firmware.bin'), 0x10000);
const image = path.join(os.tmpdir(), `gamma-board-${process.pid}.bin`); fs.writeFileSync(image, flash);

const port = 20000 + Math.floor(Math.random() * 20000);
const chip = spawn(qemu, ['-nographic', '-machine', 'esp32s3', '-m', '8M', '-global', 'driver=ssi_psram,property=is_octal,value=true', '-nic', 'user,model=open_eth',
  '-drive', `file=${image},if=mtd,format=raw`, '-serial', `tcp:127.0.0.1:${port},server,nowait`], { stdio: ['ignore', 'ignore', 'inherit'] });
process.on('exit', () => { chip.kill(); fs.rmSync(image, { force: true }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let io; for (let i = 0; i < 50 && !io; i++) { await sleep(100); io = await new Promise((r) => { const s = net.connect(port, '127.0.0.1', () => r(s)); s.once('error', () => r(null)); }); }
let text = '', info = null, last = '';
io.on('data', (d) => {
  text += d;
  for (let n; (n = text.indexOf('\n')) >= 0; text = text.slice(n + 1)) {
    const line = text.slice(0, n).trim(), at = line.indexOf('@{');
    if (at < 0) { if (line) console.log('  board:', line); continue; }
    try { info = JSON.parse(line.slice(at + 1)); } catch { /* cut-off line */ }
  }
});
let blocked = '', sawFailure = false; const started = Date.now();
while (Date.now() - started < Number(wait) * 1000) {
  io.write('{"cmd":"info"}\n'); await sleep(1000);
  const now = JSON.stringify(info); if (now !== last) { last = now; console.log(((Date.now() - started) / 1000).toFixed(0) + ' s', now?.replace(/"code":"[^"]+"/, '"code":"(received)"')); }
  if (info?.online && info.code && !blocked) {
    console.log('  ok  the real firmware reaches the live server and gets a pairing code');
    blocked = info.server; info = null; io.write('{"cmd":"block"}\n'); await sleep(3000); info = null;      // now its usual address stops answering
  } else if (info?.online && info.code && blocked && info.server !== '192.0.2.1' && sawFailure) {
    console.log(`  ok  with the usual address blocked it goes through ${info.server}`); process.exit(0);
  }
  if (blocked && info?.why) sawFailure = true;
}
console.error('\nThe firmware did not get online'); process.exit(1);
