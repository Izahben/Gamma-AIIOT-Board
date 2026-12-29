'use strict';
/* USB: flash the Gamma firmware and set the board up over the cable.
   In Chrome or Edge on a computer this uses Web Serial. In the Android app, window.GammaUsb (native code)
   is wrapped to look like the same kind of port, so everything after it is shared. */

const GammaUsbLink = (() => {
  // ------------------------------------------------------------ Android port
  let current = null;
  window.gammaUsbEvent = (e) => current?.onEvent(e);

  class NativePort {
    constructor(info) { this.info = info; this.readable = null; this.writable = null; }
    getInfo() { return { usbVendorId: this.info.vid, usbProductId: this.info.pid }; }
    async open({ baudRate = 115200 } = {}) {
      current = this;
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('No answer to the USB permission request.')), 60000);
        this.opened = (err) => { clearTimeout(timer); if (err) reject(new Error(err)); else resolve(); };
        window.GammaUsb.open(this.info.id, baudRate);
      });
      this.readable = new ReadableStream({ start: (c) => { this.ctrl = c; }, cancel: () => { this.ctrl = null; } });
      this.writable = new WritableStream({ write: (chunk) => {
        for (let i = 0; i < chunk.length; i += 4096) {
          const err = window.GammaUsb.write(btoa(String.fromCharCode(...chunk.subarray(i, i + 4096))));
          if (err) throw new Error(err);
        }
      } });
    }
    onEvent(e) {
      if (e.type === 'open') { this.opened?.(e.error); this.opened = null; }
      else if (e.type === 'data' && this.ctrl) this.ctrl.enqueue(Uint8Array.from(atob(e.b64), (c) => c.charCodeAt(0)));
      else if (e.type === 'lost') { const c = this.ctrl; this.ctrl = null; try { c?.error(new DOMException('The board was unplugged.', 'NetworkError')); } catch { /* closed */ } }
    }
    async setSignals({ dataTerminalReady, requestToSend }) {
      const err = window.GammaUsb.setSignals(dataTerminalReady === undefined ? -1 : Number(dataTerminalReady), requestToSend === undefined ? -1 : Number(requestToSend));
      if (err) throw new Error(err);
    }
    async setBaudRate(baud) { const err = window.GammaUsb.setBaud(baud); if (err) throw new Error(err); }
    async close() { const c = this.ctrl; this.ctrl = null; try { c?.close(); } catch { /* already */ } this.readable = this.writable = null; window.GammaUsb.close(); }
  }

  const native = () => Boolean(window.GammaUsb);
  const supported = () => native() || Boolean(navigator.serial);

  async function choosePort() {
    if (!native()) {
      try { return await navigator.serial.requestPort(); } catch { throw new Error('No board was chosen.'); }
    }
    const list = JSON.parse(window.GammaUsb.list());
    if (!list.length) throw new Error('No board found. Check the cable (it must carry data, not only power) and that your phone supports USB OTG.');
    return new NativePort(list[0]);
  }
  // After a reset the board can come back as a new USB device.
  async function samePort(port) {
    if (!native()) {
      const { usbVendorId, usbProductId } = port.getInfo();
      return (await navigator.serial.getPorts()).find((p) => p.getInfo().usbVendorId === usbVendorId && p.getInfo().usbProductId === usbProductId) ?? port;
    }
    const list = JSON.parse(window.GammaUsb.list());
    return list.length ? new NativePort(list[0]) : null;
  }

  // ------------------------------------------------------------ flashing
  async function sha256(bytes) {
    return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');
  }
  async function loadFirmware(bases) {
    let last;
    for (const base of bases) {
      try {
        const get = async (f) => { const r = await fetch(`${base}firmware/${f}`, { cache: 'no-store' }); if (!r.ok) throw new Error(`HTTP ${r.status}`); return r; };
        const manifest = await (await get('manifest.json')).json();
        const parts = await Promise.all(manifest.parts.map(async (p) => {
          const data = new Uint8Array(await (await get(p.file)).arrayBuffer());
          if (data.length !== p.size || await sha256(data) !== p.sha256) throw new Error(`${p.file} arrived damaged`);
          return { data, address: p.offset, md5: p.md5 };
        }));
        return { version: manifest.version, parts };
      } catch (e) { last = e; }
    }
    throw new Error(`Could not download the firmware (${last?.message ?? 'no source'}).`);
  }

  async function flash(port, firmware, { erase = false, onStatus = () => {}, onProgress = () => {}, onLog = () => {} } = {}) {
    const transport = new EsptoolJs.Transport(port, false);
    const loader = new EsptoolJs.ESPLoader({ transport, baudrate: 460800, romBaudrate: 115200,
      terminal: { clean() {}, writeLine: (t) => onLog(t), write: (t) => onLog(t) } });
    try {
      onStatus('Connecting to the chip…');
      let chip;
      try { chip = await loader.main(); } catch (e) {
        throw new Error(`The board did not enter flashing mode. Hold BOOT, tap RESET, release BOOT, then try again. (${e.message || e})`);
      }
      if (!/ESP32-S3/i.test(chip)) throw new Error(`This is an ${chip}, but Gamma needs an ESP32-S3.`);
      // The speech files are the largest part and rarely change: leave them if the board already has them.
      const parts = [];
      for (const p of firmware.parts) {
        let same = false;
        if (!erase && p.md5 && p.data.length > 1e6 && p.address > 0x400000) { onStatus('Checking what is already installed…'); same = await loader.flashMd5sum(p.address, p.data.length).then((m) => m === p.md5, () => false); }
        if (!same) parts.push(p);
      }
      const total = parts.reduce((n, p) => n + p.data.length, 0);
      onStatus(erase ? 'Erasing, then writing. This can take two minutes…' : parts.length < firmware.parts.length ? 'Writing the firmware…' : 'Writing the firmware. This takes about two minutes…');
      await loader.writeFlash({ fileArray: parts, flashMode: 'keep', flashFreq: 'keep', flashSize: 'keep', eraseAll: erase, compress: true,
        reportProgress: (i, written, size) => {
          const before = parts.slice(0, i).reduce((n, p) => n + p.data.length, 0);
          onProgress((before + parts[i].data.length * (written / size)) / total);
        } });
      onProgress(1);
      onStatus('Restarting the board…');
      // BOOT released, then a real pulse on RESET (the library's own version never pulls it low).
      await transport.setDTR(false);
      await transport.setRTS(true);
      await new Promise((r) => setTimeout(r, 200));
      await transport.setRTS(false);
    } finally { try { await transport.disconnect(); } catch { /* the port may already be gone */ } }
  }

  // ------------------------------------------------------------ talking to the running firmware
  class BoardConsole {
    constructor(port) { this.port = port; this.waiting = new Map(); }
    async open() {
      await this.port.open({ baudRate: 115200 });
      this.alive = true;
      // Both lines released: a serial chip's auto-reset circuit must not hold the board in reset.
      try { await this.port.setSignals({ dataTerminalReady: false, requestToSend: false }); } catch { /* not every adapter has them */ }
      this.pump = this.read();
    }
    async read() {
      const reader = this.reader = this.port.readable.getReader();
      const dec = new TextDecoder(); let buf = '';
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let i;
          while ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
            const at = line.indexOf('@{');
            if (at < 0) continue;
            try { const m = JSON.parse(line.slice(at + 1)); this.waiting.get(m.re)?.(m); } catch { /* cut-off line */ }
          }
          if (buf.length > 20000) buf = '';
        }
      } catch { /* unplugged */ }
      this.alive = false;
      try { reader.releaseLock(); } catch { /* gone */ }
    }
    async ask(cmd, args = {}, timeout = 4000) {
      if (!this.alive) throw new Error('The board is not connected.');
      const w = this.port.writable.getWriter();
      const answer = new Promise((resolve, reject) => {
        const timer = setTimeout(() => { this.waiting.delete(cmd); reject(new Error('The board did not answer.')); }, timeout);
        this.waiting.set(cmd, (m) => { clearTimeout(timer); this.waiting.delete(cmd); if (m.error) reject(new Error(m.error)); else resolve(m); });
      });
      answer.catch(() => {});
      try { await w.write(new TextEncoder().encode(JSON.stringify({ cmd, ...args }) + '\n')); } finally { w.releaseLock(); }
      return answer;
    }
    async close() { this.alive = false; try { await this.reader?.cancel(); await this.pump; } catch { /* gone */ } try { await this.port.close(); } catch { /* gone */ } }
  }

  // Wait for Gamma to answer after a flash or when an already flashed board is plugged in.
  async function openConsole(port, seconds = 20) {
    const end = Date.now() + seconds * 1000;
    let last = new Error('The board did not come back.');
    while (Date.now() < end) {
      let con;
      try {
        const p = await samePort(port);
        if (p) {
          con = new BoardConsole(p);
          await con.open();
          for (let i = 0; i < 4; i++) { try { if ((await con.ask('info', {}, 1500)).gamma) return con; } catch (e) { last = e; } }
        }
      } catch (e) { last = e; }
      try { await con?.close(); } catch { /* retry */ }
      await new Promise((r) => setTimeout(r, 1000));
    }
    throw last;
  }

  return { supported, native, choosePort, loadFirmware, flash, openConsole };
})();
