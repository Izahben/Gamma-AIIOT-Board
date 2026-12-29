// Plays spoken clips to the real firmware on an emulated ESP32-S3 and checks when the wake word fires.
//   node tools/voice-check.mjs <qemu-system-xtensa> <firmware build folder> <folder from firmware/test/make_audio.py>
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { spawn } from 'node:child_process'; import readline from 'node:readline';
const [qemu, build, audio, word, ...sounds] = process.argv.slice(2);      // optional: another wake word and its sounds
const flash = Buffer.alloc(16 * 1024 * 1024, 0xff), put = (f, at) => fs.readFileSync(f).copy(flash, at);
const app = new URL('../../app/firmware/', import.meta.url);
put(path.join(build, 'bootloader.bin'), 0); put(path.join(build, 'partitions.bin'), 0x8000); put(new URL('boot_app0.bin', app), 0xe000); put(path.join(build, 'firmware.bin'), 0x10000);
put(new URL('../../firmware/models/voice.bin', import.meta.url), 0x810000); put(path.join(audio, 'audio.raw'), 0xc10000);
const clips = JSON.parse(fs.readFileSync(path.join(audio, 'clips.json'))), end = clips.at(-1).to;
const image = path.join(os.tmpdir(), `gamma-voice-${process.pid}.bin`); fs.writeFileSync(image, flash);
const chip = spawn(qemu, ['-nographic', '-machine', 'esp32s3', '-m', '8M', '-global', 'driver=ssi_psram,property=is_octal,value=true', '-drive', `file=${image},if=mtd,format=raw`, '-serial', 'mon:stdio'], { stdio: ['pipe', 'pipe', 'inherit'] });
process.on('exit', () => { chip.kill(); fs.rmSync(image, { force: true }); });
let told = false;
if (word) setTimeout(() => chip.stdin.write(JSON.stringify({ cmd: 'voice', word, sounds, sure: Number(process.env.SURE || 0.06) }) + '\n'), 6000);      // the recording starts again from the beginning
const wakes = [], raw = []; let quietSince = 0;
const finish = () => {
  // The board answers up to half a second after a word, so each answer belongs to the clip that was playing before that.
  clips.forEach((c, i) => { c.a = c.from + 550; c.b = i + 1 < clips.length ? clips[i + 1].from + 550 : Infinity; });
  if (process.env.RAW) for (const c of clips) console.log(`    ${c.text.slice(0, 40).padEnd(42)}${raw.filter((w) => w.ms >= c.a && w.ms < c.b).map((w) => w.text).join(' |')}`);
  let caught = 0, wanted = 0, wrong = 0;
  for (const c of clips) {
    const hits = wakes.filter((w) => w.ms >= c.a && w.ms < c.b);
    if (c.wake) { wanted++; if (hits.length) caught++; else console.log(`  missed   "${c.text}"  ${c.voice}, noise ${c.noise}`); }
    else if (hits.length) { wrong++; console.log(`  mistaken "${c.text}"  ${c.voice}  ${hits[0].text}`); }
  }
  console.log(`caught ${caught} of ${wanted}, mistaken ${wrong} of ${clips.length - wanted}`);
  // The voices come out slightly different on every run: 14 to 17 of 19 caught over seven runs of the same firmware.
  // This limit is for finding a broken wake word, not for judging its quality.
  process.exit(caught >= wanted * 0.6 && wrong <= 4 ? 0 : 1);
};
readline.createInterface({ input: chip.stdout }).on('line', (l) => {
  if (word && !told && /@\{/.test(l)) { told = true; wakes.length = raw.length = 0; return; }
  const m = /WAKE at (\d+) ms, (.*)/.exec(l); if (m) wakes.push({ ms: Number(m[1]), text: m[2] });
  const r = /RAW (\d+)(.*)/.exec(l); if (r) raw.push({ ms: Number(r[1]), text: r[2] });
  if (/Guru|abort\(\)|heard all/.test(l)) { if (!/heard all/.test(l)) { console.log(l); process.exit(1); } setTimeout(finish, 500); }
});
setTimeout(() => { console.log('the board never finished listening'); process.exit(1); }, (end + 240_000) * 2);
