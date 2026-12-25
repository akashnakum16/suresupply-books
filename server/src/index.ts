import path from 'node:path';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import Database from 'better-sqlite3';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import { openDb } from './db/index.js';
import { autoLinkEmployees } from './engine/employeematch.js';
import { buildApp } from './app.js';
import { applyPendingRestore, backup, closeDb, integrity, storageWarning } from './system/backup.js';
export { moveDataFolder, storageWarning } from './system/backup.js';
export { moveCompanies, readRegistry, companyDir } from './system/companies.js';
import { applyUserReset } from './engine/users.js';
import { createLog, type BooksLog } from './system/logs.js';
import type { SystemContext } from './system/routes.js';
import { lanEnabled, runtime } from './lan.js';
import { fileKeyStore, type SecretBox } from './ai/keystore.js';
export { bookEvents } from './engine/events.js';

const here = path.dirname(fileURLToPath(import.meta.url));

export interface StartOptions {
  dataDir?: string;
  port?: number;
  host?: string;
  webDir?: string;
  /** Log folder. Defaults to <dataDir>/logs. */
  logDir?: string;
  /** Folder with companies.json (the default company's folder) when dataDir is another company. */
  registryDir?: string;
  /** Folder for the Claude API key file. Defaults to the data folder; the desktop app passes its own settings folder. */
  secretsDir?: string;
  /** Token for the Claude Desktop connector (POST /mcp); the desktop app makes one and shares it with the connector. */
  mcpToken?: string | null;
  /** Encrypts the key file (the desktop app passes Electron safeStorage). */
  secretBox?: SecretBox;
}

function appVersion(): string {
  for (const p of [path.join(here, '../../package.json'), path.join(here, '../package.json')]) {
    try {
      return JSON.parse(readFileSync(p, 'utf8')).version ?? '';
    } catch {
      /* try next */
    }
  }
  return '';
}

export interface StopOptions {
  /** Take the "close" backup before closing. Default true. */
  backup?: boolean;
  /** Also take a safety backup with this reason, e.g. 'before-update'. */
  safety?: string;
}

