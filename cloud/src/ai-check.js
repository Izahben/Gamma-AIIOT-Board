// Asks every AI model fixed questions about a pretend servo and temperature sensor, to prove that the real models
// use Gamma's tools. It touches no board and no account, so it is public but limited (see hub-object.js).
import { systemPrompt } from './agent.js';
import { TOOL_DEFS } from './tools.js';

const BOARD = { online: true, devices: [{ name: 'Beta', type: 'led', on: false }, { name: 'Arm', type: 'servo', angle: 90 }], climate: { name: 'Room' } };
const QUESTIONS = [
  { ask: 'Move the arm to 45 degrees', tool: 'set_servo', args: (a) => String(a.name).toLowerCase() === 'arm' && a.angle === 45,
    result: { ok: true, device: 'Arm', angle: 45 }, answer: /45|done|moved|set/i },
  { ask: 'What is the temperature in here?', tool: 'get_temperature', args: () => true,
    result: { ok: true, sensor: 'Room', chip: 'BMP280', temperature_c: 28.4, temperature_f: 83.1 }, answer: /28|83/ },
];

async function one(p, q) {
  const t0 = Date.now();
  const messages = [{ role: 'system', content: systemPrompt(BOARD) }, { role: 'user', content: q.ask }];
  const fail = (error) => ({ asked: q.ask, ok: false, ms: Date.now() - t0, error: String(error).slice(0, 900) });
  const first = await p.run({ messages, tools: TOOL_DEFS, temperature: 0.3 });
  if (!first.message) return fail(first.error);
  const call = first.message.tool_calls?.[0];
  let args; try { args = JSON.parse(call.function.arguments || '{}'); } catch { return fail('answered without using a tool: ' + first.message.content); }
  if (call.function.name !== q.tool || !q.args(args)) return fail(`chose ${call.function.name} ${JSON.stringify(args)}`);
  messages.push({ role: 'assistant', content: first.message.content ?? null, tool_calls: first.message.tool_calls },
    { role: 'tool', tool_call_id: call.id, content: JSON.stringify(q.result) });
  const second = await p.run({ messages, tools: TOOL_DEFS, temperature: 0.3 });
  const reply = String(second.message?.content ?? '');
  if (!q.answer.test(reply)) return fail(second.error ?? `final answer: ${reply}`);
  return { asked: q.ask, ok: true, ms: Date.now() - t0, tool: call.function.name, args, reply: reply.slice(0, 200) };
}

export const aiCheck = (providers) => Promise.all(providers.map(async (p) => {
  const answers = [];
  for (const q of QUESTIONS) answers.push(await one(p, q));
  return { model: p.name, ok: answers.every((a) => a.ok), answers };
}));
