import { describe, it, expect } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb } from '../src/db/index.js';

describe('lots schema upgrade', () => {
  it('adds trace_code to books that reached user_version 6 before trace codes existed', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'ssb-')), 'books.db');
    let db = openDb(file);
    db.exec('DROP INDEX IF EXISTS ix_lines_trace_code; ALTER TABLE document_lines DROP COLUMN trace_code');
    db.prepare("DELETE FROM settings WHERE key = 'trace_secret'").run();
    expect(db.pragma('user_version', { simple: true })).toBe(6);
    db.close();
    db = openDb(file);
    const cols = (db.prepare('PRAGMA table_info(document_lines)').all() as { name: string }[]).map((c) => c.name);
    expect(cols).toContain('trace_code');
    expect(db.prepare("SELECT value FROM settings WHERE key = 'trace_secret'").get()).toBeTruthy();
    db.close();
  });
});
