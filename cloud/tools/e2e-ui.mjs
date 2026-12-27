// Drives the real app in a real browser against the real backend, with a fake Supabase,
// a scripted AI provider and a simulated board. Run:  node tools/e2e-ui.mjs [screenshot-dir]
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { openDb } from '../src/db.js';
import { buildApp } from '../src/app.js';
import { supabaseVerifier } from '../src/auth.js';
import { SimBoard } from './sim-board.js';

const { chromium } = createRequire(import.meta.url)('playwright');
const here = path.dirname(fileURLToPath(import.meta.url));
const shots = process.argv[2] ? path.resolve(process.argv[2]) : null;
if (shots) fs.mkdirSync(shots, { recursive: true });

// ---- fake Supabase (sign up, sign in, user lookup)
const users = new Map(); const tokens = new Map(); let n = 0;
const sb = http.createServer(async (req, res) => {
  let raw = ''; for await (const c of req) raw += c;
  const body = raw ? JSON.parse(raw) : {};
  const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' }); res.end(JSON.stringify(obj)); };
  if (req.method === 'OPTIONS') return send(204, {});
  const session = (u) => { const t = `h.${Buffer.from(JSON.stringify({ n: ++n, amr: [{ method: 'password' }] })).toString('base64url')}.sig`; tokens.set(t, u); return { access_token: t, refresh_token: 'r-' + t, expires_in: 3600, user: u }; };
  if (req.url.startsWith('/auth/v1/signup')) {
    if (users.has(body.email)) return send(400, { msg: 'User already registered' });
    const u = { id: `u-${users.size + 1}`, email: body.email, pw: body.password }; users.set(body.email, u);
    if (body.email.startsWith('confirm')) return send(200, { id: u.id, email: u.email });
    return send(200, session({ id: u.id, email: u.email }));
  }
  if (req.url.startsWith('/auth/v1/token?grant_type=password')) {
    const u = users.get(body.email);
    return u && u.pw === body.password ? send(200, session({ id: u.id, email: u.email })) : send(400, { error_description: 'Invalid login credentials' });
  }
  if (req.url.startsWith('/auth/v1/user')) {
    const u = tokens.get((req.headers.authorization || '').replace('Bearer ', ''));
    return u ? send(200, u) : send(401, { msg: 'bad token' });
  }
  if (req.url.startsWith('/auth/v1/logout')) return send(204, {});
  send(404, {});
}).listen(0, '127.0.0.1');
await new Promise((r) => sb.once('listening', r));
const sbUrl = `http://127.0.0.1:${sb.address().port}`;

// ---- scripted AI: a tool call for "turn on", plain text otherwise
const ai = http.createServer(async (req, res) => {
  let raw = ''; for await (const c of req) raw += c;
  const b = JSON.parse(raw);
  const last = b.messages.at(-1);
  const user = [...b.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
  let message;
  if (last.role === 'tool') message = { role: 'assistant', content: 'Done: Beta is now on.' };
  else if (/turn on/i.test(user)) message = { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'set_device', arguments: JSON.stringify({ name: 'Beta', on: true }) } }] };
  else message = { role: 'assistant', content: 'Hello from Gamma.' };
  res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ choices: [{ message }] }));
}).listen(0, '127.0.0.1');
await new Promise((r) => ai.once('listening', r));

// ---- app copy with test config
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gamma-app-'));
fs.cpSync(path.join(here, '..', '..', 'app'), tmp, { recursive: true });
fs.writeFileSync(path.join(tmp, 'config.json'), JSON.stringify({ projectUrl: sbUrl, publishableKey: 'sb_publishable_test', backendUrl: '' }));

const db = openDb(':memory:');
const config = { providers: [{ name: 'fake', baseUrl: `http://127.0.0.1:${ai.address().port}/v1`, key: 'k', model: 'm' }],
  allowedOrigins: [], webDir: tmp, trustProxy: false };
const server = await buildApp({ config, db, verifyToken: supabaseVerifier({ url: sbUrl, key: 'sb_publishable_test' }) });
await server.listen({ port: 0, host: '127.0.0.1' });
const base = `http://127.0.0.1:${server.server.address().port}`;

