// Entry point. Static app files are served by Cloudflare directly; everything under /v1 goes to the hub.
import { GammaHub } from './hub-object.js';
export { GammaHub };

const APP_ORIGIN = 'https://appassets.androidplatform.net';   // the Android app's internal origin

function withCors(res, origin) {
  if (origin !== APP_ORIGIN || res.webSocket) return res;
  const out = new Response(res.body, res);
  out.headers.set('Access-Control-Allow-Origin', APP_ORIGIN);
  out.headers.set('Vary', 'Origin');
  return out;
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const origin = req.headers.get('Origin');
    if (url.pathname === '/healthz') return withCors(Response.json({ ok: true, name: 'gamma' }), origin);
    if (!url.pathname.startsWith('/v1/')) return env.ASSETS.fetch(req);
    if (req.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: origin === APP_ORIGIN ? {
        'Access-Control-Allow-Origin': APP_ORIGIN, 'Access-Control-Allow-Methods': 'GET,POST,PATCH,DELETE',
        'Access-Control-Allow-Headers': 'Authorization,Content-Type', 'Access-Control-Max-Age': '86400', Vary: 'Origin',
      } : {} });
    }
    const hub = env.HUB.get(env.HUB.idFromName('main'), { locationHint: 'weur' });
    return withCors(await hub.fetch(req), origin);
  },
};
