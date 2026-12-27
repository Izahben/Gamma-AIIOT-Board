const boardOfflineMessage = gammaCloudMode
  ? 'Could not reach the demo board. Check your connection or reopen it from Boards.'
  : 'Board offline. Join Gamma Wi-Fi and wait for it to reconnect.';
const nativeBoard = window.GammaBoard;
const nativeReplies = new Map();
let nextRequestId = 0;
let writeQueue = Promise.resolve();
let pendingWrites = 0;
let boardRevision = 0;
let polling = false;
let previewBoardId = null;
let previewAccessToken = null;

class BoardLinkError extends Error {}

if (nativeBoard) document.documentElement.classList.add('android-app');

window.gammaBoardReply = (id, status, text) => nativeReplies.get(id)?.(status, text);

function requestThroughAndroid(path, form) {
  return new Promise((resolve, reject) => {
    const id = ++nextRequestId;
    const timer = setTimeout(() => {
      nativeReplies.delete(id);
      reject(new BoardLinkError(boardOfflineMessage));
    }, 5000);
    nativeReplies.set(id, (status, text) => {
      clearTimeout(timer);
      nativeReplies.delete(id);
      resolve({ status, text });
    });
    try {
      nativeBoard.request(id, path, form?.toString() ?? '');
    } catch (error) {
      clearTimeout(timer);
      nativeReplies.delete(id);
      reject(error);
    }
  });
}

async function requestThroughBrowser(path, form) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), gammaCloudMode ? 6500 : 2600);
  try {
    const options = { cache: 'no-store', redirect: 'error', signal: controller.signal };
    if (gammaCloudMode) {
      if (!previewAccessToken || !previewBoardId) throw new BoardLinkError(boardOfflineMessage);
      options.headers = {
        Authorization: 'Bearer ' + previewAccessToken,
        'X-Gamma-Board': previewBoardId,
      };
    }
    if (form) {
      options.method = 'POST';
      options.body = form;
    }
    const response = await fetch(path, options);
    return { status: response.status, text: await response.text() };
  } finally {
    clearTimeout(timer);
  }
}

async function api(path, body) {
  const form = body ? new URLSearchParams(body) : null;
  let response;
  try {
    response = await (nativeBoard ? requestThroughAndroid(path, form) : requestThroughBrowser(path, form));
  } catch {
    throw new BoardLinkError(boardOfflineMessage);
  }
  if (response.status === 0) throw new BoardLinkError(boardOfflineMessage);

  let data;
  try {
    data = JSON.parse(response.text);
  } catch {
    throw new BoardLinkError('No Gamma board response. Check the Gamma Wi-Fi connection.');
  }
  if (response.status < 200 || response.status >= 300) {
    throw new Error(data?.error || ('HTTP ' + response.status));
  }

  const validGpio = gpio => Number.isInteger(gpio) && gpio >= 0 && gpio <= 48;
  const validAngle = angle => Number.isInteger(angle) && angle >= 0 && angle <= 180;
  const validDevice = device => device && validGpio(device.gpio) &&
    typeof device.name === 'string' && typeof device.on === 'boolean' &&
    (device.type === 'led' || device.type === 'relay' || (device.type === 'servo' && validAngle(device.angle)));
  const valid = path === '/api/servo'
    ? data && validGpio(data.gpio) && validAngle(data.angle)
    : typeof data?.info?.fw === 'string' && data.info.fw.startsWith('gamma-') &&
      Array.isArray(data.devices) && data.devices.every(validDevice);
  if (!valid) throw new BoardLinkError('The Wi-Fi connection did not return a Gamma board response.');
  return data;
}

async function writeBoard(path, body) {
  if (!S.online) throw new BoardLinkError(boardOfflineMessage);
  const session = S.linkSession;
  boardRevision++;
  pendingWrites++;
  const task = writeQueue.then(async () => {
    if (!S.online || session !== S.linkSession) throw new BoardLinkError(boardOfflineMessage);
    try {
      const reply = await api(path, body);
      if (session !== S.linkSession) throw new BoardLinkError(boardOfflineMessage);
      if (path === '/api/servo') applyBoardAngle(reply);
      else applyState(reply);
      return reply;
    } catch (error) {
      if (error instanceof BoardLinkError && session === S.linkSession) setLink(false);
      throw error;
    }
  });
  writeQueue = task.catch(() => {});
  try {
    return await task;
  } finally {
    pendingWrites--;
  }
}

async function loadState() {
  if (gammaCloudMode && (!previewAccessToken || !previewBoardId)) return;
  if (document.hidden || polling || pendingWrites) return;
  polling = true;
  const revision = boardRevision;
  const isCurrent = () => !pendingWrites && revision === boardRevision;
  try {
    const state = await api('/api/state');
    if (isCurrent()) applyState(state);
  } catch {
    if (isCurrent()) setLink(false);
  } finally {
    polling = false;
  }
}

window.addEventListener('gamma-board-network-lost', () => {
  boardRevision++;
  setLink(false);
});
