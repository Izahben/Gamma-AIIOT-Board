import crypto from 'node:crypto';


const sha256 = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');

export const newCode = () => crypto.randomBytes(8).toString('hex').toUpperCase();   // 64 bits
export const formatCode = (c) => c.replace(/(.{4})(?=.)/g, '$1-');
export const normalizeCode = (s) => String(s ?? '').replace(/[-\s]/g, '').toUpperCase();
export const isValidCode = (s) => /^[0-9A-F]{16}$/.test(s);
export const hashCode = (code) => sha256(code);

export const newSecret = () => crypto.randomBytes(32).toString('base64url');
export const hashSecret = (secret) => sha256(String(secret));
export const newBoardId = () => crypto.randomUUID();

export function secretMatches(secret, storedHash) {
  const a = Buffer.from(hashSecret(secret), 'hex');
  const b = Buffer.from(String(storedHash), 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
