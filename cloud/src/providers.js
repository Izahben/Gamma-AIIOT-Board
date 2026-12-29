// AI providers behind one shape: run({messages, tools, temperature}) -> {message} or {error, retryMs}.
// Outside providers (OpenAI-compatible, from the AI_PROVIDERS secret) come first, then Workers AI,
// which needs no key and is always there as the fallback.

import { OR_TEXT } from './openrouter.js';

const TIMEOUT = 20_000;

function outside({ name, baseUrl, key, model }, fetchImpl) {
  return { name, async run(body) {
    try {
      const res = await fetchImpl(`${baseUrl.replace(/\/$/, '')}/chat/completions`, {
        method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, ...body, ...(body.tools ? { tool_choice: 'auto' } : {}), max_tokens: 800 }), signal: AbortSignal.timeout(TIMEOUT),
      });
      if (!res.ok) {
        const after = Number(res.headers.get('retry-after'));
        await res.body?.cancel();
        return { error: `HTTP ${res.status}`, retryMs: res.status === 429 ? (after > 0 ? Math.min(after, 300) * 1000 : 60_000)
          : res.status === 401 || res.status === 403 ? 600_000 : 30_000 };
      }
      const message = (await res.json()).choices?.[0]?.message;
      return message ? { message } : { error: 'empty answer' };
    } catch (err) { return { error: err.message, retryMs: 15_000 }; }
  } };
}

// Newer Workers AI models answer like OpenAI (choices[]); older ones use {response, tool_calls:[{name, arguments}]}.
export function normalizeWorkersAi(out) {
  if (out?.choices?.[0]?.message) return out.choices[0].message;
  if (!out || (out.response == null && !out.tool_calls?.length)) return null;
  const calls = (out.tool_calls ?? []).map((c, i) => (c.function ? c : { id: `call_${i}`, type: 'function',
    function: { name: c.name, arguments: typeof c.arguments === 'string' ? c.arguments : JSON.stringify(c.arguments ?? {}) } }));
  const text = typeof out.response === 'string' ? out.response : out.response == null ? '' : JSON.stringify(out.response);
  return { role: 'assistant', content: text, ...(calls.length ? { tool_calls: calls } : {}) };
}

function workersAi(ai, model) {
  return { name: model, async run(body) {
    let timer;
    try {
      const late = new Promise((_, no) => { timer = setTimeout(() => no(new Error('timed out')), TIMEOUT); });
      const message = normalizeWorkersAi(await Promise.race([ai.run(model, { ...body, messages: body.messages.map((m) => ({ ...m, content: m.content ?? '' })), max_tokens: 1200 }), late]));
      return message ? { message } : { error: 'empty answer' };
    } catch (err) { return { error: err.message, retryMs: 30_000 }; } finally { clearTimeout(timer); }
  } };
}

export function buildProviders(env, fetchImpl = fetch) {
  let list = [];
  if (env.AI_PROVIDERS) { try { list = JSON.parse(env.AI_PROVIDERS); } catch { console.error('AI_PROVIDERS is not valid JSON, ignoring it'); } }
  const extra = (Array.isArray(list) ? list : []).filter((p) => p?.name && p.baseUrl && p.key && p.model).map((p) => outside(p, fetchImpl));
  const models = env.AI ? String(env.AI_MODELS ?? '').split(',').map((s) => s.trim()).filter(Boolean) : [];
  // OpenRouter's free models come last: only 50 free questions a day, and a different model may answer each time.
  const free = env.OPENROUTER_API_KEY?.trim() ? [outside({ name: 'openrouter-free', baseUrl: OR_TEXT, key: env.OPENROUTER_API_KEY.trim(), model: 'openrouter/free' }, fetchImpl)] : [];
  return [...extra, ...models.map((m) => workersAi(env.AI, m)), ...free];
}
