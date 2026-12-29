// Turns a wake word into the sounds the board's speech model listens for. No training: the model knows English sounds,
// so any word works once it is spelled in them.

// ARPAbet sound -> the model's letter (from Espressif's esp-sr/tool/multinet_g2p.py)
const SOUND = { AE: 'a', N: 'N', OW: 'b', V: 'V', AH: 'c', L: 'L', F: 'F', EY: 'd', S: 'S', B: 'B', R: 'R', AO: 'e', D: 'D', EH: 'f', IH: 'g', G: 'G', HH: 'h', K: 'K', W: 'W',
  AY: 'i', T: 'T', M: 'M', Z: 'Z', DH: 'j', ER: 'k', P: 'P', NG: 'l', IY: 'm', AA: 'n', Y: 'Y', UW: 'o', CH: 'p', JH: 'q', ZH: 'r', SH: 's', AW: 't', OY: 'u', TH: 'v', UH: 'w' };
const VOWELS = /[abcdefgikmnotuw]/g;

// Words tested on the real model with 13 machine voices (cloud/tools/voice-check.mjs). sure: the pass mark, because every
// word scores in its own range.
export const PRESETS = {
  Gamma: { sounds: ['GaMc', 'GnMc', 'GcMc'], sure: 0.18 }, Computer: { sounds: ['KcMPYoTk', 'KnMPYoTc'], sure: 0.07 }, Jarvis: { sounds: ['qnRVgS', 'qnVgS'], sure: 0.06 },
  Atlas: { sounds: ['aTLcS'], sure: 0.055 }, Zara: { sounds: ['ZnRc', 'ZaRc'], sure: 0.07 }, Friday: { sounds: ['FRiDd', 'FRiDm'], sure: 0.025 }, Titan: { sounds: ['TiTcN'], sure: 0.025 },
};
const SURE_NEW = 0.045;        // for a word nobody measured; the sensitivity setting moves it

export const cleanWord = (w) => (typeof w === 'string' && /^[A-Za-z][A-Za-z' -]{1,19}$/.test(w.trim()) ? w.trim().replace(/\s+/g, ' ') : null);

export function toSounds(arpabet) {
  const out = [];
  for (const line of Array.isArray(arpabet) ? arpabet.slice(0, 6) : []) {
    if (typeof line !== 'string') continue;
    const s = line.toUpperCase().split('|').map((w) => w.trim().split(/\s+/).map((p) => SOUND[p.replace(/[0-2]$/, '')] ?? '?').join('')).join(' ').trim();
    if (s && !s.includes('?') && s.length <= 30 && !out.includes(s)) out.push(s);
  }
  return out.slice(0, 3);
}

export const longEnough = (s) => (s.match(VOWELS) ?? []).length >= 2 && s.replace(/ /g, '').length >= 4;

const ASK = `You write pronunciations in ARPAbet. Answer with only a JSON array of 1 to 3 strings: the ways the given word or name is said in English,
most common first, then how a West African English speaker says it if that differs. Separate sounds with spaces and words with " | ". No stress digits.
Example for "gamma": ["G AE M AH","G AA M AH"]. Example for "hello rosie": ["HH AH L OW | R OW Z IY"].`;

// -> { sounds, sure } or { error }
export async function soundsFor(word, providers) {
  const preset = Object.keys(PRESETS).find((k) => k.toLowerCase() === word.toLowerCase());
  if (preset) return PRESETS[preset];
  for (const p of providers) {
    const { message } = await p.run({ messages: [{ role: 'system', content: ASK }, { role: 'user', content: word }], temperature: 0 });
    let list; try { list = JSON.parse(/\[[\s\S]*?\]/.exec(String(message?.content))[0]); } catch { continue; }
    const sounds = toSounds(list);
    if (!sounds.length) continue;
    const good = sounds.filter(longEnough);
    return good.length ? { sounds: good, sure: SURE_NEW } : { error: `"${word}" is too short: the board would wake up by mistake. Pick a word with two or more syllables.` };
  }
  return { error: 'Could not work out how that word sounds. Try another spelling, or try again.' };
}
