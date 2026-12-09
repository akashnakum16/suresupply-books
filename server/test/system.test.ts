import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { openDb } from '../src/db/index.js';
import {
  KEEP,
  PENDING_RESTORE,
  applyPendingRestore,
  backup,
  backupKind,
  backupName,
  closeDb,
  integrity,
  listBackups,
  prune,
  stageRestore,
  validateBooksFile,
} from '../src/system/backup.js';
import { createLog } from '../src/system/logs.js';
import { start } from '../src/index.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'books-test-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const company = (file: string) => {
  const db = new Database(file, { readonly: true });
  try {
    return (db.prepare("SELECT value FROM settings WHERE key='company_name'").get() as { value: string }).value;
  } finally {
    db.close();
  }
};

describe('backup names', () => {
  it('names and recognises each kind', () => {
    const now = new Date(2026, 11, 8, 9, 5, 7);
    expect(backupName('daily', now)).toBe('books-2026-12-08.db');
    expect(backupName('close', now)).toBe('books-2026-12-08-close.db');
    expect(backupName('manual', now)).toBe('books-manual-2026-12-08-090507.db');
    expect(backupName('safety', now, 'before-restore')).toBe('books-safety-before-restore-2026-12-08-090507.db');
    for (const k of ['daily', 'close', 'manual', 'safety'] as const) expect(backupKind(backupName(k, now, 'x'))).toBe(k);
    expect(backupKind('books.db')).toBeNull();
    expect(backupKind('../books-2026-12-08.db')).toBeNull();
  });
});

describe('backup', () => {
  it('copies data still in the WAL, and the daily copy is taken once a day', () => {
    const file = path.join(dir, 'books.db');
    const db = openDb(file);
    db.prepare("UPDATE settings SET value='Abelia' WHERE key='company_name'").run();
    const bdir = path.join(dir, 'backups');
    const r = backup(db, bdir, 'daily');
    expect(r).not.toBeNull();
    expect(company(r!.path)).toBe('Abelia');
    expect(backup(db, bdir, 'daily')).toBeNull();
    expect(validateBooksFile(r!.path).ok).toBe(true);
    closeDb(db);
    // After a clean close the WAL is folded into books.db.
    expect(existsSync(`${file}-wal`) ? readFileSync(`${file}-wal`).length : 0).toBe(0);
    expect(company(file)).toBe('Abelia');
  });

  it('also writes the extra copy, and a missing extra folder does not fail the backup', () => {
    const db = openDb(path.join(dir, 'books.db'));
    const extra = path.join(dir, 'share');
    const r = backup(db, path.join(dir, 'backups'), 'manual', { copyDir: extra });
    expect(r!.copiedTo).toBe(path.join(extra, r!.file.name));
    expect(existsSync(r!.copiedTo!)).toBe(true);
    const bad = backup(db, path.join(dir, 'backups'), 'close', { copyDir: path.join(dir, 'books.db', 'not-a-dir') });
    expect(bad!.copyError).toBeTruthy();
    expect(existsSync(bad!.path)).toBe(true);
    closeDb(db);
  });

  it('keeps only the newest files of each kind', () => {
    const bdir = path.join(dir, 'backups');
    const db = openDb(path.join(dir, 'books.db'));
    backup(db, bdir, 'manual', { now: new Date(2026, 0, 1) });
    const src = listBackups(bdir)[0];
    for (let i = 1; i <= KEEP.daily + 5; i++) {
      const name = backupName('daily', new Date(2026, 0, i));
      writeFileSync(path.join(bdir, name), readFileSync(path.join(bdir, src.name)));
      utimesSync(path.join(bdir, name), new Date(2026, 0, i), new Date(2026, 0, i));
    }
    prune(bdir);
    const daily = listBackups(bdir).filter((b) => b.kind === 'daily');
    expect(daily).toHaveLength(KEEP.daily);
    expect(daily[0].name).toBe(backupName('daily', new Date(2026, 0, KEEP.daily + 5)));
    expect(listBackups(bdir).filter((b) => b.kind === 'manual')).toHaveLength(1);
    closeDb(db);
  });
});

