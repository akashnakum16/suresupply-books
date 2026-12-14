// Recovery copies: while a form has unsaved changes, its contents are written to localStorage
// every second or so. If the app closes or crashes before Save, the copy is offered back the
// next time that form is opened. A successful save, or choosing Discard, removes it.

export interface RecoveryCopy<T> {
  savedAt: number;
  /** JSON of what the server had when editing started. If the server copy changed since, the recovery is stale. */
  base: string;
  data: T;
}

const PREFIX = 'books.recovery.';
/**
 * Each company keeps its own recovery copies (Settings > Companies): a new invoice typed in one
 * company is never offered in another. The first company uses no scope, as before companies.
 */
let scope = '';
export function setRecoveryScope(companyId: string | null | undefined) {
  scope = !companyId || companyId === 'default' ? '' : `co.${companyId}.`;
}
/** Copies older than this are dropped on startup. */
export const MAX_AGE_MS = 30 * 24 * 3600 * 1000;

type KV = Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'key' | 'length'>;

const store = (): KV | null => {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
};

export function writeRecovery<T>(key: string, data: T, base: string, kv: KV | null = store(), now = Date.now()) {
  if (!kv) return;
  try {
    kv.setItem(PREFIX + scope + key, JSON.stringify({ savedAt: now, base, data } satisfies RecoveryCopy<T>));
  } catch {
    /* storage full: recovery is best effort */
  }
}

export function readRecovery<T>(key: string, kv: KV | null = store()): RecoveryCopy<T> | null {
  if (!kv) return null;
  try {
    const raw = kv.getItem(PREFIX + scope + key);
    if (!raw) return null;
    const v = JSON.parse(raw) as RecoveryCopy<T>;
    return v && typeof v.savedAt === 'number' && 'data' in v ? v : null;
  } catch {
    return null;
  }
}

export function clearRecovery(key: string, kv: KV | null = store()) {
  kv?.removeItem(PREFIX + scope + key);
}

/**
 * The copy to offer when a form opens, or null. `base` is JSON of what the server has now and
 * `current` is JSON of the form as loaded. Nothing is offered if the copy equals what is loaded,
 * or if the record was changed elsewhere after the copy was taken (it would overwrite newer work).
 */
export function recoverable<T>(key: string, base: string, current: string, toJson: (d: T) => string, kv: KV | null = store()): RecoveryCopy<T> | null {
  const r = readRecovery<T>(key, kv);
  if (!r) return null;
  if (r.base !== base || toJson(r.data) === current) {
    clearRecovery(key, kv);
    return null;
  }
  return r;
}

export function pruneRecovery(kv: KV | null = store(), now = Date.now()) {
  if (!kv) return;
  const keys: string[] = [];
  for (let i = 0; i < kv.length; i++) {
    const k = kv.key(i);
    if (k?.startsWith(PREFIX)) keys.push(k);
  }
  for (const k of keys) {
    // Read directly, not through readRecovery, so other companies' copies are judged by age too.
    let r: RecoveryCopy<unknown> | null = null;
    try {
      r = JSON.parse(kv.getItem(k) ?? 'null');
    } catch {
      r = null;
    }
    if (!r || typeof r.savedAt !== 'number' || now - r.savedAt > MAX_AGE_MS) kv.removeItem(k);
  }
}
