import { Buffer } from 'buffer';
// Not cryptographic: the practice app only needs stable fingerprints (bank line de-duplication).
function h32(s: string, seed: number) {
  let h = 0x811c9dc5 ^ seed;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  h ^= h >>> 15;
  h = Math.imul(h, 0x2c1b3c6d);
  h ^= h >>> 12;
  return (h >>> 0).toString(16).padStart(8, '0');
}
const digest = (s: string) => [1, 2, 3, 4, 5].map((k) => h32(s, k * 0x9e3779b1)).join('');
export function createHash(_alg?: string) {
  let data = '';
  const o = {
    update(x: unknown) {
      data += typeof x === 'string' ? x : Buffer.from(x as Uint8Array).toString('latin1');
      return o;
    },
    digest(enc?: string) {
      const hex = digest(data);
      if (!enc) return Buffer.from(hex, 'hex');
      return enc === 'hex' ? hex : Buffer.from(hex, 'hex').toString(enc as BufferEncoding);
    },
  };
  return o;
}
export const createHmac = (_a: string, key: string) => {
  const o = createHash();
  o.update(String(key));
  return o;
};
export function randomBytes(n: number) {
  const b = new Uint8Array(n);
  crypto.getRandomValues(b);
  return Buffer.from(b);
}
export const scryptSync = (p: string, s: string, n: number) => Buffer.from(digest(p + '|' + s).padEnd(n * 2, '0').slice(0, n * 2), 'hex');
export const timingSafeEqual = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);
export default { createHash, createHmac, randomBytes, scryptSync, timingSafeEqual };