describe('validate and restore', () => {
  it('rejects files that are not books', () => {
    const junk = path.join(dir, 'junk.db');
    writeFileSync(junk, 'not a database at all, just text that is long enough to be read as a header');
    expect(validateBooksFile(junk).ok).toBe(false);
    const other = path.join(dir, 'other.db');
    const o = new Database(other);
    o.exec('CREATE TABLE t(x)');
    o.close();
    expect(validateBooksFile(other).message).toMatch(/not a SureSupply Books file/);
    expect(validateBooksFile(path.join(dir, 'missing.db')).ok).toBe(false);
  });

  it('stages a restore and applies it at the next start, keeping a safety copy', () => {
    const file = path.join(dir, 'books.db');
    const db = openDb(file);
    db.prepare("UPDATE settings SET value='Old name' WHERE key='company_name'").run();
    const r = backup(db, path.join(dir, 'backups'), 'manual')!;
    db.prepare("UPDATE settings SET value='New name' WHERE key='company_name'").run();
    expect(stageRestore(dir, r.path).ok).toBe(true);
    expect(existsSync(path.join(dir, PENDING_RESTORE))).toBe(true);
    // Simulate a crash: the db is not closed, so the new name is only in the WAL.
    const res = applyPendingRestore(dir);
    db.close();
    expect(res.restored).toBe(true);
    expect(company(file)).toBe('Old name');
    expect(company(res.safetyBackup!)).toBe('New name');
    expect(existsSync(path.join(dir, PENDING_RESTORE))).toBe(false);
    expect(integrity(openDb(file)).ok).toBe(true);
  });

  it('a damaged staged file is set aside and books.db is left alone', () => {
    const file = path.join(dir, 'books.db');
    closeDb(openDb(file));
    writeFileSync(path.join(dir, PENDING_RESTORE), 'garbage');
    const res = applyPendingRestore(dir);
    expect(res.restored).toBe(false);
    expect(res.error).toBeTruthy();
    expect(existsSync(`${path.join(dir, PENDING_RESTORE)}.rejected`)).toBe(true);
    expect(validateBooksFile(file).ok).toBe(true);
  });
});

describe('log', () => {
  it('writes one line per event with the error stack', () => {
    const log = createLog(path.join(dir, 'logs'));
    log.write('error', 'test', 'Boom', new Error('kaboom'));
    const text = readFileSync(log.file(), 'utf8');
    expect(text).toMatch(/ERROR \[test\] Boom \| Error: kaboom/);
  });
});

describe('server lifecycle and /api/system', () => {
  it('backs up on start, serves system info, and backs up and closes cleanly on stop', async () => {
    const s = await start({ dataDir: dir, port: 0, webDir: path.join(dir, 'no-web') });
    try {
      const info = (await s.app.inject({ url: '/api/system/info' })).json();
      expect(info.dataDir).toBe(dir);
      expect(info.integrity.ok).toBe(true);
      expect(info.backups.map((b: { kind: string }) => b.kind)).toContain('daily');

      const man = await s.app.inject({ method: 'POST', url: '/api/system/backup' });
      expect(man.statusCode).toBe(200);
      expect(man.json().file.kind).toBe('manual');

      // Unknown names and path tricks are refused.
      expect((await s.app.inject({ method: 'POST', url: '/api/system/restore', payload: { name: '../books.db' } })).statusCode).toBe(400);
      expect((await s.app.inject({ method: 'POST', url: '/api/system/restore', payload: { path: path.join(dir, 'books.db') } })).statusCode).toBe(400);

      const ok = await s.app.inject({ method: 'POST', url: '/api/system/restore', payload: { name: man.json().file.name } });
      expect(ok.json().restartRequired).toBe(true);
      expect((await s.app.inject({ url: '/api/system/info' })).json().restorePending).toBe(true);
      await s.app.inject({ method: 'DELETE', url: '/api/system/restore' });
      expect((await s.app.inject({ url: '/api/system/info' })).json().restorePending).toBe(false);

      await s.app.inject({ method: 'POST', url: '/api/system/client-error', payload: { message: 'UI broke', stack: 'at Foo' } });
      expect(readFileSync(s.log.file(), 'utf8')).toMatch(/\[ui\] UI broke/);
    } finally {
      await s.stop();
      await s.stop(); // twice is harmless
    }
    expect(s.db.open).toBe(false);
    const kinds = readdirSync(path.join(dir, 'backups')).map(backupKind);
    expect(kinds).toContain('close');
    expect(kinds).toContain('safety');
    expect(readFileSync(path.join(dir, 'logs', readdirSync(path.join(dir, 'logs'))[0]), 'utf8')).toMatch(/Closed cleanly/);
  });

  it('applies a staged restore on the next start', async () => {
    const a = await start({ dataDir: dir, port: 0, webDir: path.join(dir, 'no-web') });
    await a.app.inject({ method: 'PUT', url: '/api/settings', payload: { company_name: 'Before' } });
    const b = (await a.app.inject({ method: 'POST', url: '/api/system/backup' })).json();
    await a.app.inject({ method: 'PUT', url: '/api/settings', payload: { company_name: 'After' } });
    await a.app.inject({ method: 'POST', url: '/api/system/restore', payload: { name: b.file.name } });
    await a.stop();

    const c = await start({ dataDir: dir, port: 0, webDir: path.join(dir, 'no-web') });
    try {
      expect((await c.app.inject({ url: '/api/settings' })).json().company_name).toBe('Before');
      expect((await c.app.inject({ url: '/api/system/info' })).json().restored).toBeTruthy();
    } finally {
      await c.stop();
    }
  });
});

