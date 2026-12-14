// Where the Claude API key lives. It is never stored in books.db (so it never goes into backups or
// the extra backup copy), never sent back to the screen in full, and never written to the logs.
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/** Encrypts the key with the operating system's own store (Windows DPAPI via Electron safeStorage). */
export interface SecretBox {
  encrypt(plain: string): Buffer;
  decrypt(data: Buffer): string;
}

export interface KeyStore {
  get(): string | null;
  set(key: string): void;
  clear(): void;
  /** Safe to show: whether a key is saved, its last 4 characters, and whether it is encrypted. */
  status(): { saved: boolean; last4: string | null; encrypted: boolean };
}

export function memoryKeyStore(initial: string | null = null): KeyStore {
  let key = initial;
  return {
    get: () => key,
    set: (k) => void (key = k),
    clear: () => void (key = null),
    status: () => ({ saved: !!key, last4: key ? key.slice(-4) : null, encrypted: false }),
  };
}

const FILE = 'claude-api-key.dat';

/**
 * Keeps the key in a small file in `dir` (the app's own settings folder on Windows, not the books folder).
 * With a SecretBox the file is encrypted for this Windows user; without one it is plain text readable only by this user.
 */
export function fileKeyStore(dir: string, box?: SecretBox): KeyStore {
  const file = path.join(dir, FILE);
  let cache: string | null | undefined;
  const read = (): string | null => {
    if (cache !== undefined) return cache;
    if (!existsSync(file)) return (cache = null);
    try {
      const raw = readFileSync(file);
      if (raw.subarray(0, 4).toString() === 'ENC1') cache = box ? box.decrypt(raw.subarray(4)) : null;
      else cache = raw.toString('utf8').trim() || null;
    } catch {
      cache = null;
    }
    return cache;
  };
  return {
    get: read,
    set(k) {
      mkdirSync(dir, { recursive: true });
      const data = box ? Buffer.concat([Buffer.from('ENC1'), box.encrypt(k)]) : Buffer.from(k, 'utf8');
      writeFileSync(file, data, { mode: 0o600 });
      try {
        chmodSync(file, 0o600);
      } catch {
        /* Windows: permissions come from the user profile folder */
      }
      cache = k;
    },
    clear() {
      rmSync(file, { force: true });
      cache = null;
    },
    status() {
      const k = read();
      return { saved: !!k, last4: k ? k.slice(-4) : null, encrypted: !!box };
    },
  };
}

/** "sk-ant-…" keys only; catches pasting the wrong thing (a Console URL, a key with spaces). */
export function checkKeyShape(k: string): string | null {
  const key = k.trim();
  if (!key) return 'Paste the API key';
  if (/\s/.test(key)) return 'The key has spaces in it. Copy it again from the Claude Console.';
  if (!key.startsWith('sk-ant-')) return 'That does not look like a Claude API key. Keys start with sk-ant-.';
  if (key.length < 30) return 'That key is too short. Copy the whole key from the Claude Console.';
  return null;
}
