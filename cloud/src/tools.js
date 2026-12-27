// The only things the AI can do. The model asks for a tool; this code checks the arguments,
// checks the device exists on THIS user's board, runs it, and returns a plain result.
// The board and the owner come from the server's context, never from the model's arguments.
import { analyzeBattery } from './battery.js';
import { getWeather } from './weather.js';
import { BoardOffline, BoardError, BoardTimeout } from './hub.js';

const fn = (name, description, properties = {}, required = []) => ({
  type: 'function',
  function: { name, description, parameters: { type: 'object', properties, required, additionalProperties: false } },
});

export const TOOL_DEFS = [
  fn('list_devices', 'List the devices configured on the board and their current state.'),
  fn('set_device', 'Turn an LED or relay on or off. Use the exact device name from the device list.',
    { name: { type: 'string' }, on: { type: 'boolean' } }, ['name', 'on']),
  fn('set_servo', 'Move a servo motor to an angle from 0 to 180 degrees. Use the exact device name.',
    { name: { type: 'string' }, angle: { type: 'integer', minimum: 0, maximum: 180 } }, ['name', 'angle']),
  fn('get_battery', 'Measure the board battery. Returns a status, the voltage and an estimated percentage when the reading is trustworthy.'),
  fn('get_weather', 'Get the current weather for a place. Pass "City, Region, Country", for example "Washington, District of Columbia, United States".',
    { location: { type: 'string' } }, ['location']),
];

export const brief = (d) => ({ name: d.name, type: d.type, ...(d.type === 'servo' ? { angle: d.angle } : d.type === 'button' || d.type === 'switch' ? { pressed: d.on } : { on: d.on }) });

function findDevice(state, name) {
  const wanted = String(name ?? '').trim().toLowerCase().replace(/^the\s+/, '');
  if (!wanted) return null;
  return (state?.devices ?? []).find((d) => d.name.toLowerCase() === wanted) ?? null;   // exact match only
}

const boardProblem = (err) => {
  if (err instanceof BoardOffline) return 'The Gamma board is offline.';
  if (err instanceof BoardTimeout) return 'The board did not answer in time.';
  if (err instanceof BoardError) return err.message;
  return 'Could not reach the board.';
};

export async function runTool(name, args, ctx) {
  const { board, hub, svc, fetchImpl } = ctx;
  try {
    const state = svc.getState(board.id);

    if (name === 'list_devices') {
      return { board_online: hub.isOnline(board.id), devices: (state?.devices ?? []).map(brief) };
    }

    if (name === 'get_weather') return await getWeather(fetchImpl, args?.location);

    if (name === 'get_battery') {
      if (!hub.isOnline(board.id)) return { error: 'The Gamma board is offline, so I cannot read the battery.' };
      const data = await hub.call(board.id, 'sensors', {});
      return analyzeBattery(data?.battery ?? {});
    }

    if (name === 'set_device' || name === 'set_servo') {
      const dev = findDevice(state, args?.name);
      if (!dev) {
        const names = (state?.devices ?? []).map((d) => d.name);
        return { error: `No device named "${String(args?.name ?? '').slice(0, 40)}".`, available_devices: names };
      }
      if (!hub.isOnline(board.id)) return { error: 'The Gamma board is offline.' };

      if (name === 'set_device') {
        if (dev.type !== 'led' && dev.type !== 'relay') return { error: `${dev.name} is a ${dev.type}, so it cannot be turned on or off.` };
        if (typeof args.on !== 'boolean') return { error: '"on" must be true or false.' };
        await svc.command(board.id, 'toggle', { gpio: dev.gpio, state: args.on ? 1 : 0 });
        return { ok: true, device: dev.name, on: args.on };
      }

      if (dev.type !== 'servo') return { error: `${dev.name} is not a servo.` };
      if (!Number.isInteger(args.angle) || args.angle < 0 || args.angle > 180) return { error: 'The angle must be a whole number from 0 to 180.' };
      await svc.command(board.id, 'servo', { gpio: dev.gpio, angle: args.angle });
      return { ok: true, device: dev.name, angle: args.angle };
    }

    return { error: `Unknown tool ${String(name).slice(0, 40)}.` };
  } catch (err) {
    return { error: boardProblem(err) };
  }
}
