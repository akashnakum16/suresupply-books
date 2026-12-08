// Backups, restore and safe shutdown for the books database.
//
// Every backup is a full, consistent copy of books.db made with VACUUM INTO, so it includes
// changes that are still in the WAL file. Files live in <dataDir>/backups and are named by kind:
//   books-YYYY-MM-DD.db                    daily, taken at the first start of the day
//   books-YYYY-MM-DD-close.db              taken each time the app closes (latest close that day wins)
//   books-manual-YYYY-MM-DD-HHMMSS.db      "Back up now" in Settings
//   books-safety-<why>-YYYY-MM-DD-HHMMSS.db  taken automatically before a restore or an Excel import
import Database from 'better-sqlite3';
import path from 'node:path';
import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync } from 'node:fs';
import type { DB } from '../db/index.js';

export type BackupKind = 'daily' | 'close' | 'manual' | 'safety';

export interface BackupFile {
  name: string;
  kind: BackupKind;
  size: number;
  createdAt: string; // ISO time, from the file's modified time
}

/** How many files of each kind are kept. Daily and close copies are kept for 30 days. */
export const KEEP: Record<BackupKind, number> = { daily: 30, close: 30, manual: 20, safety: 10 };

const PATTERNS: [BackupKind, RegExp][] = [
  ['close', /^books-\d{4}-\d{2}-\d{2}-close\.db$/],
  ['daily', /^books-\d{4}-\d{2}-\d{2}\.db$/],
  ['manual', /^books-manual-\d{4}-\d{2}-\d{2}-\d{6}\.db$/],
  ['safety', /^books-safety-[a-z-]+-\d{4}-\d{2}-\d{2}-\d{6}\.db$/],
];

export function backupKind(name: string): BackupKind | null {
  for (const [k, re] of PATTERNS) if (re.test(name)) return k;
  return null;
}

