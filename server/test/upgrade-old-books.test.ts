import { describe, it, expect } from 'vitest';
import { copyFileSync, mkdtempSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { openDb, audit } from '../src/db/index.js';
import { start } from '../src/index.js';

/**
 * Books files made by released versions (fixtures were created by running v0.1.1 and v0.2.1 themselves:
 * purchase with a lot, sales that drive a lot negative, challan, quotation, receipt, bank lines).
 * v0.3.0 failed to open such books: "table audit_log has no column named user_name".
 */
const fixtures = ['books-v0.1.1.db', 'books-v0.2.1.db'];

function copyFixture(name: string, dir = mkdtempSync(join(tmpdir(), 'ssb-up-'))) {
  const file = join(dir, 'books.db');
  copyFileSync(join(__dirname, 'fixtures', name), file);
  return { dir, file };
}

const totals = (db: Database.Database) => ({
  docs: db.prepare('SELECT COUNT(*) n, SUM(total) t FROM documents').get(),
  gl: db.prepare('SELECT account_id, SUM(debit) - SUM(credit) b FROM gl_entries GROUP BY 1 ORDER BY 1').all(),
  stock: db.prepare('SELECT item_id, location_id, ROUND(SUM(qty), 3) q, ROUND(SUM(qty * rate)) v FROM stock_entries GROUP BY 1, 2 ORDER BY 1, 2').all(),
  parties: db.prepare('SELECT id, code, name FROM parties ORDER BY id').all(),
  items: db.prepare('SELECT id, code, name FROM items ORDER BY id').all(),
});

describe('opening books made by older versions', () => {
  for (const name of fixtures) {
    it(`${name} upgrades in place without changing the accounts or stock`, () => {
      const { file } = copyFixture(name);
      const raw = new Database(file, { readonly: true });
      const before = totals(raw);
      expect(raw.pragma('user_version', { simple: true })).toBeLessThan(6);
      raw.close();

      const db = openDb(file);
      expect(db.pragma('user_version', { simple: true })).toBe(6);
      const cols = (db.prepare('PRAGMA table_info(audit_log)').all() as { name: string }[]).map((c) => c.name);
      expect(cols).toContain('user_name');
      const pcols = (db.prepare('PRAGMA table_info(parties)').all() as { name: string }[]).map((c) => c.name);
      expect(pcols).toEqual(expect.arrayContaining(['is_director', 'bank_match']));
      expect(totals(db)).toEqual(before);
      expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
      expect(db.pragma('foreign_key_check')).toEqual([]);
      audit(db, 'test', 'x', 1, { ok: true });
      db.close();

      // Opening again changes nothing more.
      const again = openDb(file);
      expect(totals(again)).toEqual(before);
      again.close();
    });
  }

  it('the app starts on old books, keeps a copy from before the upgrade, and serves the main screens', async () => {
    const { dir } = copyFixture('books-v0.2.1.db');
    const s = await start({ dataDir: dir, port: 0, webDir: join(dir, 'no-web') });
    try {
      for (const url of ['/api/dashboard', '/api/documents?doc_type=SALES_INVOICE', '/api/reports/trial-balance', '/api/stock/summary', '/api/audit-log', '/api/director', '/api/directors', '/api/directors/unassigned/ledger']) {
        const r = await s.app.inject({ url });
        expect(r.statusCode, url).toBeLessThan(500);
      }
    } finally {
      await s.stop({ backup: false });
    }
    const safety = readdirSync(join(dir, 'backups')).filter((f) => f.startsWith('books-safety-before-upgrade-'));
    expect(safety).toHaveLength(1);
    const copy = new Database(join(dir, 'backups', safety[0]), { readonly: true });
    expect(copy.pragma('user_version', { simple: true })).toBe(4);
    copy.close();

    // Second start with the same version: no new upgrade copy.
    const s2 = await start({ dataDir: dir, port: 0, webDir: join(dir, 'no-web') });
    await s2.stop({ backup: false });
    expect(readdirSync(join(dir, 'backups')).filter((f) => f.startsWith('books-safety-before-upgrade-'))).toHaveLength(1);
  });
});
