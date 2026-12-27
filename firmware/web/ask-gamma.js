const gammaHelp = 'Try “List devices”, “Turn on Desk LED”, “Is Desk LED on?” or “Set Gate Servo to 90 degrees”. Use the name shown in Things.';
let askRequest = 0;

function parseGammaCommand(message) {
  const text = message.trim()
    .replace(/^(?:hey\s+)?gamma(?:[,:]\s*|\s+)/i, '')
    .replace(/^please\s+/i, '')
    .replace(/[.!?]+$/, '')
    .trim();

  if (/^(?:help|what can you do)$/i.test(text)) return { action: 'help' };
  if (/^(?:(?:list|show) (?:my )?devices|what devices are connected)$/i.test(text)) {
    return { action: 'list' };
  }
  let match = /^(?:turn|switch) (on|off) (.+)$/i.exec(text);
  if (match) return { action: 'switch', name: match[2], on: match[1].toLowerCase() === 'on' };

  match = /^(?:turn|switch) (.+) (on|off)$/i.exec(text);
  if (match) return { action: 'switch', name: match[1], on: match[2].toLowerCase() === 'on' };

  match = /^(?:is (.+) (?:on|off)|(?:check )?status (?:of )?(.+))$/i.exec(text);
  if (match) return { action: 'status', name: match[1] || match[2] };

  match = /^(?:set|move) (.+) to (-?\d+)(?:\s*(?:°|degrees?))?$/i.exec(text);
  if (match) return { action: 'angle', name: match[1], angle: Number(match[2]) };

  return { action: 'unknown' };
}

function describeGammaDevice(device) {
  const status = device.type === 'servo' ? device.angle + '°' : device.on ? 'ON' : 'OFF';
  return device.name + ' · ' + status;
}

async function answerGamma(message) {
  const boardContext = S.linkSession;
  const command = parseGammaCommand(message);
  if (command.action === 'help') return gammaHelp;
  if (command.action === 'unknown') {
    return 'This version handles local device commands. ' + gammaHelp;
  }
  if (command.action === 'angle' && (command.angle < 0 || command.angle > 180)) {
    return 'Choose a servo angle from 0° to 180°.';
  }

  await writeQueue;
  if (boardContext !== S.linkSession) throw new BoardLinkError(boardOfflineMessage);
  const { devices } = await api('/api/state');
  if (boardContext !== S.linkSession) throw new BoardLinkError(boardOfflineMessage);
  if (command.action === 'list') {
    return devices.length
      ? devices.map(describeGammaDevice).join('\n')
      : 'No devices are configured yet. Add one from the Dashboard.';
  }

  const name = command.name.trim().replace(/^["“](.+)["”]$/, '$1').toLowerCase();
  const findDevice = target => devices.find(device => device.name.toLowerCase() === target);
  const device = findDevice(name) || findDevice(name.replace(/^the /, ''));
  if (!device) return 'I couldn’t find “' + command.name + '”. Check its name in Things.';
  if (command.action === 'status') return describeGammaDevice(device);
  if (command.action === 'angle') {
    if (device.type !== 'servo') return device.name + ' uses on and off commands.';
    const reply = await writeBoard('/api/servo', { gpio: device.gpio, angle: command.angle });
    return device.name + ' is set to ' + reply.angle + '°.';
  }
  if (device.type === 'servo') return 'Set an angle for ' + device.name + ' between 0° and 180°.';
  const reply = await writeBoard('/api/toggle', { gpio: device.gpio, state: Number(command.on) });
  const updated = reply.devices.find(item => item.gpio === device.gpio);
  return updated ? describeGammaDevice(updated) : 'Check Things for the current device state.';
}

function initAskGamma() {
  const form = document.getElementById('ask-form');
  const input = document.getElementById('ask-input');
  const send = form.querySelector('button[type=submit]');
  const thread = document.getElementById('ask-thread');
  const example = document.getElementById('ask-example');

  function addMessage(text, className) {
    const message = document.createElement('div');
    message.className = 'ask-message ' + className;
    message.textContent = text;
    thread.appendChild(message);
    thread.scrollTop = thread.scrollHeight;
    return message;
  }

  form.addEventListener('submit', async event => {
    event.preventDefault();
    const text = input.value.trim();
    if (!text || send.disabled) return;
    const request = ++askRequest;
    document.getElementById('ask-empty').classList.add('hidden');
    input.value = '';
    send.disabled = true;
    addMessage(text, 'user');
    const reply = addMessage('Checking…', 'pending');
    try {
      reply.textContent = await answerGamma(text);
    } catch (error) {
      reply.textContent = error.message;
    } finally {
      reply.classList.remove('pending');
      if (request === askRequest) {
        send.disabled = false;
        thread.scrollTop = thread.scrollHeight;
      }
    }
  });

  example.addEventListener('click', () => {
    input.value = example.textContent;
    form.requestSubmit();
  });
}

function resetAskGamma() {
  askRequest++;
  document.querySelectorAll('#ask-thread .ask-message').forEach(message => message.remove());
  document.getElementById('ask-empty').classList.remove('hidden');
  document.getElementById('ask-input').value = '';
  document.querySelector('#ask-form button[type=submit]').disabled = false;
}