const pad = (n: number) => String(n).padStart(2, '0');
/** Local date, YYYY-MM-DD. Backups are named in local time so they match what the user sees. */
export const localDate = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const localStamp = (d = new Date()) => `${localDate(d)}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;

export function backupName(kind: BackupKind, now = new Date(), why = 'restore'): string {
  switch (kind) {
    case 'daily':
      return `books-${localDate(now)}.db`;
    case 'close':
      return `books-${localDate(now)}-close.db`;
    case 'manual':
      return `books-manual-${localStamp(now)}.db`;
    case 'safety':
      return `books-safety-${why.toLowerCase().replace(/[^a-z]+/g, '-').replace(/^-|-$/g, '') || 'change'}-${localStamp(now)}.db`;
  }
}

/** Writes a consistent copy of the open database to `target`. The copy appears atomically. */
export function snapshot(db: DB, target: string) {
  mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
  try {
    db.prepare('VACUUM INTO ?').run(tmp);
    if (existsSync(target)) unlinkSync(target);
    renameSync(tmp, target);
  } finally {
    if (existsSync(tmp)) unlinkSync(tmp);
  }
}

export function listBackups(backupDir: string): BackupFile[] {
  if (!existsSync(backupDir)) return [];
  const out: BackupFile[] = [];
  for (const name of readdirSync(backupDir)) {
    const kind = backupKind(name);
    if (!kind) continue;
    const st = statSync(path.join(backupDir, name));
    out.push({ name, kind, size: st.size, createdAt: st.mtime.toISOString() });
  }
  return out.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : b.name.localeCompare(a.name)));
}

/** Deletes the oldest files of each kind beyond KEEP. */
export function prune(backupDir: string) {
  const all = listBackups(backupDir);
  for (const kind of Object.keys(KEEP) as BackupKind[]) {
    const files = all.filter((f) => f.kind === kind).sort((a, b) => b.name.localeCompare(a.name));
    for (const f of files.slice(KEEP[kind])) {
      try {
        unlinkSync(path.join(backupDir, f.name));
      } catch {
        /* a file in use stays until next time */
      }
    }
  }
}

export interface BackupResult {
  file: BackupFile;
  path: string;
  /** Set when a copy was also written to the extra backup folder (e.g. a Z:\ share or a cloud folder). */
  copiedTo?: string;
  copyError?: string;
}

/**
 * Backs up the open database. For 'daily' nothing happens if today's file already exists.
 * When `copyDir` is set, the file is also copied there (failures there never fail the backup).
 */
export function backup(db: DB, backupDir: string, kind: BackupKind, opts: { copyDir?: string; why?: string; now?: Date } = {}): BackupResult | null {
  const name = backupName(kind, opts.now, opts.why);
  const target = path.join(backupDir, name);
  if (kind === 'daily' && existsSync(target)) return null;
  snapshot(db, target);
  prune(backupDir);
  const st = statSync(target);
  const res: BackupResult = { path: target, file: { name, kind, size: st.size, createdAt: st.mtime.toISOString() } };
  if (opts.copyDir) {
    try {
      if (!existsSync(path.parse(path.resolve(opts.copyDir)).root)) throw new Error(`Drive for ${opts.copyDir} is not available`);
      mkdirSync(opts.copyDir, { recursive: true });
      copyFileSync(target, path.join(opts.copyDir, name));
      prune(opts.copyDir);
      res.copiedTo = path.join(opts.copyDir, name);
    } catch (e) {
      res.copyError = (e as Error).message;
    }
  }
  return res;
}

export interface CheckResult {
  ok: boolean;
  message: string;
}

/** Opens a database file read-only and checks that it is a healthy SureSupply Books database. */
export function validateBooksFile(file: string): CheckResult & { documents?: number; parties?: number; company?: string } {
  if (!existsSync(file)) return { ok: false, message: 'File not found' };
  let db: Database.Database | null = null;
  try {
    db = new Database(file, { readonly: true, fileMustExist: true });
    const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((r) => r.name));
    for (const t of ['settings', 'parties', 'items', 'documents', 'accounts']) {
      if (!tables.has(t)) return { ok: false, message: `This is not a SureSupply Books file (table ${t} is missing)` };
    }
    const check = db.pragma('quick_check', { simple: true }) as string;
    if (check !== 'ok') return { ok: false, message: `The file is damaged: ${check}` };
    const documents = (db.prepare('SELECT COUNT(*) n FROM documents').get() as { n: number }).n;
    const parties = (db.prepare('SELECT COUNT(*) n FROM parties').get() as { n: number }).n;
    const company = (db.prepare("SELECT value FROM settings WHERE key='company_name'").get() as { value: string } | undefined)?.value;
    return { ok: true, message: 'ok', documents, parties, company };
  } catch (e) {
    return { ok: false, message: `Could not open the file: ${(e as Error).message}` };
  } finally {
    db?.close();
  }
}

/** quick_check on the open database. Fast for a database this size. */
export function integrity(db: DB): CheckResult {
  try {
    const r = db.pragma('quick_check', { simple: true }) as string;
    return r === 'ok' ? { ok: true, message: 'ok' } : { ok: false, message: r };
  } catch (e) {
    return { ok: false, message: (e as Error).message };
  }
}

export const PENDING_RESTORE = 'restore-pending.db';

/** Copies a backup to <dataDir>/restore-pending.db. It replaces books.db at the next start. */
export function stageRestore(dataDir: string, source: string): CheckResult {
  const v = validateBooksFile(source);
  if (!v.ok) return v;
  const target = path.join(dataDir, PENDING_RESTORE);
  copyFileSync(source, `${target}.tmp`);
  renameSync(`${target}.tmp`, target);
  return { ok: true, message: 'Restore is ready. It happens when the app restarts.' };
}

export function cancelRestore(dataDir: string) {
  const f = path.join(dataDir, PENDING_RESTORE);
  if (existsSync(f)) unlinkSync(f);
}

/**
 * Runs before books.db is opened. If a restore is staged and valid, the current books.db is
 * kept as a safety backup and the staged file takes its place. Returns what happened.
 */
export function applyPendingRestore(dataDir: string, now = new Date()): { restored: boolean; safetyBackup?: string; error?: string } {
  const pending = path.join(dataDir, PENDING_RESTORE);
  if (!existsSync(pending)) return { restored: false };
  const v = validateBooksFile(pending);
  if (!v.ok) {
    renameSync(pending, `${pending}.rejected`);
    return { restored: false, error: v.message };
  }
  const dbFile = path.join(dataDir, 'books.db');
  let safetyBackup: string | undefined;
  if (existsSync(dbFile)) {
    // Open and snapshot so anything still in the WAL is kept in the safety copy.
    const cur = new Database(dbFile);
    try {
      safetyBackup = path.join(dataDir, 'backups', backupName('safety', now, 'before-restore'));
      snapshot(cur, safetyBackup);
    } finally {
      cur.close();
    }
  }
  for (const f of [`${dbFile}-wal`, `${dbFile}-shm`]) if (existsSync(f)) unlinkSync(f);
  if (existsSync(dbFile)) unlinkSync(dbFile);
  renameSync(pending, dbFile);
  return { restored: true, safetyBackup };
}

/** Flushes the WAL into books.db and closes it, so the file on disk is complete on its own. */
export function closeDb(db: DB) {
  if (!db.open) return;
  try {
    db.pragma('wal_checkpoint(TRUNCATE)');
  } catch {
    /* in-memory databases have no WAL */
  }
  db.close();
}