describe('Windows save safety', () => {
  it('warns when the books folder is in a synced cloud folder or on a network share', async () => {
    const { storageWarning } = await import('../src/system/backup.js');
    expect(storageWarning('C:\\Users\\akash\\Documents\\SureSupplyBooks', {})).toBeNull();
    expect(storageWarning('C:\\Users\\akash\\OneDrive\\Documents\\SureSupplyBooks', {})).toMatch(/OneDrive/);
    expect(storageWarning('C:\\Users\\akash\\OneDrive - Abelia\\Documents\\SureSupplyBooks', {})).toMatch(/OneDrive/);
    expect(storageWarning('D:\\Sync\\Docs\\SureSupplyBooks', { OneDrive: 'D:\\Sync' })).toMatch(/OneDrive/);
    expect(storageWarning('D:\\Syncthing\\Books', { OneDrive: 'D:\\Sync' })).toBeNull();
    expect(storageWarning('G:\\My Drive\\Books', {})).toMatch(/Google Drive/);
    expect(storageWarning('C:\\Users\\akash\\Dropbox\\Books', {})).toMatch(/Dropbox/);
    expect(storageWarning('\\\\nas\\share\\Books', {})).toMatch(/network share/);
    expect(storageWarning('/home/akash/SureSupplyBooks', {})).toBeNull();
  });

  it('moves the books and backups to a new folder, and refuses unsafe moves', async () => {
    const { moveDataFolder } = await import('../src/system/backup.js');
    const from = path.join(dir, 'old');
    const to = path.join(dir, 'new');
    (await import('node:fs')).mkdirSync(from, { recursive: true });
    const db = openDb(path.join(from, 'books.db'));
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('company_name', 'Moved Co')").run();
    backup(db, path.join(from, 'backups'), 'manual');
    closeDb(db);
    expect(moveDataFolder(from, from).ok).toBe(false);
    expect(moveDataFolder(from, path.join(from, 'inside')).ok).toBe(false);
    expect(moveDataFolder(from, path.join(dir, 'OneDrive', 'Books')).ok).toBe(false);
    const r = moveDataFolder(from, to);
    expect(r.ok, r.message).toBe(true);
    expect(company(path.join(to, 'books.db'))).toBe('Moved Co');
    expect(readdirSync(path.join(to, 'backups')).some((f) => f.startsWith('books-manual-'))).toBe(true);
    expect(existsSync(path.join(from, 'books.db'))).toBe(false);
    expect(existsSync(path.join(from, 'books.db.moved'))).toBe(true);
    // A second move into a folder that already has books is refused.
    writeFileSync(path.join(from, 'books.db'), '');
    expect(moveDataFolder(from, to).message).toMatch(/already has a books\.db/);
  });

  it('closing before an update takes both the safety copy and the close copy', async () => {
    const s = await start({ dataDir: dir, port: 0, logDir: path.join(dir, 'logs') });
    await s.stop({ safety: 'before-update' });
    expect(s.db.open).toBe(false);
    const files = readdirSync(path.join(dir, 'backups'));
    expect(files.some((f) => /-close\.db$/.test(f))).toBe(true);
    expect(files.some((f) => f.startsWith('books-safety-before-update-'))).toBe(true);
  });
});
