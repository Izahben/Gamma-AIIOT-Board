// The only things the AI can do. The model asks for a tool; this code checks the arguments,
// checks the device exists on THIS user's board, runs it, and returns a plain result.
// The board and the owner come from the server's context, never from the model's arguments.
import { analyzeBattery } from './battery.js';
import { getWeather } from './weather.js';
import { sanitizeClimate } from './boards.js';
import { BoardOffline, BoardError, BoardTimeout } from './hub.js';

const fn = (name, description, properties = {}, required = []) => ({
  type: 'function',
  function: { name, description, parameters: { type: 'object', properties, required, additionalProperties: false } },
});

export const TOOL_DEFS = [
  fn('list_devices', 'List the devices configured on the board and their current state.'),
  fn('set_device', 'Turn an LED or relay on or off. Use the exact device name from the device list.',
    { name: { type: 'string', description: 'Exact device name from the device list' }, on: { type: 'boolean', description: 'true for on, false for off' } }, ['name', 'on']),
  fn('set_servo', 'Move a servo motor to an angle from 0 to 180 degrees. Use the exact device name.',
    { name: { type: 'string', description: 'Exact device name from the device list' }, angle: { type: 'integer', description: 'Whole degrees, 0 to 180', minimum: 0, maximum: 180 } }, ['name', 'angle']),
  fn('add_device', 'Set up a new device on a GPIO pin of the board: an LED, relay, servo, push button or switch. Needs the pin, the type and a name chosen by the user. If the user did not say one of them, ask for it instead of calling this.',
    { gpio: { type: 'integer', description: 'GPIO pin number, 0 to 48', minimum: 0, maximum: 48 }, type: { type: 'string', description: 'led, relay, servo, button or switch', enum: ['led', 'relay', 'servo', 'button', 'switch'] },
      name: { type: 'string', description: 'The name the user chose. Never make one up.' },
      rule: { type: 'string', description: 'Only for a button or switch: what it does to the device in "controls"', enum: ['none', 'on', 'off', 'toggle', 'follow'] },
      controls: { type: 'string', description: 'Only with a rule: the exact name of the LED or relay it controls' } }, ['gpio', 'type', 'name']),
  fn('rename_device', 'Give a device another name.', { name: { type: 'string', description: 'Exact current name from the device list' }, new_name: { type: 'string', description: 'The new name the user chose' } }, ['name', 'new_name']),
  fn('remove_device', 'Remove a device from the board. Only when the user clearly asks to remove or delete that device.', { name: { type: 'string', description: 'Exact device name from the device list' } }, ['name']),
  fn('get_battery', 'Measure the board battery. Returns a status, the voltage and an estimated percentage when the reading is trustworthy.'),
  fn('get_temperature', 'Take a reading now from the temperature sensor wired to the board: the real temperature where the board is, plus humidity and air pressure when the sensor has them.'),
  fn('get_board_status', 'Get the health and setup of the Gamma board and its link to the server: online, last seen, firmware, Wi-Fi signal, uptime, free memory, screen, pins, devices with their pins and button rules, and the temperature sensor.'),
  fn('get_weather', 'Get the current outdoor weather for a named place, from the internet, not from the board. Pass "City, Region, Country", for example "Washington, District of Columbia, United States".',
    { location: { type: 'string', description: 'City, Region, Country' } }, ['location']),
];

export const brief = (d) => ({ name: d.name, type: d.type, ...(d.type === 'servo' ? { angle: d.angle } : d.type === 'button' || d.type === 'switch' ? { pressed: d.on } : { on: d.on }) });

function findDevice(state, name) {
  const wanted = String(name ?? '').trim().toLowerCase().replace(/^the\s+/, '');
  if (!wanted) return null;
  return (state?.devices ?? []).find((d) => d.name.toLowerCase() === wanted) ?? null;   // exact match only
}

