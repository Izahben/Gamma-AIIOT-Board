// Scrub obvious personal data and secrets before text goes into logs and traces.
// This is a safety net for logs, not a privacy guarantee for what the AI provider receives.
const RULES = [
  [/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g, '[token]'],
  [/\b(?:sk|pk|sb|gsk|AIza)[-_A-Za-z0-9]{16,}\b/g, '[key]'],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]'],
  [/\b(?:\d[ -]?){13,19}\b/g, '[number]'],
  [/(?<!\w)\+?\d[\d\s().-]{8,}\d\b/g, '[phone]'],
];

export function redact(text) {
  let out = String(text ?? '');
  for (const [re, label] of RULES) out = out.replace(re, label);
  return out;
}

export function redactJson(value, max = 600) {
  let s;
  try { s = JSON.stringify(value); } catch { s = String(value); }
  s = redact(s ?? '');
  return s.length > max ? s.slice(0, max) + '…' : s;
}
