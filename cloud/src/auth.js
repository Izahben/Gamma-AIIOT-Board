import crypto from 'node:crypto';

export class AuthUnavailable extends Error {}

// Checks a Supabase access token by asking Supabase who it belongs to. This works whatever key
// type the project signs tokens with, and the backend needs no secret for it: only the project
// URL and the publishable key, which are public by design.
// Same rule as has_password_session() in supabase/pairing.sql: the session must have started with a
// password, not an emailed link. Only call this on a token Supabase has already accepted.
function isPasswordSession(token) {
  try {
    const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
    return Array.isArray(claims.amr) && claims.amr.some((a) => a === 'password' || a?.method === 'password');
  } catch { return false; }
}

export function supabaseVerifier({ url, key, requirePassword = true, fetchImpl = fetch, ttlMs = 60_000, now = () => Date.now() }) {
  const cache = new Map();
  return async function verifyToken(token) {
    if (typeof token !== 'string' || token.length < 20 || token.length > 4096) return null;
    const id = crypto.createHash('sha256').update(token).digest('hex');
    const hit = cache.get(id);
    if (hit && hit.exp > now()) return hit.user;

    let res;
    try {
      res = await fetchImpl(`${url}/auth/v1/user`, {
        headers: { apikey: key, Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(5000),
      });
    } catch {
      throw new AuthUnavailable('Sign-in service unreachable');
    }
    if (res.status === 401 || res.status === 403) return null;
    if (!res.ok) throw new AuthUnavailable(`Sign-in service returned ${res.status}`);
    const body = await res.json().catch(() => null);
    if (!body?.id) return null;
    if (requirePassword && !isPasswordSession(token)) return null;

    const user = { id: String(body.id), email: body.email ? String(body.email) : '' };
    cache.set(id, { user, exp: now() + ttlMs });
    if (cache.size > 2000) for (const [k, v] of cache) if (v.exp <= now()) cache.delete(k);
    return user;
  };
}