// A model likes to invent names such as "LED1". Accept only a name the user really typed, or when they left the choice to it.
const squash = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');
export const chosenByUser = (name, said) => !said || said.some((t) => squash(t).includes(squash(name))) || /\b(you|any|whatever|anything)\b.*\b(name|choose|pick|decide|call)\b|\b(choose|pick)\b.*\bname\b/i.test(said.at(-1) ?? '');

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

    if (name === 'get_temperature') {
      if (!state?.climate) return { error: 'No temperature sensor is set up on this board. One can be added in the app under Configure (BMP280 or BME280).' };
      if (!hub.isOnline(board.id)) return { error: 'The Gamma board is offline, so I cannot read the temperature.' };
      const c = sanitizeClimate((await hub.call(board.id, 'sensors', {}))?.climate);
      if (!c?.ok) return { error: `The temperature sensor "${state.climate.name}" is not answering. Its wiring may be loose.` };
      return { ok: true, sensor: c.name, chip: c.chip, temperature_c: c.tempC, temperature_f: Math.round((c.tempC * 9 / 5 + 32) * 10) / 10,
        humidity_percent: c.humidity ?? 'this sensor does not measure humidity', ...(c.pressure ? { pressure_hpa: c.pressure } : {}) };
    }

    if (name === 'get_board_status') {
      const i = state?.info ?? {};
      return {
        online: hub.isOnline(board.id), board_name: board.name, last_state_received: state ? new Date(state.updatedAt).toISOString() : 'never',
        server: 'working (it is running this check)', firmware: i.fw, chip: i.chip, wifi_signal_dbm: i.rssi, screen_connected: i.screen,
        uptime_minutes: i.uptime === undefined ? undefined : Math.round(i.uptime / 60), free_memory_kb: i.heap === undefined ? undefined : Math.round(i.heap / 1024),
        hardware_pins: state?.pins, battery_sensing: state?.hw, temperature_sensor: state?.climate ?? 'none set up',
        devices: (state?.devices ?? []).map((d) => ({ ...brief(d), gpio: d.gpio, ...(d.action && d.action !== 'none' ? { rule: d.action, controls: state.devices.find((x) => x.gpio === d.target)?.name } : {}) })),
      };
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

    if (name === 'add_device' || name === 'rename_device' || name === 'remove_device') {
      if (!hub.isOnline(board.id)) return { error: 'The Gamma board is offline, so its devices cannot be changed now.' };
      const devices = state?.devices ?? [];

      if (name === 'add_device') {
        const wanted = typeof args?.name === 'string' ? args.name.trim() : '';
        if (!wanted || !chosenByUser(wanted, ctx.said)) return { error: 'The user has not chosen a name yet. Nothing was created. Ask what the device should be called.' };
        const taken = devices.find((d) => d.gpio === args.gpio);
        if (taken) return { error: `GPIO ${args.gpio} already has the ${taken.type} "${taken.name}". Nothing was changed. Remove it first or choose another pin.` };
        const rule = args.rule && args.rule !== 'none' ? findDevice(state, args.controls) : null;
        if (args.rule && args.rule !== 'none' && !rule) return { error: 'Which LED or relay should it control? Ask the user.', available_devices: devices.map((d) => d.name) };
        await svc.addDevice(board.id, { gpio: args.gpio, name: wanted, type: args.type, ...(rule ? { action: args.rule, target: rule.gpio } : {}) });
        return { ok: true, created: wanted, type: args.type, gpio: args.gpio };
      }

      const dev = findDevice(state, args?.name);
      if (!dev) return { error: `No device named "${String(args?.name ?? '').slice(0, 40)}".`, available_devices: devices.map((d) => d.name) };
      if (name === 'remove_device') {
        await svc.command(board.id, 'remove', { gpio: dev.gpio });
        return { ok: true, removed: dev.name, gpio: dev.gpio };
      }
      await svc.addDevice(board.id, { gpio: dev.gpio, name: args.new_name, type: dev.type, ...(dev.action ? { action: dev.action, target: dev.target ?? undefined } : {}) });
      return { ok: true, old_name: dev.name, new_name: String(args.new_name).trim() };
    }

    return { error: `Unknown tool ${String(name).slice(0, 40)}.` };
  } catch (err) {
    return { error: boardProblem(err) };
  }
}
