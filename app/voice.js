/* Recording for the Voice page: microphone -> 16 kHz mono WAV, the format the speech model likes best.
   Stops by itself after two quiet seconds, or after 30 seconds. */
/* global window */
const GammaRecorder = (() => {
  const LIMIT = 30, RATE = 16000;

  function wav(samples) {
    const v = new DataView(new ArrayBuffer(44 + samples.length * 2));
    const put = (at, s) => [...s].forEach((c, i) => v.setUint8(at + i, c.charCodeAt(0)));
    put(0, 'RIFF'); v.setUint32(4, 36 + samples.length * 2, true); put(8, 'WAVEfmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, RATE, true); v.setUint32(28, RATE * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); put(36, 'data'); v.setUint32(40, samples.length * 2, true);
    samples.forEach((x, i) => v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, x)) * 32767, true));
    return new Blob([v], { type: 'audio/wav' });
  }

  function explain(e) {
    if (e.name === 'NotAllowedError') {
      const old = window.GammaApp && parseFloat(JSON.parse(window.GammaApp.info()).version) < 1.3;
      return new Error(old ? 'Update the Gamma app to use your voice: Settings, then Check for updates.' : 'Gamma may not use the microphone. Allow it in your browser or phone settings, then try again.');
    }
    if (e.name === 'NotFoundError') return new Error('No microphone was found on this device.');
    if (e.name === 'NotReadableError') return new Error('Another app is using the microphone.');
    return e;
  }

  // onLevel gets 0..1 many times a second. Returns { stop(), done: Promise<Blob | null> }: null when nothing was said.
  async function start({ onLevel = () => {} } = {}) {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('This browser cannot record. Use Chrome, Edge, Safari or the Gamma app.');
    let stream; try { stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } }); } catch (e) { throw explain(e); }
    const ctx = new AudioContext(), chunks = [], rec = new MediaRecorder(stream);
    await ctx.resume();
    const meter = ctx.createAnalyser(); meter.fftSize = 1024; ctx.createMediaStreamSource(stream).connect(meter);
    const buf = new Float32Array(meter.fftSize), began = performance.now();
    let floor = 0.01, spoke = 0, lastVoice = 0;
    rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    const ended = new Promise((r) => { rec.onstop = r; });
    const stop = () => { clearInterval(timer); if (rec.state !== 'inactive') rec.stop(); };
    const timer = setInterval(() => {
      meter.getFloatTimeDomainData(buf);
      const level = Math.sqrt(buf.reduce((a, x) => a + x * x, 0) / buf.length), now = performance.now();
      if (now - began < 300) floor = Math.max(0.004, Math.min(0.03, level));        // how noisy the room is
      if (level > floor * 2.5) { spoke++; lastVoice = now; }
      onLevel(Math.min(1, level * 8));
      if ((spoke > 3 && now - lastVoice > 2000) || now - began > LIMIT * 1000) stop();
    }, 60);
    rec.start(250);
    const done = (async () => {
      await ended;
      stream.getTracks().forEach((t) => t.stop());
      try {
        if (!chunks.length || performance.now() - began < 400) return null;
        const audio = await ctx.decodeAudioData(await new Blob(chunks, { type: rec.mimeType }).arrayBuffer());
        const off = new OfflineAudioContext(1, Math.max(1, Math.min(LIMIT * RATE, Math.ceil(audio.duration * RATE))), RATE);
        const src = off.createBufferSource(); src.buffer = audio; src.connect(off.destination); src.start();
        return wav((await off.startRendering()).getChannelData(0));
      } finally { ctx.close(); }
    })();
    return { stop, done };
  }
  return { start };
})();
