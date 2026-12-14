import { describe, it, expect } from 'vitest';
import { createSaveStore } from './store';
import { MAX_AGE_MS, clearRecovery, pruneRecovery, readRecovery, recoverable, setRecoveryScope, writeRecovery } from './recovery';

class MemStorage {
  private m = new Map<string, string>();
  get length() {
    return this.m.size;
  }
  key(i: number) {
    return [...this.m.keys()][i] ?? null;
  }
  getItem(k: string) {
    return this.m.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.m.set(k, v);
  }
  removeItem(k: string) {
    this.m.delete(k);
  }
}

describe('save store', () => {
  it('tracks dirty screens and tells the desktop shell', () => {
    const sent: string[][] = [];
    const s = createSaveStore((l) => sent.push(l));
    let changes = 0;
    s.subscribe(() => changes++);
    s.setDirty('a', 'Tax Invoice (new)');
    s.setDirty('a', 'Tax Invoice (new)'); // no change, no event
    s.setDirty('b', 'Settings');
    expect(s.isDirty()).toBe(true);
    expect(s.labels()).toEqual(['Tax Invoice (new)', 'Settings']);
    s.setDirty('a', null);
    s.setDirty('a', null);
    expect(sent).toEqual([['Tax Invoice (new)'], ['Tax Invoice (new)', 'Settings'], ['Settings']]);
    expect(changes).toBe(3);
    s.markSaved('Settings', 1000);
    expect(s.get().lastSavedAt).toBe(1000);
  });
});

describe('recovery copies', () => {
  const json = (d: { n: number }) => JSON.stringify(d);

  it('offers a copy that differs from what was loaded', () => {
    const kv = new MemStorage();
    writeRecovery('SALES_INVOICE:new', { n: 2 }, 'new', kv, 5);
    const r = recoverable('SALES_INVOICE:new', 'new', json({ n: 1 }), json, kv);
    expect(r?.data).toEqual({ n: 2 });
    expect(r?.savedAt).toBe(5);
  });

  it('drops a copy that matches the form, or whose record changed since', () => {
    const kv = new MemStorage();
    writeRecovery('k', { n: 1 }, 'v1', kv);
    expect(recoverable('k', 'v1', json({ n: 1 }), json, kv)).toBeNull();
    expect(readRecovery('k', kv)).toBeNull();
    writeRecovery('k', { n: 3 }, 'v1', kv);
    expect(recoverable('k', 'v2', json({ n: 1 }), json, kv)).toBeNull();
    expect(readRecovery('k', kv)).toBeNull();
  });

  it('clears on save and prunes old or broken copies', () => {
    const kv = new MemStorage();
    writeRecovery('a', { n: 1 }, 'x', kv, 0);
    writeRecovery('b', { n: 1 }, 'x', kv, MAX_AGE_MS);
    kv.setItem('books.recovery.c', '{broken');
    kv.setItem('other', 'kept');
    pruneRecovery(kv, MAX_AGE_MS + 10);
    expect(readRecovery('a', kv)).toBeNull();
    expect(readRecovery('b', kv)).not.toBeNull();
    expect(kv.getItem('books.recovery.c')).toBeNull();
    expect(kv.getItem('other')).toBe('kept');
    clearRecovery('b', kv);
    expect(readRecovery('b', kv)).toBeNull();
  });

  it('keeps each company copies apart, and prunes them all by age', () => {
    const kv = new MemStorage();
    writeRecovery('new-SALES_INVOICE', { n: 1 }, 'x', kv, 0);
    setRecoveryScope('patel-engineering');
    expect(readRecovery('new-SALES_INVOICE', kv)).toBeNull();
    writeRecovery('new-SALES_INVOICE', { n: 2 }, 'x', kv, MAX_AGE_MS);
    expect(readRecovery<{ n: number }>('new-SALES_INVOICE', kv)?.data.n).toBe(2);
    pruneRecovery(kv, MAX_AGE_MS + 10);
    expect(readRecovery('new-SALES_INVOICE', kv)).not.toBeNull();
    setRecoveryScope('default');
    expect(readRecovery('new-SALES_INVOICE', kv)).toBeNull(); // the first company's old copy was pruned
    expect(kv.getItem('books.recovery.co.patel-engineering.new-SALES_INVOICE')).not.toBeNull();
  });
});
