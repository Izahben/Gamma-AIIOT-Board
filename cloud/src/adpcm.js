// IMA ADPCM: speech at a quarter of the size, simple enough for the board. 16 kHz mono in both directions.
// Frame: [1, step index, last sample (int16 LE), then two samples per byte, low half first]. Frames decode on their own.
const STEP = [7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449, 494,
  544, 598, 658, 724, 796, 876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635,
  13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767];
const MOVE = [-1, -1, -1, -1, 2, 4, 6, 8];
const step = (s, code) => {
  const size = STEP[s.index];
  let d = size >> 3; if (code & 4) d += size; if (code & 2) d += size >> 1; if (code & 1) d += size >> 2;
  s.last = Math.max(-32768, Math.min(32767, code & 8 ? s.last - d : s.last + d));
  s.index = Math.max(0, Math.min(88, s.index + MOVE[code & 7]));
  return s.last;
};

export function decode(frame) {                              // Uint8Array -> Int16Array, or null when it is not a frame
  if (frame.length < 5 || frame.length > 2052 || frame[0] !== 1 || frame[1] > 88) return null;
  const s = { index: frame[1], last: (frame[2] | frame[3] << 8) << 16 >> 16 }, out = new Int16Array((frame.length - 4) * 2);
  for (let i = 4, k = 0; i < frame.length; i++) { out[k++] = step(s, frame[i] & 15); out[k++] = step(s, frame[i] >> 4); }
  return out;
}

export function createEncoder(samplesPerFrame = 1024) {
  const s = { index: 0, last: 0 }; let rest = new Int16Array(0);
  const one = (x) => {
    let diff = x - s.last, code = 0, size = STEP[s.index];
    if (diff < 0) { code = 8; diff = -diff; }
    if (diff >= size) { code |= 4; diff -= size; } size >>= 1;
    if (diff >= size) { code |= 2; diff -= size; } size >>= 1;
    if (diff >= size) code |= 1;
    step(s, code); return code;
  };
  const frame = (pcm) => {
    const out = new Uint8Array(4 + pcm.length / 2); out[0] = 1; out[1] = s.index; out[2] = s.last & 255; out[3] = s.last >> 8 & 255;
    for (let i = 0; i < pcm.length; i += 2) { const low = one(pcm[i]); out[4 + i / 2] = low | one(pcm[i + 1]) << 4; }
    return out;
  };
  return {
    push(pcm) {
      const all = new Int16Array(rest.length + pcm.length); all.set(rest); all.set(pcm, rest.length);
      const out = []; let at = 0;
      for (; at + samplesPerFrame <= all.length; at += samplesPerFrame) out.push(frame(all.subarray(at, at + samplesPerFrame)));
      rest = all.slice(at); return out;
    },
    flush() { if (!rest.length) return []; const p = new Int16Array(rest.length + (rest.length & 1)); p.set(rest); rest = new Int16Array(0); return [frame(p)]; },
  };
}

// Any rate to 16 kHz, keeping its place between calls. Averages neighbours first, enough for speech.
export function createResampler(from, to = 16000) {
  if (from === to) return (pcm) => pcm;
  let pos = 0, last = 0;
  return (pcm) => {
    const ratio = from / to, out = [];
    const at = (i) => (i < 0 ? last : pcm[i]);
    while (pos < pcm.length - 1) { const i = Math.floor(pos), f = pos - i; out.push((at(i - 1) + at(i) * 2 + at(i + 1)) / 4 * (1 - f) + (at(i) + at(i + 1)) / 2 * f); pos += ratio; }
    pos -= pcm.length; last = pcm.at(-1) ?? last;
    return Int16Array.from(out, Math.round);
  };
}
