// Drives the real app in a real browser against the real Worker (in Cloudflare's local runtime), with a fake
// Supabase, a scripted AI and a simulated board.   node tools/e2e-ui.mjs [screenshot-dir]
// With QEMU=<qemu-system-xtensa> and SIM_FIRMWARE=<gamma.bin built with -DGAMMA_NO_RADIO> it also flashes an
// emulated ESP32-S3 through the Firmware page, exactly as the Android app does over USB.
import http from 'node:http'; import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import net from 'node:net';
import crypto from 'node:crypto'; import assert from 'node:assert/strict'; import { spawn } from 'node:child_process';
import { createRequire } from 'node:module'; import { fileURLToPath } from 'node:url'; import { WebSocketServer } from 'ws';
import { startServer, sleep } from '../test/helpers.js';
import { SimBoard } from './sim-board.js';
const { chromium } = createRequire(import.meta.url)('playwright');
const here = path.dirname(fileURLToPath(import.meta.url));
const shots = process.argv[2] && path.resolve(process.argv[2]); if (shots) fs.mkdirSync(shots, { recursive: true });
const { QEMU, SIM_FIRMWARE } = process.env;

// ---- fake Supabase, reached by the browser over http and by the Worker through the test network
const mails = [], wiped = [], resets2 = new Map();
const users = new Map(), tokens = new Map(); let n = 0;
const session = (u) => { const t = `h.${Buffer.from(JSON.stringify({ n: ++n, amr: [{ method: 'password' }] })).toString('base64url')}.sig`; tokens.set(t, u); return { access_token: t, refresh_token: 'r', expires_in: 3600, user: u }; };
const sb = http.createServer(async (req, res) => {
  let raw = ''; for await (const c of req) raw += c; const body = raw ? JSON.parse(raw) : {};
  const send = (code, o) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': '*' }); res.end(code === 204 ? undefined : JSON.stringify(o)); };
  if (req.method === 'OPTIONS') return send(204);
  const bearer = (req.headers.authorization ?? '').slice(7);
  if (req.url.includes('/logout')) { if (req.url.includes('global')) wiped.push(bearer); return send(204); }
  if (req.url.includes('/recover')) { mails.push({ email: body.email, to: new URL(req.url, 'http://x').searchParams.get('redirect_to') }); return send(200, {}); }
  if (req.url.endsWith('/user')) { const who = resets2.get(bearer); if (!who) return send(403, { msg: 'invalid JWT: token is expired' }); if (req.method === 'PUT') users.get(who).pw = body.password; return send(200, { id: users.get(who).id, email: who }); }
  if (req.url.includes('/signup')) { const u = { id: 'u' + users.size, email: body.email }; users.set(body.email, { ...u, pw: body.password }); return send(200, body.email.startsWith('confirm') ? u : session(u)); }
  const u = users.get(body.email); return u && u.pw === body.password ? send(200, session({ id: u.id, email: u.email })) : send(400, { error_description: 'Invalid login credentials' });
}).listen(0, '127.0.0.1'); await new Promise((r) => sb.once('listening', r));
const sbUrl = `http://127.0.0.1:${sb.address().port}`;

// ---- a copy of the app with test settings (and the emulator firmware)
const appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gamma-app-')); fs.cpSync(path.join(here, '..', '..', 'app'), appDir, { recursive: true });
fs.writeFileSync(path.join(appDir, 'config.json'), JSON.stringify({ projectUrl: sbUrl, publishableKey: 'sb_publishable_test', backendUrl: '' }));
if (SIM_FIRMWARE) {
  const data = fs.readFileSync(SIM_FIRMWARE); fs.writeFileSync(path.join(appDir, 'firmware/gamma.bin'), data);
  const mf = JSON.parse(fs.readFileSync(path.join(appDir, 'firmware/manifest.json'))); Object.assign(mf.parts.find((p) => p.file === 'gamma.bin'), { size: data.length, sha256: crypto.createHash('sha256').update(data).digest('hex'), md5: undefined });
  fs.writeFileSync(path.join(appDir, 'firmware/manifest.json'), JSON.stringify(mf));
}
const csp = /Content-Security-Policy: (.*)/.exec(fs.readFileSync(path.join(appDir, '_headers'), 'utf8'))[1].replace(/https:\/\/\S+\.supabase\.co/, sbUrl);

