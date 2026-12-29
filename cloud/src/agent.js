// The AI loop: system prompt + shared conversation -> model -> tools -> model -> answer.
// Providers are tried in order and a failing one is skipped for a while, so a rate-limited free
// tier costs one failed request, not one per message.
import { TOOL_DEFS, runTool, brief } from './tools.js';
import { redactJson } from './redact.js';

export class AgentUnavailable extends Error {}

// Some models put their private reasoning in the text. Never show that.
const cleanText = (t) => String(t ?? '').replace(/<think>[\s\S]*?(<\/think>|$)/g, '').trim();

const MAX_ROUNDS = 5;
const HISTORY = 12;

export function systemPrompt({ online, devices, climate = null }) {      // also the base of the spoken conversation, see talk.js
  return `You are Gamma, the assistant built into the Gamma AI + IoT board. You talk with the owner through a phone app and through the board itself (microphone and speaker), so keep answers short and plain: usually one or two sentences, no markdown, no lists.
You can act on the board only through your tools.
Rules:
- Use only device names from the device list. If a request does not clearly match one, ask which device they mean. Never guess a name.
- Never say an action worked unless the tool result has ok:true. If a tool returns an error, tell the user plainly.
- You can set up devices yourself. To create one you need three things: its GPIO pin, its type (LED, relay, servo, button or switch) and a name. Ask for whatever is missing, one short question; never invent the name or the pin. When the user then answers, create it.
- Remove a device only when the user clearly asks for that.
- For battery questions always call get_battery. If its status is not "ok", explain what its message says and do not invent a percentage. Percentages are estimates.
- For the temperature, humidity or air pressure here, in the room, or by the sensor's name, always call get_temperature. Never estimate it, never reuse an earlier reading and never use the weather instead. If it returns an error, say so and give no number.
- For questions about the board, its connection, pins, setup or a problem with it, call get_board_status and answer from that.
- For weather questions call get_weather with "City, Region, Country".
- For anything else (science, maths, business, finance, general questions) answer from your own knowledge, and say so when you are unsure.
- The board is currently ${online ? 'ONLINE' : 'OFFLINE'}.
Devices now: ${JSON.stringify(devices.map(brief))}
Temperature sensor: ${climate ? JSON.stringify(climate.name) : 'none set up'}`;
}

export function createAgent({ db, hub, svc, providers, fetchImpl = fetch, now = () => Date.now(), log = () => {} }) {
  const cooldown = new Map();   // provider name -> time it may be tried again
  const queues = new Map();     // board id -> promise tail, so one board never runs two chats at once

  const history = db.prepare('SELECT role, content FROM messages WHERE chat_id = ? ORDER BY id DESC LIMIT ?');

  async function callModel(messages) {
    if (!providers.length) throw new AgentUnavailable('AI is not set up on this server.');
    let tried = 0;
    let soonest = Infinity;
    for (const p of providers) {
      const until = cooldown.get(p.name) ?? 0;
      if (until > now()) { soonest = Math.min(soonest, until); continue; }
      tried++;
      const t0 = now();
      const out = await p.run({ messages, tools: TOOL_DEFS, temperature: 0.3 });
      if (out.message) return { message: out.message, provider: p.name, ms: now() - t0 };
      cooldown.set(p.name, now() + (out.retryMs ?? 30_000));
      log(`AI provider ${p.name} failed (${out.error}), trying the next one`);
    }
    if (!tried && soonest !== Infinity) {
      throw new AgentUnavailable(`The AI is busy. Try again in about ${Math.max(1, Math.ceil((soonest - now()) / 1000))} seconds.`);
    }
    throw new AgentUnavailable('The AI did not answer. Try again in a moment.');
  }

  async function execute({ board, text, source, chat }) {
    const state = svc.getState(board.id);
    const devices = state?.devices ?? [];
    const chatId = svc.pickChat(board.id, chat);
    const past = chatId ? history.all(chatId, HISTORY).reverse() : [];
    const messages = [
      { role: 'system', content: systemPrompt({ online: hub.isOnline(board.id), devices, climate: state?.climate }) },
      ...past,
      { role: 'user', content: text },
    ];
    const ctx = { board, hub, svc, fetchImpl, said: [...past.filter((m) => m.role === 'user').map((m) => m.content), text] };
    const toolsUsed = [];
    let reply = '';

    for (let round = 0; round < MAX_ROUNDS; round++) {
      const { message, provider, ms } = await callModel(messages);
      svc.trace(board.id, 'llm', provider, `round ${round + 1}`, ms);
      const calls = message.tool_calls ?? [];
      if (!calls.length) { reply = cleanText(message.content); break; }

      messages.push({ role: 'assistant', content: message.content ?? null, tool_calls: calls });
      for (const call of calls) {
        let args = {};
        try { args = JSON.parse(call.function?.arguments || '{}'); } catch { /* bad JSON becomes empty args and a tool error */ }
        const t0 = now();
        const result = await runTool(call.function?.name, args, ctx);
        svc.trace(board.id, 'tool', String(call.function?.name).slice(0, 40), redactJson({ args, result }), now() - t0);
        toolsUsed.push(call.function?.name);
        messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) });
      }
    }
    if (!reply) reply = toolsUsed.length ? 'Done.' : 'Sorry, I did not get an answer. Please try again.';

    // Save both sides only once there is an answer, so a failed request leaves no dangling message.
    const saved = svc.addExchange(board.id, chatId, source, text, reply);
    return { reply, message: saved, toolsUsed };
  }

  // One chat at a time per board keeps history in order and tool calls from racing.
  function run(args) {
    const key = args.board.id;
    const tail = queues.get(key) ?? Promise.resolve();
    const job = tail.then(() => execute(args), () => execute(args));
    const next = job.catch(() => {});
    queues.set(key, next);
    next.then(() => { if (queues.get(key) === next) queues.delete(key); });
    return job;
  }

  return { run };
}
