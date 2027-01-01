// Hears where somebody starts and stops speaking, also in a noisy room. It never trusts a fixed loudness: speech goes up
// and down all the time and noise does not, so the quietest moments of the last seconds show how loud the room itself is.
const RATE = 16_000, STEP = 512;                            // looks at 32 ms at a time
const MS = STEP / RATE * 1000, MEMORY = 80, BEFORE = 32, LEARN = 10;     // 2.5 s to learn the room, one second kept from before the first word

export function createEars() {
  let rest = new Int16Array(0), x1 = 0, y1 = 0, x2 = 0, y2 = 0, recent = [], before = [], run = 0, peaks = [];
  const ears = { talking: false, quiet: 0, length: 0, noise: 0, level: 0, sound: [], reset() { Object.assign(ears, { talking: false, quiet: 0, length: 0, sound: [] }); before = []; peaks = []; run = 0; } };

  // Loudness without the rumble of fans, generators and mains hum (two gentle high-pass steps at 200 Hz).
  function loudness(pcm) {
    let e = 0; const a = 0.927;
    for (const x of pcm) { y1 = a * (y1 + x - x1); x1 = x; y2 = a * (y2 + y1 - x2); x2 = y1; e += y2 * y2; }
    return Math.sqrt(e / pcm.length);
  }

  function step(pcm) {
    const level = ears.level = loudness(pcm);
    recent.push(level); if (recent.length > MEMORY) recent.shift();
    const sorted = [...recent].sort((a, b) => a - b), low = sorted[Math.floor(sorted.length / 10)];
    const noise = ears.noise = low;
    if (ears.talking) { peaks.push(level); if (peaks.length > 60) peaks.shift(); }
    if (!ears.talking) {
      before.push({ pcm, level }); if (before.length > BEFORE) before.shift();
      if (recent.length < LEARN) return false;
      // Looks back over the whole last second: a word said at once is only recognised when the silence after it is known.
      let found = -1, row = 0; before.forEach((b, i) => { row = b.level > Math.max(130, noise * 2) ? row + 1 : 0; if (row >= 4) found = i; });
      if (found < 0) return false;
      ears.talking = true; ears.sound = before.map((b) => b.pcm); ears.length = before.length * MS; ears.quiet = (before.length - 1 - found) * MS;
      peaks = before.map((b) => b.level); before = []; run = ears.quiet ? 0 : 4;
      return true;
    }
    const voice = level > Math.max(90, noise * 1.7, Math.max(...peaks) * 0.12);
    run = voice ? run + 1 : 0;
    ears.sound.push(pcm); ears.length += MS;
    ears.quiet = run >= 2 ? 0 : ears.quiet + MS;              // one click is not a word
    return false;
  }

  ears.push = (pcm) => {                                      // true when somebody starts to speak
    const all = new Int16Array(rest.length + pcm.length); all.set(rest); all.set(pcm, rest.length);
    let at = 0, began = false; for (; at + STEP <= all.length; at += STEP) began = step(all.slice(at, at + STEP)) || began;
    rest = all.slice(at); return began;
  };
  return ears;
}