const say = (content) => ({ role: 'assistant', content });
const s = await startServer({ appDir, hears: 'Turn on Beta.', supabase: (req, u, R) => { const user = tokens.get((req.headers.get('authorization') ?? '').slice(7)); return user ? R.json(user) : R.json({}, { status: 401 }); },
  ai: { one: (b) => { const user = b.messages.findLast((m) => m.role === 'user').content; return b.messages.at(-1).role === 'tool' ? say('Done: Beta is now on.') : /turn on/i.test(user)
    ? { role: 'assistant', content: null, tool_calls: [{ id: 'c', type: 'function', function: { name: 'set_device', arguments: '{"name":"Beta","on":true}' } }] } : say('Hello from Gamma.'); } } });

const board = new SimBoard({ baseUrl: s.base }); board.devices.push({ gpio: 12, name: 'Beta', type: 'led', on: false });
await board.register(); await board.connect(); setInterval(() => { try { board.ws.send('ping'); } catch { /* between connections */ } }, 20000).unref(); const { code } = await board.getCode();
const dev = (name) => board.devices.find((d) => d.name === name);
const until = async (f) => { for (let i = 0; i < 100; i++) { if (f()) return; await sleep(50); } throw new Error('condition never became true: ' + f); };

// ---- emulated ESP32-S3 behind a relay the page can reach
let chip, chipSocket, usbSocket; const flashFile = path.join(appDir, '..', `gamma-flash-${process.pid}.bin`);
async function powerChip(download) {
  chipSocket?.destroy(); if (chip) { chip.kill(); await new Promise((r) => chip.once('exit', r)); }
  const port = 20000 + Math.floor(Math.random() * 20000);
  chip = spawn(QEMU, ['-nographic', '-machine', 'esp32s3', '-m', '8M', '-global', 'driver=ssi_psram,property=is_octal,value=true', ...(download ? ['-global', 'driver=esp32s3.gpio,property=strap_mode,value=0x07'] : []), '-drive', `file=${flashFile},if=mtd,format=raw`, '-serial', `tcp:127.0.0.1:${port},server,nowait`], { stdio: 'ignore' });
  for (let i = 0; i < 50; i++) { await sleep(100); chipSocket = net.connect(port, '127.0.0.1'); if (await new Promise((r) => { chipSocket.once('connect', () => r(true)); chipSocket.once('error', () => r(false)); })) break; }
  chipSocket.on('data', (d) => usbSocket?.send(d)); chipSocket.on('error', () => {});
}
const relay = new WebSocketServer({ port: 0, host: '127.0.0.1' });
let resets = 0;
relay.on('connection', (w) => { usbSocket = w; w.on('message', async (d, bin) => { if (bin) chipSocket.write(d); else { resets++; await powerChip(false); } }); });