const board = new SimBoard({ baseUrl: base });
board.devices.push({ gpio: 12, name: 'Beta', type: 'led', on: false });
const reg = await board.register();
await board.connect();

const browser = await chromium.launch();
const errors = [];
let step = 'start';
const ok = (m) => console.log('  ok  ' + m);
try {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 800 }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  const shot = async (name) => { if (shots) await page.screenshot({ path: path.join(shots, name + '.png') }); };
  const text = (sel) => page.locator(sel).first().innerText();

  step = 'sign up';
  await page.goto(base + '/');
  await page.waitForSelector('#auth-screen:not(.hidden)');
  await shot('01-sign-in');
  await page.click('#tab-signup');
  await page.fill('#auth-email', 'izah@example.com');
  await page.fill('#auth-password', 'short');
  await page.click('#auth-submit');
  assert.match(await text('#auth-status'), /at least 8/);
  await page.fill('#auth-password', 'correct horse battery');
  await page.click('#auth-submit');
  assert.match(await text('#auth-status'), /must match/);
  await page.fill('#auth-email', 'confirm@example.com');
  await page.fill('#auth-confirm', 'correct horse battery');
  await page.click('#auth-submit');
  await page.waitForSelector('#auth-status.good:has-text("Check your email")');
  ok('mismatched passwords refused; email confirmation message stays visible');
  await page.click('#tab-signup');
  await page.fill('#auth-email', 'izah@example.com');
  await page.fill('#auth-password', 'correct horse battery');
  await page.fill('#auth-confirm', 'correct horse battery');
  await page.click('#auth-submit');
  await page.waitForSelector('#shell:not(.hidden)');
  ok('create account lands in the app');

  step = 'home without board';
  await page.waitForSelector('text=Welcome to Gamma');
  assert.ok(await page.locator('#pair-code').isVisible(), 'link form shown on Home');
  assert.ok(await page.locator('a.action:has-text("Ask Gamma")').isVisible());
  assert.ok(await page.locator('a.action:has-text("Configure device")').isVisible());
  await shot('02-home-no-board');
  ok('home offers Link device, Ask Gamma, Configure device');

  step = 'sidebar';
  await page.click('#menu-btn');
  await page.waitForFunction(() => document.getElementById('sidebar').getBoundingClientRect().left >= 0);
  const links = await page.locator('#sidebar a').allInnerTexts();
  assert.equal(links.length, 7);
  await shot('03-sidebar');
  await page.click('#scrim', { position: { x: 380, y: 400 } });
  ok('hamburger opens a 7 item sidebar: ' + links.map((l) => l.replace(/^\S\s*/, '').trim()).join(', '));

  step = 'wrong code';
  await page.fill('#pair-code', '0000-0000-0000-0000');
  await page.click('form button[type=submit]:has-text("Link board")');
  await page.waitForSelector('.status.bad:has-text("invalid")');
  ok('wrong pairing code explained');

  step = 'pairing';
  await page.fill('#pair-code', reg.code);
  await page.click('form button[type=submit]:has-text("Link board")');
  await page.waitForSelector('text=Beta');
  await page.waitForURL(/#things$/);
  await page.waitForFunction(() => document.getElementById('board-dot').classList.contains('live'));
  ok('code from the board links it; Things shows Beta; board shows online');
  await shot('04-things');

  step = 'toggle';
  await page.locator('input[aria-label="Beta"]').click({ force: true });
  await page.waitForFunction(() => true);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(board.devices[0].on, true);
  ok('tapping the switch turned on the real (simulated) board');

  step = 'configure add servo';
  await page.goto(base + '/#configure');
  await page.fill('#dev-name', 'Arm');
  await page.fill('#dev-gpio', '27');
  await page.waitForSelector('.status.bad:has-text("flash")');
  await page.fill('#dev-gpio', '13');
  await page.selectOption('#dev-type', 'servo');
  await page.click('button:has-text("Add device")');
  await page.waitForSelector('.status.good:has-text("Added")');
  assert.equal(board.devices.find((d) => d.name === 'Arm').type, 'servo');
  await shot('05-configure');
  ok('flash pin warned, servo added on the board');

  step = 'pins';
  await page.fill('#pin-mic_ws', '13');
  await page.click('button:has-text("Save pins")');
  await page.waitForSelector('.status.bad:has-text("already used by the device")');
  await page.fill('#pin-mic_ws', '5');
  await page.fill('#pin-mic_sck', '15');
  await page.fill('#pin-batt_adc', '');
  await page.click('button:has-text("Save pins")');
  await page.waitForSelector('.status.good:has-text("Saved")');
  assert.equal(board.pins.mic_sck, 15);
  assert.equal(board.pins.batt_adc, null);
  await page.fill('#pin-mic_ws', '15');
  await page.click('button:has-text("Save pins")');
  await page.waitForSelector('.status.bad:has-text("both")');
  ok('pin map saved; duplicate pin refused with a reason');

  step = 'servo slider';
  await page.goto(base + '/#things');
  await page.waitForSelector('input[type=range]');
  await page.locator('input[type=range]').fill('45');
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(board.devices.find((d) => d.name === 'Arm').angle, 45);
  ok('servo slider moved the real servo to 45°');

  step = 'chat';
  await page.goto(base + '/#ask');
  await page.waitForSelector('#ask-input');
  await page.fill('#ask-input', 'Turn on Beta');
  await page.press('#ask-input', 'Enter');
  await page.waitForSelector('.msg.assistant:has-text("Beta is now on")');
  await shot('06-ask');
  ok('Ask Gamma answered through the AI and acted on the board');

  step = 'board says';
  board.devices[0].on = false;
  const said = await board.say('hello gamma');
  assert.equal(said.ok, true);
  await page.waitForSelector('.msg.user:has-text("Gamma board")');
  await page.waitForSelector('.msg.assistant:has-text("Hello from Gamma")');
  ok('something said to the board appears in the app chat, labelled as from the board');
  await shot('07-ask-synced');

  step = 'reload keeps session';
  await page.reload();
  await page.waitForSelector('#shell:not(.hidden)');
  await page.waitForSelector('.msg.user:has-text("Turn on Beta")');
  ok('reload keeps you signed in and restores chat history');

  step = 'desktop layout';
  await page.setViewportSize({ width: 1200, height: 800 });
  assert.equal(await page.locator('#menu-btn').isVisible(), false);
  assert.ok(await page.locator('#sidebar').isVisible());
  await shot('08-desktop');
  await page.setViewportSize({ width: 390, height: 800 });
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(overflow <= 0, 'no horizontal scroll on phone, overflow ' + overflow);
  ok('desktop shows a permanent sidebar; phone has no sideways scroll');

  step = 'sign out and bad sign in';
  await page.goto(base + '/#account');
  await page.click('button:has-text("Sign out")');
  await page.waitForSelector('#auth-screen:not(.hidden)');
  await page.fill('#auth-email', 'izah@example.com');
  await page.fill('#auth-password', 'wrong password here');
  await page.click('#auth-submit');
  await page.waitForSelector('.status.bad:has-text("Wrong email or password")');
  await page.fill('#auth-password', 'correct horse battery');
  await page.click('#auth-submit');
  await page.waitForSelector('#shell:not(.hidden)');
  ok('sign out, wrong password message, sign back in');

  step = 'offline board';
  board.close(); await new Promise((r) => setTimeout(r, 300));
  await page.goto(base + '/#things');
  await page.waitForSelector('.banner:has-text("offline")');
  assert.ok(await page.locator('input[aria-label="Beta"]').isDisabled());
  await shot('09-offline');
  ok('offline board shows a banner and disables controls');

  const real = errors.filter((e) => !/Failed to load resource.*(40[0-9]|503)/.test(e));
  assert.deepEqual(real, [], 'browser console errors');
  ok('no browser console errors');
  console.log('\nUI end-to-end: all steps passed');
} catch (e) {
  console.error(`\nFAILED at step "${step}":`, e.message);
  if (errors.length) console.error('browser errors:', errors);
  process.exitCode = 1;
} finally {
  await browser.close(); await server.close(); sb.close(); ai.close(); board.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(process.exitCode ?? 0);
}
