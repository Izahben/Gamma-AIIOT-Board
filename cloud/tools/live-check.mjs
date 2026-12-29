// Checks the deployed Gamma: pages, sign-in service, security, and a board connecting for real over WSS.
//   node tools/live-check.mjs        (uses the address in app/config.json)
// It leaves one unlinked test board behind, which the server deletes by itself after 30 days.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { SimBoard } from './sim-board.js';

const cfg = JSON.parse(fs.readFileSync(new URL('../../app/config.json', import.meta.url)));
const base = cfg.backendUrl;
const get = (p, o) => fetch(base + p, { ...o, signal: AbortSignal.timeout(20000) });
const ok = (m) => console.log('  ok  ' + m);

// A push also redeploys the site, and for a moment old and new files are served side by side. Wait until all are new.
const local = (p) => fs.readFileSync(new URL('../../app' + p, import.meta.url));
const FILES = ['/', '/app.js', '/app.css', '/site/gamma-board.jpg', '/firmware/manifest.json', ...JSON.parse(local('/firmware/manifest.json')).parts.map((p) => '/firmware/' + p.file)];
const current = async (p) => Buffer.from(await (await get(p)).arrayBuffer()).equals(local(p === '/' ? '/index.html' : p));
let live, waiting = FILES, good = 0;
for (let i = 0; i < 40; i++) {
  live = await get('/config.json').then((r) => r.json()).catch(() => null);
  waiting = [];
  for (const p of FILES) if (!(await current(p).catch(() => false))) waiting.push(p);
  if (!waiting.length && live?.publishableKey === cfg.publishableKey && live?.backendUrl === base) { if (++good === 3) break; } else good = 0;      // three times in a row: servers update one by one
  await new Promise((r) => setTimeout(r, 15000));
}
assert.deepEqual(waiting, [], 'the site still serves other versions of these files');
assert.deepEqual(live, cfg, 'the site does not serve the current app/config.json');
assert.equal((await (await get('/healthz')).json()).ok, true); ok(base + ' is up with the current settings');

const page = await get('/'); assert.match(await page.text(), /<title>Gamma/); assert.match(page.headers.get('content-security-policy') ?? '', /default-src 'self'/); ok('app page served with its security policy');
assert.equal(page.headers.get('x-robots-tag'), null, 'search engines are told to stay away');
const robots = await get('/robots.txt'), map = await get('/sitemap.xml');
assert.equal(robots.status, 200); assert.match(await robots.text(), /Sitemap: /); assert.equal(map.status, 200); assert.match(map.headers.get('content-type'), /xml/); assert.ok((await map.text()).includes(`<loc>${base}/</loc>`)); ok('search engines may read the site, and the sitemap is served');
const manifest = await (await get('/firmware/manifest.json')).json();
for (const p of manifest.parts) assert.equal((await (await get('/firmware/' + p.file)).arrayBuffer()).byteLength, p.size); ok(`firmware ${manifest.version} downloads completely`);
assert.equal((await get('/v1/boards')).status, 401); assert.equal((await get('/v1/boards', { headers: { Authorization: 'Bearer ' + 'x'.repeat(40) } })).status, 401); ok('data is refused without a valid sign-in (so Supabase answered the server)');

const s = await fetch(cfg.projectUrl + '/auth/v1/settings', { headers: { apikey: cfg.publishableKey } });
assert.equal(s.status, 200, 'Supabase refused the publishable key'); const set = await s.json();
assert.equal(set.external.email, true, 'email sign-in is off in Supabase'); ok(`Supabase accepts the key; sign-ups ${set.disable_signup ? 'OFF' : 'on'}; email confirmation ${set.mailer_autoconfirm ? 'off' : 'REQUIRED'}`);

const board = new SimBoard({ baseUrl: base }); await board.register(); const w = await board.connect(); assert.equal(w.paired, false);
const { code } = await board.getCode(); assert.match(code, /^([0-9A-F]{4}-){3}[0-9A-F]{4}$/); board.close(); ok('a board can register, connect and get a pairing code');
await assert.rejects(new SimBoard({ baseUrl: base, identity: { id: board.identity.id, secret: 'wrong' } }).connect()); ok('a board with the wrong secret is refused');
console.log('\nGamma is live'); process.exit(0);
