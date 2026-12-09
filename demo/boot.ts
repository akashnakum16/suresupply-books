// Runs the real books engine (server/src) inside the browser, on sql.js, with sample data.
import { Buffer } from 'buffer';
(globalThis as unknown as { Buffer: typeof Buffer }).Buffer = Buffer;
(globalThis as unknown as { process: unknown }).process ??= { env: {}, platform: 'browser', versions: {}, nextTick: (f: () => void) => queueMicrotask(f) };

import initSqlJs from 'sql.js/dist/sql-asm.js';
import Database, { setSqlJs, setInitialBytes } from './shim/sqlite';
import type { FakeApp } from './shim/fastify';
import { openDb } from '../server/src/db/index.js';
import { buildApp } from '../server/src/app.js';
import { importStatement, mapRows } from '../server/src/engine/bank.js';
import { seed, decemberStatement } from './seed';

const KEY = 'suresupply-practice-v1';
type Db = InstanceType<typeof Database>;

// ---- saving the practice book in this browser (IndexedDB), when the browser allows it ----
function idb(): Promise<IDBDatabase | null> {
  return new Promise((res) => {
    try {
      const r = indexedDB.open('suresupply-practice', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('books');
      r.onsuccess = () => res(r.result);
      r.onerror = () => res(null);
    } catch {
      res(null);
    }
  });
}
async function loadBytes(): Promise<Uint8Array | null> {
  const d = await idb();
  if (!d) return null;
  return new Promise((res) => {
    try {
      const g = d.transaction('books').objectStore('books').get(KEY);
      g.onsuccess = () => res(g.result ? new Uint8Array(g.result) : null);
      g.onerror = () => res(null);
    } catch {
      res(null);
    }
  });
}
async function storeBytes(b: Uint8Array | null): Promise<boolean> {
  const d = await idb();
  if (!d) return false;
  return new Promise((res) => {
    try {
      const t = d.transaction('books', 'readwrite');
      if (b) t.objectStore('books').put(b, KEY);
      else t.objectStore('books').delete(KEY);
      t.oncomplete = () => res(true);
      t.onerror = () => res(false);
    } catch {
      res(false);
    }
  });
}

export const practice = { db: null as Db | null, app: null as FakeApp | null, saved: true as boolean, storage: true as boolean };
let saveTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleSave() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    const db = practice.db!;
    if (db.inTransaction) return scheduleSave();
    practice.storage = await storeBytes(db.serialize());
  }, 400);
}
export async function flushSave() {
  if (saveTimer) clearTimeout(saveTimer);
  practice.storage = await storeBytes(practice.db!.serialize());
}
export async function resetBooks(empty = false) {
  await storeBytes(null);
  try {
    if (empty) sessionStorage.setItem('practice-empty', '1');
  } catch {
    /* ignore */
  }
  location.hash = '#/';
  location.reload();
}

export async function loadDecemberStatement() {
  const db = practice.db!;
  const bank = (db.prepare("SELECT id FROM accounts WHERE system_tag = 'BANK'").get() as { id: number }).id;
  const r = importStatement(db as never, bank, mapRows(decemberStatement(db as never) as never), 'Sample statement Dec 2026');
  await flushSave();
  return r;
}
export function decemberCsv() {
  return decemberStatement(practice.db as never)
    .map((r) => r.map((c) => (/[",]/.test(String(c)) ? `"${String(c).replace(/"/g, '""')}"` : String(c))).join(','))
    .join('\n');
}

// ---- answering the app's /api calls in-process ----
async function call(method: string, url: string, body: unknown) {
  const res = await practice.app!.handle(method, url, body);
  if (method !== 'GET') scheduleSave();
  return res;
}
function toResponse(r: { status: number; headers: Record<string, string>; body: unknown }) {
  let body: BodyInit | null = null;
  const headers = { ...r.headers };
  if (r.body === undefined || r.body === null) body = r.status === 200 ? 'null' : null;
  else if (typeof r.body === 'string' || r.body instanceof Uint8Array) body = r.body as BodyInit;
  else {
    body = JSON.stringify(r.body);
    headers['content-type'] ??= 'application/json';
  }
  return new Response(body, { status: r.status, headers });
}
const isApi = (u: string) => u.startsWith('/api/') || u.startsWith('./api/') || u.startsWith('api/');
const apiPath = (u: string) => '/' + u.replace(/^\.?\//, '');

export async function apiText(url: string) {
  const r = await call('GET', apiPath(url), undefined);
  return { status: r.status, type: r.headers['content-type'] ?? 'application/json', text: typeof r.body === 'string' ? r.body : JSON.stringify(r.body, null, 2) };
}

export async function boot() {
  const SQL = await initSqlJs();
  setSqlJs(SQL);
  const saved = await loadBytes();
  let wantEmpty = false;
  try {
    wantEmpty = sessionStorage.getItem('practice-empty') === '1';
    sessionStorage.removeItem('practice-empty');
  } catch {
    /* ignore */
  }
  setInitialBytes(saved);
  const db = openDb('practice.db') as unknown as Db;
  practice.db = db;
  if (!saved && !wantEmpty) (db.transaction(() => seed(db as never)) as () => void)();
  const app = (await buildApp({ db: db as never, logger: false })) as unknown as FakeApp;
  // The desktop's data-safety routes, answered for the practice app.
  app.get('/api/system/info', async () => ({
    version: 'practice', dataDir: 'This browser (practice copy)', dbFile: 'Practice book', backupDir: 'Not used in the practice app', logDir: 'Not used',
    dbSize: practice.db ? 0 : 0, integrity: { ok: true, message: 'ok' }, storageWarning: null, restorePending: false, backupCopyDir: '', lastBackup: null, backups: [], practice: true,
  }));
  app.post('/api/system/backup', async () => ({ file: { name: 'Not needed in the practice app' } }));
  app.post('/api/system/check', async () => ({ ok: true, message: 'ok' }));
  app.post('/api/system/client-error', async () => ({ ok: true }));
  practice.app = app;
  if (!saved) await flushSave();

  const realFetch = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!isApi(url)) return realFetch(input, init);
    let body: unknown = init?.body;
    if (typeof body === 'string') {
      try {
        body = JSON.parse(body);
      } catch {
        /* leave as text */
      }
    }
    return toResponse(await call((init?.method ?? 'GET').toUpperCase(), apiPath(url), body));
  };
}
