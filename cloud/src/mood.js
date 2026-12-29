// The face the board shows. Clear cases by simple rules at once; anything else by a quick question to the AI.
export const MOODS = ['neutral', 'happy', 'laughing', 'sad', 'curious', 'surprised', 'angry', 'love', 'sleepy', 'confused', 'wink', 'cool'];

const RULES = [
  ['sleepy', /\b(go(ing)? to (sleep|bed)|good ?night|sleep (well|tight|now)|(i'?m|you'?re|so|feel(ing)?) (tired|sleepy)|take a nap)\b/i],
  ['love', /\b(i love (you|u)|love you too|i like you|you'?re (the best|amazing|awesome|cute|beautiful))\b/i],
  ['laughing', /\b(ha(ha)+|lol|funny|hilarious|tell me a joke|another joke)\b/i],
  ['angry', /\b(stupid|idiot|shut up|i hate you|you'?re useless)\b/i],
  ['sad', /\b(i'?m (sad|lonely|sorry)|so sad|passed away|died|i failed|heart ?broken|unfortunately|sorry to hear)\b/i],
  ['surprised', /\b(wow|no way|really\?|oh my god|unbelievable|guess what)\b/i],
  ['happy', /\b(thank(s| you)|well done|good (job|morning|afternoon|evening)|happy|great news|congrat\w*|i passed|i won|hello|hi there)\b/i],
  ['confused', /\b(didn'?t (catch|understand|hear)|say (that|it) again|not sure what you mean|which (device|one) do you mean)\b/i],
  ['cool', /\b(robot|build|engineer|code|circuit)\w*\b.*\b(cool|awesome|nice)\b/i],
];
export const ruleMood = (text) => RULES.find(([, re]) => re.test(String(text ?? '')))?.[0] ?? null;

export async function aiMood(question, answer, providers) {
  const messages = [{ role: 'system', content: `A small robot shows one facial expression while it talks. Pick the best one for its answer. Reply with one word only: ${MOODS.join(', ')}. Use neutral only when nothing else fits; a question about facts or how things work is curious.` },
    { role: 'user', content: `Person: ${String(question).slice(0, 300)}\nRobot: ${String(answer).slice(0, 300)}` }];
  for (const p of providers.slice(0, 2)) {
    const out = await p.run({ messages, temperature: 0 }).catch(() => null);
    const word = MOODS.find((m) => new RegExp(`\\b${m}\\b`, 'i').test(String(out?.message?.content ?? '')));
    if (word) return word;
  }
  return null;
}
