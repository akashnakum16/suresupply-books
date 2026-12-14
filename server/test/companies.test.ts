import { describe, it, expect } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { start } from '../src/index.js';
import { addCompany, companyDir, moveCompanies, readRegistry, setCurrentCompany, slugify, updateCompany, REGISTRY_FILE } from '../src/system/companies.js';

const tmp = () => mkdtempSync(path.join(os.tmpdir(), 'books-co-'));

describe('company registry', () => {
  it('always lists the default company, in the data folder itself, without writing anything', () => {
    const dir = tmp();
    const reg = readRegistry(dir, { name: 'Sure Supply' });
    expect(reg.current).toBe('default');
    expect(reg.companies).toHaveLength(1);
    expect(reg.companies[0]).toMatchObject({ id: 'default', name: 'Sure Supply', folder: '.' });
    expect(companyDir(dir, reg.companies[0])).toBe(dir);
    expect(existsSync(path.join(dir, REGISTRY_FILE))).toBe(false);
  });

  it('adds companies with fresh books in their own folders, renames and chooses one', () => {
    const dir = tmp();
    const a = addCompany(dir, { name: 'Shree Ganesh Traders', gstin: '24AAACR5055K1ZD', fy_start: '2026-04-01' });
    expect(a.id).toBe('shree-ganesh-traders');
    expect(a.folder).toBe('companies/shree-ganesh-traders');
    expect(existsSync(path.join(dir, 'companies', 'shree-ganesh-traders', 'books.db'))).toBe(true);
    expect(() => addCompany(dir, { name: 'shree ganesh traders' })).toThrow(/already a company/);
    expect(() => addCompany(dir, { name: 'Bad GST', gstin: '12345' })).toThrow(/looks wrong/);
    expect(() => addCompany(dir, { name: '' })).toThrow(/name/);
    expect(slugify('  M/s. Patel & Sons!! ')).toBe('m-s-patel-sons');

    updateCompany(dir, a.id, { name: 'Shree Ganesh Traders LLP' });
    expect(() => setCurrentCompany(dir, 'nope')).toThrow(/not found/);
    setCurrentCompany(dir, a.id);
    const reg = JSON.parse(readFileSync(path.join(dir, REGISTRY_FILE), 'utf8'));
    expect(reg.current).toBe(a.id);
    expect(reg.companies.map((c: { name: string }) => c.name)).toEqual(['My Company', 'Shree Ganesh Traders LLP']);
  });

  it('start() on a company folder opens its own fresh books, with its own backups and settings', async () => {
    const base = tmp();
    // The default company has some data of its own.
    const d = await start({ dataDir: base, port: 0, webDir: path.join(base, 'no-web') });
    d.db.prepare("INSERT INTO parties(code, name, is_customer) VALUES ('C1', 'Default Co Customer', 1)").run();
    await d.stop();

    const c = addCompany(base, { name: 'Second Co', gstin: '27AAACR5055K1Z7', state_code: '27', fy_start: '2025-04-01' });
    const s = await start({ dataDir: companyDir(base, c), registryDir: base, port: 0, webDir: path.join(base, 'no-web') });
    try {
      expect((s.db.prepare('SELECT COUNT(*) n FROM parties').get() as { n: number }).n).toBe(0);
      const settings = (await s.app.inject({ method: 'GET', url: '/api/settings' })).json();
      expect(settings).toMatchObject({ company_name: 'Second Co', gstin: '27AAACR5055K1Z7', state_code: '27', state: 'Maharashtra', fy_start: '2025-04-01' });
      expect(s.backupDir).toBe(path.join(base, 'companies', 'second-co', 'backups'));
      const list = (await s.app.inject({ method: 'GET', url: '/api/companies' })).json();
      expect(list.current_id).toBe('second-co');
      expect(list.companies.find((x: { id: string }) => x.id === 'second-co').last_opened).toBeTruthy();
      // Choosing the default company again is recorded for the next start.
      expect((await s.app.inject({ method: 'POST', url: '/api/companies/default/open' })).json()).toMatchObject({ ok: true, restart: true });
      expect(readRegistry(base).current).toBe('default');
      // Phones cannot switch the office computer's books.
      expect((await s.app.inject({ method: 'POST', url: '/api/companies/default/open', remoteAddress: '192.168.1.5' })).statusCode).toBe(403);
    } finally {
      await s.stop();
    }
    expect(existsSync(path.join(base, 'books.db'))).toBe(true); // the default books never moved
  });

  it('moving the books folder brings the other companies along', () => {
    const from = tmp();
    const to = tmp();
    const c = addCompany(from, { name: 'Moved Co' });
    writeFileSync(path.join(from, 'books.db'), ''); // the default company's file is moved by moveDataFolder
    expect(moveCompanies(from, to).ok).toBe(true);
    expect(existsSync(path.join(companyDir(to, c), 'books.db'))).toBe(true);
    expect(existsSync(path.join(companyDir(from, c), 'books.db.moved'))).toBe(true);
    expect(readRegistry(to).companies.map((x) => x.id)).toEqual(['default', 'moved-co']);
  });
});
