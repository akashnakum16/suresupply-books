import path from 'node:path';
import { mkdirSync, existsSync, copyFileSync, readdirSync, unlinkSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import { openDb } from './db/index.js';
import { buildApp } from './app.js';
import { lanEnabled, runtime } from './lan.js';

const here = path.dirname(fileURLToPath(import.meta.url));

export interface StartOptions {
  dataDir?: string;
  port?: number;
  host?: string;
  webDir?: string;
}

/** Copies the database file into dataDir/backups once a day and keeps the newest 30. */
export function dailyBackup(dbFile: string, backupDir: string) {
  if (!existsSync(dbFile)) return;
  mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().slice(0, 10);
  const target = path.join(backupDir, `books-${stamp}.db`);
  if (!existsSync(target)) copyFileSync(dbFile, target);
  const files = readdirSync(backupDir).filter((f) => /^books-\d{4}-\d{2}-\d{2}\.db$/.test(f)).sort();
  for (const f of files.slice(0, Math.max(0, files.length - 30))) unlinkSync(path.join(backupDir, f));
}

export async function start(opts: StartOptions = {}) {
  const dataDir = opts.dataDir ?? process.env.BOOKS_DATA_DIR ?? path.join(os.homedir(), 'SureSupplyBooks');
  mkdirSync(dataDir, { recursive: true });
  const dbFile = path.join(dataDir, 'books.db');
  dailyBackup(dbFile, path.join(dataDir, 'backups'));
  const db = openDb(dbFile);
  const webDir = opts.webDir ?? process.env.BOOKS_WEB_DIR ?? path.resolve(here, '../../web/dist');
  const app = await buildApp({ db, webDir, logger: process.env.NODE_ENV !== 'test' });
  const port = opts.port ?? Number(process.env.PORT ?? 4180);
  // Phone access (Settings) makes the server reachable on the office network; otherwise only this computer can connect.
  const host = opts.host ?? process.env.HOST ?? (lanEnabled(db) ? '0.0.0.0' : '127.0.0.1');
  await app.listen({ port, host });
  runtime.host = host;
  runtime.port = (app.server.address() as { port: number }).port;
  return { app, db, port, dataDir };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  start().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
