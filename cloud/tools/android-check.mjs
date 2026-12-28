// Runs the real Android app on an emulator against the real Supabase project and Gamma server.
//   node tools/android-check.mjs path/to/Gamma-test.apk     (needs adb and a running emulator)
// It signs in with an address that has no account, so it creates nothing: a clear "wrong password" answer
// proves the phone reached Supabase and could read the reply.
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import WebSocket from 'ws';

const APP = 'com.gamma.iot.dev';
const adb = (...a) => execFileSync('adb', a, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ok = (m) => console.log('  ok  ' + m);

// Open the app and return a function that runs JavaScript inside its page.
async function open() {
  adb('shell', 'am', 'start', '-W', '-n', `${APP}/.MainActivity`);
  for (let i = 0; i < 60; i++) {
    await sleep(1000);
    try {
      const pid = adb('shell', 'pidof', APP).trim();
      adb('forward', 'tcp:9333', `localabstract:webview_devtools_remote_${pid}`);
      const page = (await (await fetch('http://127.0.0.1:9333/json')).json()).find((p) => p.url.includes('appassets'));
      if (!page) continue;
      const ws = new WebSocket(page.webSocketDebuggerUrl);
      await new Promise((r, no) => { ws.once('open', r); ws.once('error', no); });
      let id = 0;
      return (code) => new Promise((resolve, reject) => {
        const mine = ++id;
        const on = (d) => { const m = JSON.parse(d); if (m.id !== mine) return; ws.off('message', on);
          const x = m.result?.exceptionDetails; if (x) reject(new Error(x.exception?.description ?? x.text)); else resolve(m.result.result.value); };
        ws.on('message', on);
        ws.send(JSON.stringify({ id: mine, method: 'Runtime.evaluate', params: { expression: `(async()=>{${code}})()`, awaitPromise: true, returnByValue: true } }));
      });
    } catch { /* still starting */ }
  }
  throw new Error('the app never showed its page\n' + adb('logcat', '-d', '-t', '80'));
}

// A fresh emulator can take a while to get online, and that would look just like a broken app.
const host = 'xyhsvplgkfnhevesjstv.supabase.co';
const online = () => { try { adb('shell', 'ping', '-c', '1', '-W', '3', host); return true; } catch (e) { return /PING/.test(e.stdout ?? ''); } };   // a resolved name is enough
adb('shell', 'svc', 'wifi', 'enable'); adb('shell', 'svc', 'data', 'enable');
let up = false;
for (let i = 0; i < 60 && !(up = online()); i++) await sleep(3000);
if (!up) { console.log(adb('shell', 'dumpsys', 'connectivity').split('\n').slice(0, 25).join('\n')); throw new Error('the emulator has no internet, so the app was not tested'); }
ok('emulator is online');

adb('install', '-r', process.argv[2]);
let run = await open();
for (let i = 0; i < 20 && await run("return document.getElementById('auth-screen').classList.contains('hidden')"); i++) await sleep(500);
ok('app opens on the sign-in page, WebView ' + await run('return /Chrome\\/(\\d+)/.exec(navigator.userAgent)[1]'));

await run(`document.getElementById('auth-email').value='nobody-${Date.now()}@example.com';document.getElementById('auth-password').value='not-a-real-password';document.getElementById('auth-form').requestSubmit()`);
let said = '';
for (let i = 0; i < 40 && !said; i++) { await sleep(500); said = await run("return document.getElementById('auth-status').textContent"); }
if (said !== 'Wrong email or password.') {      // say why, not only that it failed
  console.log('DIAG', JSON.stringify(await run(`
    const out={online:navigator.onLine,cfg,csp:[]};
    document.addEventListener('securitypolicyviolation',e=>out.csp.push(e.violatedDirective+' '+e.blockedURI+' | '+e.originalPolicy));
    const t=async(n,u,o)=>{try{const r=await fetch(u,o);out[n]=r.status+' '+r.type}catch(e){out[n]=String(e)}};
    await t('supabaseGet',cfg.projectUrl+'/auth/v1/settings',{headers:{apikey:cfg.publishableKey}});
    await t('supabaseNoCors',cfg.projectUrl+'/auth/v1/health',{mode:'no-cors'});
    await t('supabasePost',cfg.projectUrl+'/auth/v1/token?grant_type=password',{method:'POST',headers:{'Content-Type':'application/json',apikey:cfg.publishableKey},body:'{}'});
    await t('gamma',cfg.backendUrl+'/healthz');
    await new Promise(r=>setTimeout(r,500));return out`), null, 1));
  for (const c of [['ping', '-c', '1', '-W', '5', '8.8.8.8'], ['ping', '-c', '1', '-W', '5', 'xyhsvplgkfnhevesjstv.supabase.co']]) { try { console.log('DIAG', adb('shell', ...c).split('\n').slice(0, 2).join(' / ')); } catch (e) { console.log('DIAG', c.at(-1), 'failed', e.stdout, e.stderr); } }
  console.log(adb('logcat', '-d').split('\n').filter((l) => /chromium|cr_|gamma/i.test(l)).slice(-25).map((l) => 'DIAG ' + l).join('\n'));
}
assert.equal(said, 'Wrong email or password.'); ok('sign-in reaches Supabase and reads its answer');

const r = await run("const r=await fetch(backendBase()+'/v1/boards',{headers:{Authorization:'Bearer '+'x'.repeat(40)}});return [r.status,(await r.json()).error]");
assert.deepEqual(r, [401, 'Sign in to Gamma first.']); ok('requests reach the Gamma server');
const code = await run("return new Promise(r=>{const w=new WebSocket(backendBase().replace('http','ws')+'/v1/ws');w.onopen=()=>w.send(JSON.stringify({t:'auth',token:'x'.repeat(40)}));w.onclose=e=>r(e.code)})");
assert.equal(code, 4004); ok('live updates connect to the Gamma server');
assert.match(await run("return (await GammaUsbLink.loadFirmware([backendBase()+'/'])).version"), /^gamma-/); ok('firmware downloads and passes its checksums');
assert.equal(await run("return Array.isArray(JSON.parse(GammaUsb.list()))"), true); ok('USB support is available');
assert.equal(await run("return fetch('https://example.com/').then(()=>'open',()=>'blocked')"), 'blocked'); ok('other sites stay blocked');

await run("store.set('gamma.test','kept')"); await sleep(3000);
adb('shell', 'am', 'force-stop', APP); run = await open(); await sleep(1500);
assert.equal(await run("return store.get('gamma.test')"), 'kept'); ok('saved sign-ins survive closing the app');
console.log('\nThe Android app works'); process.exit(0);