export async function start(opts: StartOptions = {}) {
  const dataDir = opts.dataDir ?? process.env.BOOKS_DATA_DIR ?? path.join(os.homedir(), 'SureSupplyBooks');
  mkdirSync(dataDir, { recursive: true });
  const dbFile = path.join(dataDir, 'books.db');
  const backupDir = path.join(dataDir, 'backups');
  const log: BooksLog = createLog(opts.logDir ?? path.join(dataDir, 'logs'));

  // A restore chosen in Settings is applied here, before the database is opened.
  const restore = applyPendingRestore(dataDir);
  if (restore.restored) log.write('info', 'restore', `Restored books.db. Previous file kept as ${restore.safetyBackup ?? '(none)'}`);
  if (restore.error) log.write('error', 'restore', `Staged restore rejected: ${restore.error}`);

  // Before a new version changes an existing books file, keep a copy of it exactly as it was.
  const version = appVersion();
  if (existsSync(dbFile)) {
    try {
      const old = new Database(dbFile);
      try {
        const last = (() => {
          try {
            return (old.prepare("SELECT value FROM settings WHERE key = 'last_opened_version'").get() as { value: string } | undefined)?.value;
          } catch {
            return undefined;
          }
        })();
        if (last !== version) {
          const r = backup(old, backupDir, 'safety', { why: 'before-upgrade' });
          if (r) log.write('info', 'backup', `Opening books last used by ${last ? `v${last}` : 'an older version'} with v${version}: copy kept as ${r.file.name}`);
        }
      } finally {
        old.close();
      }
    } catch (e) {
      log.write('error', 'backup', 'Backup before upgrade failed', e);
    }
  }

  const db = openDb(dbFile);
  db.prepare("INSERT INTO settings(key,value) VALUES ('last_opened_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(version);
  // Forgotten owner PIN: RESET-USERS.txt in the books folder switches users off (engine/users.ts).
  if (applyUserReset(db, dataDir)) log.write('warn', 'users', 'RESET-USERS.txt found: all users switched off; this computer opens without signing in');
  const startup: SystemContext['startup'] = { integrity: integrity(db), restored: restore.restored ? restore.safetyBackup ?? 'yes' : undefined, restoreError: restore.error, storageWarning: storageWarning(dataDir) ?? undefined };
  if (startup.storageWarning) log.write('warn', 'db', startup.storageWarning);
  if (!startup.integrity.ok) log.write('error', 'db', `Integrity check failed: ${startup.integrity.message}`);
  try {
    const copyDir = (db.prepare("SELECT value FROM settings WHERE key='backup_copy_dir'").get() as { value: string } | undefined)?.value?.trim() || undefined;
    const r = backup(db, backupDir, 'daily', { copyDir });
    if (r) log.write('info', 'backup', `Daily backup ${r.file.name}${r.copyError ? ` (extra copy failed: ${r.copyError})` : ''}`);
  } catch (e) {
    startup.dailyBackupError = (e as Error).message;
    log.write('error', 'backup', 'Daily backup failed', e);
  }

  // Bank payments that name an employee are put on that employee by themselves (engine/employeematch.ts).
  try {
    const n = autoLinkEmployees(db);
    if (n) log.write('info', 'employees', `${n} bank payment${n === 1 ? '' : 's'} linked to the employee named in the bank text`);
  } catch (e) {
    log.write('error', 'employees', 'Linking bank payments to employees failed', e);
  }

  const system: SystemContext = { dataDir, dbFile, backupDir, log, version, startup };
  const webDir = opts.webDir ?? process.env.BOOKS_WEB_DIR ?? path.resolve(here, '../../web/dist');
  const app = await buildApp({ db, webDir, logger: process.env.NODE_ENV !== 'test', system, registryDir: opts.registryDir ?? process.env.BOOKS_REGISTRY_DIR ?? dataDir, ai: { keys: fileKeyStore(opts.secretsDir ?? dataDir, opts.secretBox) }, mcpToken: opts.mcpToken ?? process.env.BOOKS_MCP_TOKEN ?? null });
  const port = opts.port ?? Number(process.env.PORT ?? 4180);
  // Phone access (Settings) makes the server reachable on the office network; otherwise only this computer can connect.
  const host = opts.host ?? process.env.HOST ?? (lanEnabled(db) ? '0.0.0.0' : '127.0.0.1');
  try {
    await app.listen({ port, host });
  } catch (e) {
    closeDb(db);
    throw e;
  }
  runtime.host = host;
  runtime.port = (app.server.address() as { port: number }).port;
  log.write('info', 'app', `Started v${system.version} on ${host}:${(app.server.address() as { port: number }).port}, data in ${dataDir}`);

  let stopped: Promise<void> | null = null;
  /** Stops taking requests, backs up, flushes the WAL and closes the database. Safe to call twice. */
  const stop = (o: StopOptions = {}) =>
    (stopped ??= (async () => {
      try {
        await app.close();
      } catch (e) {
        log.write('warn', 'app', 'HTTP server did not close cleanly', e);
      }
      if (o.backup !== false) {
        let copyDir: string | undefined;
        try {
          copyDir = (db.prepare("SELECT value FROM settings WHERE key='backup_copy_dir'").get() as { value: string } | undefined)?.value?.trim() || undefined;
        } catch {
          /* no settings table yet */
        }
        // The safety copy (e.g. before an update) comes first, and each backup is tried on its own,
        // so one failing never skips the other or the clean close below.
        if (o.safety) {
          try {
            backup(db, backupDir, 'safety', { why: o.safety, copyDir });
          } catch (e) {
            log.write('error', 'backup', `Safety backup (${o.safety}) failed`, e);
          }
        }
        try {
          backup(db, backupDir, 'close', { copyDir });
        } catch (e) {
          log.write('error', 'backup', 'Backup on close failed', e);
        }
      }
      closeDb(db);
      log.write('info', 'app', 'Closed cleanly');
    })());

  return { app, db, port, dataDir, backupDir, log, stop };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  start()
    .then(({ stop }) => {
      // Ctrl+C in a terminal: close the database properly instead of just dying.
      for (const sig of ['SIGINT', 'SIGTERM'] as const) process.once(sig, () => void stop().finally(() => process.exit(0)));
    })
    .catch((e) => {
      console.error(e);
      process.exit(1);
    });
}