const browser = await chromium.launch({ args: ['--disable-features=LocalNetworkAccessChecks,LocalNetworkAccessChecksWebSockets', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] }); const errors = []; let step = '';
const ok = (m) => console.log('  ok  ' + m);
try {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 800 }, hasTouch: true });
  if (QEMU) await ctx.addInitScript(({ port }) => {        // what UsbBridge.java provides, backed by the emulator
    const emit = (e) => window.gammaUsbEvent?.(e); let w; let flashed = 0, rts = 0;
    const open = () => new Promise((r) => { if (w?.readyState === 1) return r(); w = new WebSocket(`ws://127.0.0.1:${port}`); w.binaryType = 'arraybuffer'; w.onopen = r;
      w.onmessage = (e) => emit({ type: 'data', b64: btoa(String.fromCharCode(...new Uint8Array(e.data))) }); });
    window.GammaUsb = { list: () => JSON.stringify([{ id: 1, vid: 0x303a, pid: 0x1001 }]), open: () => { open().then(() => emit({ type: 'open' })); },
      write: (b) => { const u = Uint8Array.from(atob(b), (c) => c.charCodeAt(0)); flashed += u.length; w.send(u); return ''; },
      setSignals: (dtr, r) => { if (r === 1) rts = 1; if (r === 0 && rts) { rts = 0; if (flashed > 100000) { flashed = 0; w.send('reset'); } } return ''; }, setBaud: () => '', close: () => {} };
  }, { port: relay.address().port });
  const page = await ctx.newPage();
  await page.route('**/*', async (r) => { const u = new URL(r.request().url()); if (r.request().resourceType() !== 'document' || u.origin !== s.base) return r.continue();
    const res = await r.fetch(); await r.fulfill({ response: res, headers: { ...res.headers(), 'content-security-policy': csp.replace("connect-src 'self'", `connect-src 'self' ws://127.0.0.1:${relay.address().port}`) } }); });
  page.on('pageerror', (e) => errors.push('page: ' + e.message)); page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  const shot = async (name) => { await sleep(150); if (shots) await page.screenshot({ path: path.join(shots, name + '.png'), fullPage: false }); };
  const see = (sel, o) => page.waitForSelector(sel, { timeout: 8000, ...o }); const go = (r) => page.goto(`${s.base}/#${r}`);

  step = 'sign up'; await page.goto(s.base + '/'); await see('#auth-screen:not(.hidden)'); await shot('01-sign-in');
  await page.click('#tab-signup'); await page.fill('#auth-email', 'confirm@example.com'); await page.fill('#auth-password', 'long enough pw'); await page.fill('#auth-confirm', 'different'); await page.click('#auth-submit'); await see('text=must match');
  await page.fill('#auth-confirm', 'long enough pw'); await page.click('#auth-submit'); await see('#auth-status.good:has-text("Check your email")');
  await page.click('#tab-signup'); await page.fill('#auth-email', 'izah@example.com'); await page.fill('#auth-password', 'long enough pw'); await page.fill('#auth-confirm', 'long enough pw'); await page.click('#auth-submit');
  await see('text=Welcome to Gamma'); await shot('02-home'); ok('sign up, including the confirm-your-email message');

  step = 'menu'; await page.click('#menu-btn'); await page.waitForFunction(() => document.getElementById('sidebar').getBoundingClientRect().left >= 0); ok('menu: ' + (await page.locator('#sidebar a').allInnerTexts()).map((x) => x.split('\n').pop().trim()).join(', ')); await shot('03-menu'); await page.keyboard.press('Escape');

  if (QEMU) {
    step = 'flash'; fs.writeFileSync(flashFile, Buffer.alloc(16 * 1024 * 1024, 0xff)); await powerChip(true);
    await go('firmware'); await page.click('button:has-text("Flash the board")'); await see('progress:not(.hidden)', { timeout: 60000 }); await shot('04-flashing');
    await see('.status.good:has-text("installed and running")', { timeout: 300000 }); assert.equal(resets, 1);
    await powerChip(true); await page.click('button:has-text("Flash the board")'); await see('text=Writing the firmware', { timeout: 60000 }); await see('.status.good:has-text("installed and running")', { timeout: 120000 }); assert.equal(resets, 2); assert.ok(!/0x810000/.test((await page.locator('.log').textContent()).split('Detecting').pop()), 'speech files are not written twice'); ok('flashed an ESP32-S3 over its serial port; Gamma booted and answered');
    await page.fill('#wifi-ssid', 'Home'); await page.fill('#wifi-pass', 'short'); await page.click('button:has-text("Connect the board")'); await see('.status.bad:has-text("8 or more")');
    await page.fill('#wifi-pass', 'long enough'); await page.click('button:has-text("Connect the board")'); await see('text=/Joining Home|On Wi-Fi/'); await shot('05-wifi'); ok('Wi-Fi saved on the board over the cable');
    chip.kill();
  } else { step = 'no usb'; await go('firmware'); await see('h1:has-text("Firmware")'); }

  step = 'link'; await go('boards'); await see('#pair-code'); await page.fill('#pair-code', '0000-0000-0000-0000'); await page.click('button:has-text("Link board")'); await see('.status.bad:has-text("invalid")');
  await page.fill('#pair-code', code); await page.click('button:has-text("Link board")'); await see('.board-chip .dot.live'); ok('wrong code refused; code from the board links it');
  step = 'things'; await go('things'); await page.locator('input[aria-label="Beta"]').click({ force: true }); await until(() => dev('Beta').on); await shot('06-things'); ok('switch turned the board’s LED on');
  step = 'configure'; await go('configure'); await see('#dev-name');
  const add = async (name, gpio, type, extra = async () => {}) => { await page.fill('#dev-name', name); await page.fill('#dev-gpio', String(gpio)); await page.selectOption('#dev-type', type); await extra(); await page.click('button:has-text("Add device")'); await until(() => dev(name)); };
  await page.fill('#dev-gpio', '27'); await see('.status.bad:has-text("flash")');
  await add('Arm', 13, 'servo'); await add('Door', 14, 'button', async () => { await page.selectOption('#dev-action', 'toggle'); await page.selectOption('#dev-target', '12'); });
  assert.deepEqual([dev('Door').action, dev('Door').target], ['toggle', 12]); await shot('07-configure'); ok('servo and a button with a rule added');
  await page.fill('#pin-mic_ws', '13'); await page.click('button:has-text("Save pins")'); await see('.status.bad:has-text("already used by the device")'); await page.fill('#pin-mic_ws', '16'); await page.click('button:has-text("Save pins")'); await until(() => board.pins.mic_ws === 16); ok('pins saved; clash explained');
  step = 'temperature'; const plugged = board.plugged; board.plugged = null; await page.fill('#env-name', 'Room'); await page.click('button:has-text("Save sensor")'); await see('.status.bad:has-text("No BMP280 or BME280 answered")');
  board.plugged = plugged; await page.click('button:has-text("Save sensor")'); await see('.toast:has-text("BME280 found: 28.4")'); await page.locator('#env-name').scrollIntoViewIfNeeded(); await shot('10-sensor'); await go('things'); await see('.reading:has-text("28.4 °C")'); await see('text=Humidity 61 %');
  board.plugged = { ...plugged, tempC: 30.1 }; board.push(); await see('.reading:has-text("30.1 °C")'); await shot('11-temperature'); ok('temperature sensor: missing one refused, found one saved, reading updates live');
  step = 'battery'; await see('.board-chip .battery:has-text("66%")'); await shot('23-battery-top'); await go('home'); await see('.hero .battery:has-text("66%")'); await shot('24-battery-home');
  await go('configure'); await see('#bat-now:has-text("Now: 66%, 3.92 V")'); await page.fill('#dev-name', 'typing'); board.level = { status: 'ok', volts: 3.69, percent: 9 }; board.push(); await see('.board-chip .battery.low:has-text("9%")'); assert.equal(await page.inputValue('#dev-name'), 'typing'); await page.fill('#dev-name', '');
  await page.locator('#bat-now').scrollIntoViewIfNeeded(); await shot('25-battery-low'); board.level = { status: 'floating', volts: 1.2 }; board.push(); await see('#bat-now:has-text("Nothing seems to be connected")'); await page.waitForFunction(() => document.getElementById('board-battery').classList.contains('hidden')); board.level = { status: 'ok', volts: 3.92, percent: 66 }; board.push(); ok('battery: shown live, red when low, hidden and explained when nothing is wired');
  step = 'live'; await go('things'); await see('text=RELEASED'); board.press(14); await see('.toast:has-text("Door was pressed")'); await see('text=PRESSED'); assert.equal(dev('Beta').on, false); ok('pressing the real button toggles the LED and shows on the phone');
  await page.locator('input[type=range]').fill('45'); await until(() => dev('Arm').angle === 45); ok('servo to 45°');
  step = 'voice'; dev('Beta').on = false; await go('voice'); await page.click('.talk'); await see('.talk.on'); await sleep(1500); await shot('12-voice'); await page.click('.talk');
  await page.waitForFunction(() => document.getElementById('voice-text').value === 'Turn on Beta.', null, { timeout: 8000 }); assert.equal(dev('Beta').on, false, 'nothing happens before Send');
  await page.fill('#voice-text', 'Turn on Beta'); await page.click('text=Send to Gamma'); await see('#voice-answer:has-text("Beta is now on")'); assert.equal(dev('Beta').on, true); await shot('13-voice-answer');
  await page.selectOption('#bv-sens', '3'); await see('text=Saved on the board.'); assert.equal(board.voice.sensitivity, 3); await page.selectOption('#bv-word', 'Jarvis'); await page.click('text=Save wake word'); await see('text=Listen for "Jarvis"'); assert.equal(board.voice.word, 'Jarvis'); assert.deepEqual(board.voice.sounds, ['qnRVgS', 'qnVgS']); await page.locator('#bv-word').scrollIntoViewIfNeeded(); await shot('14-wake-word'); ok('voice: record, correct the text, send, and the board acts; wake word settings saved');

  step = 'ask'; await go('ask'); await page.fill('#ask-input', 'Turn on Beta'); await page.press('#ask-input', 'Enter'); await see('.msg.assistant:has-text("Beta is now on")'); assert.equal(dev('Beta').on, true);
  await board.say('hello gamma'); await see('.msg.user:has-text("Gamma board")'); await see('text=Hello from Gamma'); await shot('08-ask'); await page.reload(); await see('.msg.user:has-text("Turn on Beta")');
  dev('Beta').on = false; await page.click('#ask-mic'); await see('#ask-mic.on'); await sleep(1200); await shot('15-ask-mic'); await page.click('#ask-mic');
  await page.waitForFunction(() => document.getElementById('ask-input').value === 'Turn on Beta.', null, { timeout: 8000 }); assert.equal(dev('Beta').on, false, 'spoken words wait for Send');
  await page.click('#new-chat'); await see('.empty'); assert.equal(await page.inputValue('#ask-input'), 'Turn on Beta.'); await page.fill('#ask-input', 'hello again'); await page.click('.composer button[type=submit]'); await see('.msg.user:has-text("hello again")'); await page.waitForFunction(() => document.querySelector('.chat-title').textContent === 'hello again' && !document.querySelector('.pending'));
  assert.equal(await page.locator('.msg.user:has-text("Turn on Beta")').count(), 0, 'a new chat starts empty');
  await page.click('.chat-history'); await see('#chat-list.open'); const total = await page.locator('.chat-item').count(); assert.ok(total >= 2); await shot('16-chat-history');
  await page.click('.chat-item:not(.current) .chat-open'); await see('.msg.user:has-text("Turn on Beta")'); assert.equal(await page.isVisible('#chat-list'), false);
  await page.click('.chat-history'); const gone = page.locator('.chat-item:has-text("hello again")'); await gone.locator('.chat-del').click(); await gone.locator('.chat-del:has-text("Delete?")').click(); await gone.waitFor({ state: 'detached' }); assert.equal(await page.locator('.chat-item').count(), total - 1); await page.click('.chat-close');
  await page.setViewportSize({ width: 1200, height: 800 }); await see('#chat-list'); await shot('17-ask-desktop'); await page.setViewportSize({ width: 390, height: 800 });
  await page.click('#ask-mic'); await see('#ask-mic.on'); await go('home'); await sleep(300); await go('ask'); await see('.msg'); ok('Ask Gamma: speak into the message box, new chat, history, delete');
  ok('AI acts on the board; board chat appears on the phone; history survives a reload');
  step = 'layout'; for (const r of ['home', 'ask', 'things', 'configure', 'firmware', 'boards', 'settings', 'account']) { await go(r); await sleep(80); assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), r + ' scrolls sideways'); assert.ok(!/\b(null|undefined|NaN)\b/.test(await page.innerText('#view')), r + ' shows a raw value'); } ok('all pages fit a phone, no stray values');
  await page.setViewportSize({ width: 1200, height: 800 }); await go('things'); assert.equal(await page.isVisible('#menu-btn'), false); await shot('09-desktop'); await page.setViewportSize({ width: 390, height: 800 });
  step = 'pull'; const cdp = await ctx.newCDPSession(page); const touch = (type, x, y) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
  const pull = async (dist, x = 195, y0 = 130, dx = 0) => { await touch('touchStart', x, y0); for (let i = 1; i <= 10; i++) { await touch('touchMove', x + dx * i / 10, y0 + dist * i / 10); await sleep(12); } };
  const asks = []; page.on('request', (r) => { if (r.url().endsWith('/v1/boards')) asks.push(r.url()); }); const asked = async () => { await sleep(150); const c = asks.length; asks.length = 0; return c; };
  await go('things'); await see('text=Beta'); await asked();
  await pull(60); await touch('touchEnd'); assert.equal(await asked(), 0, 'a short pull does nothing'); await pull(200, 60, 130, 260); await touch('touchEnd'); assert.equal(await asked(), 0, 'a sideways swipe does nothing');
  await pull(220); await see('.pull.ready'); await shot('18-pull'); await touch('touchEnd'); await see('.pull.spin'); await sleep(200); await shot('19-pull-spin'); assert.equal(await asked(), 1); await page.waitForFunction(() => document.getElementById('pull').className === 'pull');
  await page.evaluate(() => scrollTo(0, 60)); if (await page.evaluate(() => scrollY)) { await pull(220); await touch('touchEnd'); assert.equal(await asked(), 0, 'scrolling up is not a refresh'); }
  await go('ask'); await see('.msg'); await page.fill('#ask-input', 'half written'); await asked(); await pull(220, 60, 75); await touch('touchEnd'); await sleep(900); assert.equal(await asked(), 1); assert.equal(await page.inputValue('#ask-input'), 'half written'); assert.ok(await page.locator('.msg').count()); await page.fill('#ask-input', '');
  await go('firmware'); await asked(); await pull(220); await touch('touchEnd'); assert.equal(await asked(), 0, 'never on the firmware page'); ok('pull down refreshes; short, sideways and scrolling moves do not; typed text is kept');
  step = 'offline'; await go('things'); board.close(); await see('.banner:has-text("offline")'); assert.ok(await page.locator('input[aria-label="Beta"]').isDisabled()); ok('offline board is shown live');
  step = 'sign out'; await go('account'); await page.click('button:has-text("Sign out")'); await see('#auth-screen:not(.hidden)'); await page.fill('#auth-email', 'izah@example.com'); await page.fill('#auth-password', 'wrong password'); await page.click('#auth-submit'); await see('text=Wrong email or password'); await page.fill('#auth-password', 'long enough pw'); await page.click('#auth-submit'); await see('#shell:not(.hidden)'); ok('sign out and in');
  step = 'update'; await board.connect(); await see('.board-chip .dot.live'); await page.click('#menu-btn'); await see('#update-new'); await sleep(300); await shot('27-menu'); await page.click('.sidebar a[data-route=update]'); await see('text=A new version is ready'); await shot('28-update');
  board.ota = false; board.push(); await see('text=Flash it once more with the USB cable'); assert.ok(await page.isDisabled('button:has-text("Update now")')); board.ota = true; board.push();
  board.restartMs = 1200; board.broken = 'sum'; await page.click('button:has-text("Update now"):enabled'); await see('.status.bad:has-text("damaged")'); board.broken = null;
  await page.click('button:has-text("Update now"):enabled'); await see('text=/Updating: [1-9]/'); await shot('29-updating'); await see('text=Restarting with the new version'); await see('.status.good:has-text("Done. This board now runs version 1.6.0")', 15000); assert.equal(await page.isVisible('button:has-text("Update now")'), false); assert.ok(await page.evaluate(() => document.getElementById('update-new').classList.contains('hidden'))); await shot('30-updated'); ok('update without a cable: offered, progress, damaged download refused, done');
  step = 'unlink'; await go('boards'); await go('boards'); await see('.dot.live'); await see('.stack .battery:has-text("66%")'); await shot('26-boards'); await page.click('button:has-text("Unlink")'); await page.click('button:has-text("Tap again")'); await see('text=No boards linked yet'); assert.equal(await page.isVisible('#board-battery'), false);
  const again = await board.getCode(); assert.notEqual(again.code, code); await page.fill('#pair-code', again.code); await page.click('button:has-text("Link board")'); await see('.board-chip .dot.live'); await see('.board-chip .battery:has-text("66%")'); ok('unlinked board gives a new code and can be linked again');
  step = 'forgot'; await go('account'); await page.click('button:has-text("Sign out")'); await see('#forgot-link'); await page.click('#switch-link'); await see('h1:has-text("Create your account")'); await see('#confirm-field'); await page.click('#switch-link'); await see('h1:has-text("Sign in")'); await shot('20-sign-in');
  await page.click('#forgot-link'); await see('h1:has-text("Forgot your password?")'); assert.equal(await page.isVisible('#auth-password'), false); await page.fill('#auth-email', 'nonsense'); await page.click('#auth-submit'); await see('text=Enter a valid email'); assert.equal(mails.length, 0);
  await page.fill('#auth-email', 'izah@example.com'); await page.click('#auth-submit'); await see('.status.good:has-text("reset link is on its way")'); assert.deepEqual(mails, [{ email: 'izah@example.com', to: s.base + '/' }]); await shot('21-forgot');
  resets2.set('mail-token', 'izah@example.com'); const visit = async (hash) => { await page.goto('about:blank'); await page.goto(`${s.base}/#${hash}`); };
  await visit('error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid+or+has+expired'); await see('.status.bad:has-text("expired or was already used")');
  await visit('access_token=old-token&refresh_token=r&type=recovery'); await see('.status.bad:has-text("This link has expired")'); await see('h1:has-text("Forgot your password?")');
  await visit('access_token=mail-token&refresh_token=r&type=recovery'); await see('h1:has-text("Choose a new password")'); await see('text=For izah@example.com'); assert.ok(!page.url().includes('mail-token'), 'the token leaves the address bar'); assert.ok(!(await page.evaluate(() => JSON.stringify(localStorage))).includes('mail-token')); await shot('22-reset');
  await page.fill('#auth-password', 'brand new pw'); await page.fill('#auth-confirm', 'brand new xx'); await page.click('#auth-submit'); await see('text=must match'); await page.fill('#auth-confirm', 'brand new pw'); await page.click('#auth-submit'); await see('text=Welcome to Gamma'); await see('.toast:has-text("password was changed")'); assert.deepEqual(wiped, ['mail-token'], 'signed out everywhere else');
  await go('account'); await page.click('button:has-text("Sign out")'); await page.fill('#auth-email', 'izah@example.com'); await page.fill('#auth-password', 'long enough pw'); await page.click('#auth-submit'); await see('text=Wrong email or password'); await page.fill('#auth-password', 'brand new pw'); await page.click('#auth-submit'); await see('#shell:not(.hidden)'); ok('forgot password: email asked for, old links refused, new password works and the old one does not');
  assert.deepEqual(errors.filter((e) => !/Failed to load resource/.test(e)), []); ok('no browser errors under the production security policy'); console.log('\nAll steps passed');
} catch (e) { console.error(`\nFAILED at "${step}":`, e.message); console.error(errors); if (shots) { const p = browser.contexts()[0]?.pages()[0]; await p?.screenshot({ path: path.join(shots, 'failure.png') }); console.error('LOG', resets, await p?.locator('.log').textContent({ timeout: 500 }).catch(() => '')); console.error((await p?.innerText('#view').catch(() => ''))?.slice(0, 600)); } process.exitCode = 1; }
finally { chip?.kill(); fs.rmSync(flashFile, { force: true }); fs.rmSync(appDir, { recursive: true, force: true }); await browser.close(); process.exit(process.exitCode ?? 0); }
