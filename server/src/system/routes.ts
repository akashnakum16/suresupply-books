// /api/system: data folder, backups, restore, health and client error logging.
import type { FastifyInstance } from 'fastify';
import path from 'node:path';
import { existsSync, statSync } from 'node:fs';
import type { DB } from '../db/index.js';
import { audit, getSettings } from '../db/index.js';
import { UserError } from '../engine/documents.js';
import { PENDING_RESTORE, backup, backupKind, cancelRestore, integrity, listBackups, stageRestore, validateBooksFile, type CheckResult } from './backup.js';
import type { BooksLog } from './logs.js';

export interface SystemContext {
  dataDir: string;
  dbFile: string;
  backupDir: string;
  log: BooksLog;
  version: string;
  /** What happened at startup: integrity check, a restore that was applied, the daily backup. */
  startup: { integrity: CheckResult; restored?: string; restoreError?: string; dailyBackupError?: string; storageWarning?: string };
}

const fileSize = (f: string) => (existsSync(f) ? statSync(f).size : 0);

export function systemRoutes(app: FastifyInstance, db: DB, ctx: SystemContext) {
  const copyDir = () => getSettings(db).backup_copy_dir?.trim() || undefined;

  app.get('/api/system/info', async () => {
    const backups = listBackups(ctx.backupDir);
    return {
      version: ctx.version,
      dataDir: ctx.dataDir,
      dbFile: ctx.dbFile,
      backupDir: ctx.backupDir,
      logDir: ctx.log.dir,
      dbSize: fileSize(ctx.dbFile) + fileSize(`${ctx.dbFile}-wal`),
      integrity: ctx.startup.integrity,
      restored: ctx.startup.restored,
      restoreError: ctx.startup.restoreError,
      dailyBackupError: ctx.startup.dailyBackupError,
      storageWarning: ctx.startup.storageWarning ?? null,
      restorePending: existsSync(path.join(ctx.dataDir, PENDING_RESTORE)),
      backupCopyDir: copyDir() ?? '',
      lastBackup: backups[0] ?? null,
      backups,
    };
  });

  app.post('/api/system/backup', async () => {
    const r = backup(db, ctx.backupDir, 'manual', { copyDir: copyDir() });
    if (r?.copyError) ctx.log.write('warn', 'backup', `Extra copy failed: ${r.copyError}`);
    ctx.log.write('info', 'backup', `Manual backup ${r?.file.name}`);
    return r;
  });

  app.post('/api/system/check', async () => {
    ctx.startup.integrity = integrity(db);
    return ctx.startup.integrity;
  });

  /** Body: { name } for a file in the backups folder, or { path } for any file (chosen in a file dialog). */
  app.post('/api/system/restore', async (req) => {
    const b = (req.body ?? {}) as { name?: string; path?: string };
    let source: string;
    if (b.name) {
      if (!backupKind(b.name) || b.name !== path.basename(b.name)) throw new UserError('Unknown backup');
      source = path.join(ctx.backupDir, b.name);
    } else if (b.path) source = path.resolve(b.path);
    else throw new UserError('Choose a backup to restore');
    if (path.resolve(source) === path.resolve(ctx.dbFile)) throw new UserError('That is the live database. Choose a backup file.');
    const v = validateBooksFile(source);
    if (!v.ok) throw new UserError(v.message);
    // Keep a copy of the books as they are now, in case the restore is not what was wanted.
    backup(db, ctx.backupDir, 'safety', { why: 'before-restore' });
    const r = stageRestore(ctx.dataDir, source);
    if (!r.ok) throw new UserError(r.message);
    audit(db, 'restore-staged', 'system', null, { source });
    ctx.log.write('info', 'restore', `Restore staged from ${source}`);
    return { ok: true, restartRequired: true, file: v };
  });

  app.delete('/api/system/restore', async () => {
    cancelRestore(ctx.dataDir);
    return { ok: true };
  });

  app.post('/api/system/validate', async (req) => {
    const p = (req.body as { path?: string })?.path;
    if (!p) throw new UserError('No file');
    return validateBooksFile(path.resolve(p));
  });

  app.post('/api/system/client-error', async (req) => {
    const b = (req.body ?? {}) as { message?: string; stack?: string; where?: string };
    ctx.log.write('error', `ui${b.where ? ':' + b.where : ''}`, String(b.message ?? 'Unknown error').slice(0, 2000), b.stack?.slice(0, 8000));
    return { ok: true };
  });
}
