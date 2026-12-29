// OpenRouter: one key for many models. Text through its OpenAI-compatible address, live voice through its real-time one.
export const OR_TEXT = 'https://openrouter.ai/api/v1';
export const OR_LIVE = 'https://openrouter.ai/api/alpha/realtime?model=qwen/qwen3.8-omni-flash-realtime';

// Says what the key may do, never what it is or how much money is on it (the check is public).
export async function openrouterCheck(key, fetchImpl = fetch) {
  if (!key?.trim()) return { ok: false, error: 'OPENROUTER_API_KEY is not set' };
  const auth = { Authorization: `Bearer ${key.trim()}` }, clean = (s) => String(s).replaceAll(key.trim(), '(key)').slice(0, 300);
  const about = async () => {
    const r = await fetchImpl(`${OR_TEXT}/key`, { headers: auth, signal: AbortSignal.timeout(10_000) });
    if (!r.ok) return { ok: false, error: `HTTP ${r.status}: ${clean(await r.text())}` };
    return { ok: true, free_account: (await r.json()).data?.is_free_tier ?? null };
  };
  const text = async () => {
    const t0 = Date.now(), r = await fetchImpl(`${OR_TEXT}/chat/completions`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(30_000),
      body: JSON.stringify({ model: 'openrouter/free', messages: [{ role: 'user', content: 'Say hello to Gamma in one short sentence.' }], max_tokens: 400 }) });
    if (!r.ok) return { ok: false, error: `HTTP ${r.status}: ${clean(await r.text())}` };
    const out = await r.json(), said = out.choices?.[0]?.message?.content;
    return { ok: Boolean(said), model: out.model, said: clean(said ?? ''), ms: Date.now() - t0 };
  };
  const live = async () => {
    const t0 = Date.now(), r = await fetchImpl(OR_LIVE, { headers: { ...auth, Upgrade: 'websocket' }, signal: AbortSignal.timeout(10_000) });
    if (!r.webSocket) return { ok: false, error: `HTTP ${r.status}: ${clean(await r.text())}` };
    r.webSocket.accept();
    const first = await new Promise((yes) => { r.webSocket.addEventListener('message', (e) => yes(clean(e.data))); r.webSocket.addEventListener('close', (e) => yes(`closed ${e.code} ${clean(e.reason)}`)); setTimeout(() => yes('nothing in 5 s'), 5000); });
    try { r.webSocket.close(1000); } catch { /* already closed */ }
    return { ok: first.includes('session.created'), first, ms: Date.now() - t0 };
  };
  const [a, b, c] = await Promise.all([about, text, live].map((f) => f().catch((e) => ({ ok: false, error: clean(e.message) }))));
  return { ok: a.ok, key: a, text: b, live: c };
}
