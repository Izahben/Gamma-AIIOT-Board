// Runs the real Worker in Cloudflare's runtime (workerd) on this machine. Every outgoing request the
// Worker makes (Supabase, AI, weather) is answered here, so tests need no internet and no accounts.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Miniflare, Response as MfResponse, fetch as mfFetch } from 'miniflare';
import WebSocket from 'ws';
import { SimBoard } from '../tools/sim-board.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, '.wrangler', 'test-dist');
execFileSync('npx', ['wrangler', 'deploy', '--dry-run', '--outdir', dist], { cwd: root, stdio: 'pipe', env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } });

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const jwt = (sub, method = 'password') => ['h', Buffer.from(JSON.stringify({ sub, amr: [{ method }] })).toString('base64url'), 'signature'].join('.');
export const TOKEN_A = jwt('user-a'), TOKEN_B = jwt('user-b'), TOKEN_LINK = jwt('user-a', 'otp');
const USERS = { [TOKEN_A]: { id: 'user-a', email: 'a@example.com' }, [TOKEN_B]: { id: 'user-b', email: 'b@example.com' }, [TOKEN_LINK]: { id: 'user-a', email: 'a@example.com' } };

export const toolCall = (name, args) => ({ role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
export const text = (content) => ({ role: 'assistant', content });
export const lastRole = (b) => b.messages.at(-1).role;
export const scripted = (name, args, final) => (b) => (lastRole(b) === 'tool' ? text(final) : toolCall(name, args));

// ai: { providerName: (body) => message | {status, retryAfter} }
export async function startServer({ ai = {}, bindings = {}, supabase, appDir, hears, port } = {}) {
  const log = Object.fromEntries(Object.keys(ai).map((k) => [k, []]));
  const outboundService = async (req) => {
    const u = new URL(req.url);
    if (u.hostname === 'fake.supabase.co') {
      if (supabase) return supabase(req, u, MfResponse);
      const user = USERS[(req.headers.get('authorization') ?? '').slice(7)];
      return user ? MfResponse.json(user) : MfResponse.json({}, { status: 401 });
    }
    if (u.hostname === 'qwen.test') return mfFetch(bindings.QWEN_FAKE.replace('ws:', 'http:'), { headers: { Upgrade: 'websocket', Authorization: req.headers.get('authorization') } });
    const name = u.hostname.replace('.ai.test', '');
    if (ai[name]) {
      const body = await req.json(); log[name].push(body);
      const out = await ai[name](body);
      return out.status ? new MfResponse('no', { status: out.status, headers: out.retryAfter ? { 'retry-after': String(out.retryAfter) } : {} }) : MfResponse.json({ choices: [{ message: out }] });
    }
    if (u.hostname === 'geocoding-api.open-meteo.com') return MfResponse.json({ results: [{ name: 'Washington', admin1: 'District of Columbia', country: 'United States', latitude: 38.89, longitude: -77.03 }] });
    if (u.hostname === 'api.open-meteo.com') return MfResponse.json({ current: { temperature_2m: 5, apparent_temperature: 2, relative_humidity_2m: 60, weather_code: 3, wind_speed_10m: 14 } });
    return new MfResponse('blocked in tests: ' + req.url, { status: 599 });
  };
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.woff2': 'font/woff2' };
  const main = {
    name: 'gamma',
    modules: true, modulesRules: [{ type: 'ESModule', include: ['**/*.js'] }], scriptPath: path.join(dist, 'index.js'), modulesRoot: dist,
    compatibilityDate: '2026-07-15', compatibilityFlags: ['nodejs_compat'],
    durableObjects: { HUB: { className: 'GammaHub', useSQLite: true } },
    bindings: { SUPABASE_URL: 'https://fake.supabase.co', SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_test',
      AI_PROVIDERS: JSON.stringify(Object.keys(ai).map((name) => ({ name, baseUrl: `https://${name}.ai.test/v1`, key: 'top-secret-key', model: 'm' }))), ...bindings },
    serviceBindings: { ...(hears ? { AI: { name: 'ai', entrypoint: 'Speech' } } : {}), ASSETS: (req) => {
      const p = new URL(req.url).pathname, f = path.join(appDir ?? '/nonexistent', p === '/' ? 'index.html' : p);
      return fs.existsSync(f) && fs.statSync(f).isFile() ? new MfResponse(fs.readFileSync(f), { headers: { 'content-type': types[path.extname(f)] ?? 'application/octet-stream' } }) : new MfResponse('not found', { status: 404 });
    } },
    outboundService,
  };
  // Stands in for Workers AI: "hears" the given words, and repeats the hint it was given when hears is '(hint)'.
  const mf = new Miniflare({ ...(port ? { port } : {}), workers: [main, ...(hears ? [{ name: 'ai', modules: true, compatibilityDate: '2026-07-15', script: `import { WorkerEntrypoint } from 'cloudflare:workers';
    export default { fetch() { return new Response('') } };
    export class Speech extends WorkerEntrypoint { run(model, input) { if (model.includes('aura')) return new Response(new Int16Array(16000 * 0.3).fill(5000).buffer).body; return { text: ${JSON.stringify(hears)} === '(hint)' ? input.initial_prompt + ' ' + input.audio.length : ${JSON.stringify(hears)} }; } }` }] : [])] });
  const base = String(await mf.ready).replace(/\/$/, '').replace('localhost', '127.0.0.1');

  async function call(method, p, token, body) {
    const res = await fetch(base + p, { method, headers: { Connection: 'close', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, json: await res.json().catch(() => null) };
  }
  async function newBoard(setup = () => {}) {
    const board = new SimBoard({ baseUrl: base });
    await board.register(); setup(board); await board.connect();
    return { board, id: board.identity.id, code: (await board.getCode()).code };
  }
  async function pairedBoard(token = TOKEN_A, setup) {
    const b = await newBoard(setup);
    const claim = await call('POST', '/v1/boards/claim', token, { code: b.code });
    if (claim.status !== 200) throw new Error('claim failed: ' + JSON.stringify(claim));
    return b;
  }
  async function appSocket(token) {
    const ws = new WebSocket(base.replace(/^http/, 'ws') + '/v1/ws'); const events = [];
    ws.on('message', (d) => events.push(JSON.parse(d.toString())));
    const closed = new Promise((r) => ws.on('close', r));
    await new Promise((r) => ws.on('open', r));
    ws.send(JSON.stringify({ t: 'auth', token }));
    for (let i = 0; i < 100 && !events.some((e) => e.t === 'ready') && ws.readyState === 1; i++) await sleep(20);
    return { ws, events, closed };
  }
  return { mf, base, call, newBoard, pairedBoard, appSocket, log, close: () => mf.dispose() };
}
