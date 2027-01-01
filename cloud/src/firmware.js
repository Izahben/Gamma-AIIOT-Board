// The newest board firmware, from the same files that the website flashes over USB.
const PIECE = 8192, KEEP = 10 * 60_000;

export function createFirmware(assets, now = Date.now) {
  let info = null, infoAt = 0, bytes = null, bytesFor = '', bytesAt = 0;
  const get = async (name) => { const r = await assets.fetch(new Request(`https://assets.local/firmware/${name}`)); if (!r.ok) throw new Error(`firmware file ${name}: HTTP ${r.status}`); return r; };

  async function latest() {
    if (info && now() - infoAt < 60_000) return info;
    const m = await (await get('manifest.json')).json(), part = m.parts.find((p) => p.file === 'gamma.bin');
    info = { version: m.version, size: part.size, sha256: part.sha256, notes: Array.isArray(m.notes) ? m.notes : [] }; infoAt = now();
    return info;
  }

  // Pieces for the board: [2, offset (4 bytes, low first), bytes...]. null when that version is no longer the newest.
  async function pieces(version, at, n) {
    const f = await latest();
    if (version !== f.version || !Number.isInteger(at) || !Number.isInteger(n) || at < 0 || n < 1 || n > 16_384 || at >= f.size) return null;
    if (bytesFor !== f.sha256) { const all = new Uint8Array(await (await get('gamma.bin')).arrayBuffer()); if (all.length !== f.size) throw new Error('firmware size differs from its manifest'); bytes = all; bytesFor = f.sha256; }
    bytesAt = now();
    const out = [];
    for (let a = at; a < Math.min(at + n, f.size); a += PIECE) {
      const part = bytes.subarray(a, Math.min(a + PIECE, at + n, f.size)), m = new Uint8Array(5 + part.length);
      m[0] = 2; new DataView(m.buffer).setUint32(1, a, true); m.set(part, 5); out.push(m);
    }
    return out;
  }
  const tidy = () => { if (bytes && now() - bytesAt > KEEP) { bytes = null; bytesFor = ''; } };
  return { latest, pieces, tidy };
}
