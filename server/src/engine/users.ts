import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { existsSync, renameSync } from 'node:fs';
import path from 'node:path';
import type { DB } from '../db/index.js';
import { audit } from '../db/index.js';
import { UserError } from './documents.js';

/**
 * User roles. Optional: off until the owner adds the first user (Settings > Users).
 *
 * While no user is active nothing changes: this computer can do everything, and phones use the
 * single phone-access PIN. Once users exist, everyone signs in (pick your name, type your PIN),
 * and the server checks each request against the role's actions in PERMISSIONS below.
 */

export const ACTIONS = ['view', 'draft', 'post', 'masters', 'profit', 'settings', 'users', 'restore'] as const;
export type Action = (typeof ACTIONS)[number];

/** What each action means, as said in a refusal: "<Role> cannot <text>." */
export const ACTION_TEXT: Record<Action, string> = {
  view: 'open the books',
  draft: 'create or change drafts',
  post: 'post, cancel, amend or delete entries',
  masters: 'add or change customers, vendors, items, accounts or lists',
  profit: 'see profit reports',
  settings: 'change settings',
  users: 'manage users',
  restore: 'restore a backup',
};

export const ROLES = {
  owner: { label: 'Owner', actions: [...ACTIONS] as Action[] },
  accountant: { label: 'Accountant', actions: ['view', 'draft', 'post', 'masters', 'profit'] as Action[] },
  data_entry: { label: 'Data entry', actions: ['view', 'draft'] as Action[] },
  viewer: { label: 'Viewer', actions: ['view', 'profit'] as Action[] },
} as const;
export type Role = keyof typeof ROLES;
export const isRole = (r: unknown): r is Role => typeof r === 'string' && r in ROLES;
export const can = (role: string | undefined, action: Action) => isRole(role) && ROLES[role].actions.includes(action);

/**
 * The central permission map: "METHOD /route/pattern" (Fastify's pattern, as registered) to the
 * action it needs. Anything not listed needs 'view' to read (GET/HEAD) and 'post' to change, so a
 * route added later is never open to a role by accident.
 */
export const PERMISSIONS: Record<string, Action | 'public'> = {
  // Signing in, and the bits of the app that work before it.
  'GET /api/me': 'public',
  'GET /api/auth/users': 'public',
  'POST /api/auth/login': 'public',
  'POST /api/auth/logout': 'public',
  'GET /lan-login': 'public',
  'POST /api/lan/login': 'public',
  'POST /api/lan/logout': 'public',
  'GET /api/lan/me': 'public',
  'POST /api/system/client-error': 'public',

  // Documents: drafts for everyone who can type; posting and undoing for accountants and the owner.
  'POST /api/documents': 'draft',
  'PUT /api/documents/:id': 'draft',
  'POST /api/documents/:id/convert': 'draft',
  'POST /api/documents/:id/files': 'draft',
  'POST /api/files': 'draft',
  'POST /api/system/backup': 'draft',
  'POST /api/documents/:id/post': 'post',
  'POST /api/documents/:id/cancel': 'post',
  'POST /api/documents/:id/amend': 'post',
  'POST /api/documents/:id/cleared': 'post',
  'DELETE /api/documents/:id': 'post',
  'DELETE /api/files/:id': 'post',
  'DELETE /api/attachments/:id': 'post',
  'POST /api/purchases/quick-bill': 'post',
  'POST /api/yearend/post': 'post',

  // Reads sent as POST (previews, checks, printing).
  'POST /api/eway/check': 'view',
  'POST /api/eway/json': 'view',
  'POST /api/print/report': 'view',
  'POST /api/yearend/read': 'view',
  'POST /api/yearend/preview': 'view',
  'POST /api/system/validate': 'view',
  'POST /api/system/check': 'view',
  'POST /api/bank/statements/preview': 'view',
  'POST /api/gstin/:g/portal': 'view',

  // Masters.
  'POST /api/parties': 'masters',
  'PUT /api/parties/:id': 'masters',
  'DELETE /api/parties/:id': 'masters',
  'POST /api/parties/:id/merge': 'masters',
  'POST /api/items': 'masters',
  'PUT /api/items/:id': 'masters',
  'DELETE /api/items/:id': 'masters',
  'POST /api/items/set-kind': 'masters',
  'POST /api/accounts': 'masters',
  'PUT /api/accounts/:id': 'masters',
  'DELETE /api/accounts/:id': 'masters',
  'POST /api/lists/:key': 'masters',
  'PUT /api/list-values/:id': 'masters',
  'DELETE /api/list-values/:id': 'masters',
  'POST /api/employees': 'masters',
  'PUT /api/employees/:id': 'masters',

  // Profit reports.
  'GET /api/reports/pnl': 'profit',
  'GET /api/reports/balance-sheet': 'profit',
  'GET /api/reports/cash-flow': 'profit',
  'GET /api/reports/trial-balance': 'profit',
  'GET /api/costing/profit': 'profit',
  'GET /api/costing/orders': 'profit',


  // Added with reports export, reminders, price lists, fixed assets and production.
  'POST /api/export/xlsx': 'view',
  'POST /api/reminders/custom': 'draft',
  'PUT /api/reminders/custom/:id': 'draft',
  'DELETE /api/reminders/custom/:id': 'draft',
  'POST /api/reminders/done': 'draft',
  'POST /api/reminders/snooze': 'draft',
  'POST /api/price-lists': 'masters',
  'PUT /api/price-lists/:id': 'masters',
  'DELETE /api/price-lists/:id': 'masters',
  'PUT /api/parties/:id/price-list': 'masters',
  'PUT /api/price-rates': 'masters',
  'POST /api/price-rates/import': 'masters',
  'PUT /api/items/:id/units': 'masters',
  'PUT /api/boms/:itemId': 'masters',
  'POST /api/fixed-assets': 'masters',
  'PUT /api/fixed-assets/:id': 'masters',
  'DELETE /api/fixed-assets/:id': 'masters',
  'PUT /api/fixed-assets/bill-line/:lineId': 'masters',
  'POST /api/fixed-assets/post': 'post',
  'POST /api/production': 'post',
  'POST /api/production/:id/cancel': 'post',

  // Owner only.
  'PUT /api/settings': 'settings',
  'PUT /api/number-series/:type': 'settings',
  'PUT /api/lan': 'settings',
  'POST /api/import/v16': 'settings',
  'POST /api/import/v16-branding': 'settings',
  'POST /api/import/v16-masters': 'settings',
  'POST /api/companies': 'settings',
  'PUT /api/companies/:id': 'settings',
  'POST /api/companies/:id/open': 'view',
  'POST /api/reorder/po': 'draft',
  'POST /api/system/restore': 'restore',
  'DELETE /api/system/restore': 'restore',
  'GET /api/users': 'users',
  'POST /api/users': 'users',
  'PUT /api/users/:id': 'users',
  'PUT /api/users/options': 'users',
};

/** The action a request needs, from its method and Fastify route pattern. */
export function actionFor(method: string, pattern: string): Action | 'public' {
  const m = method.toUpperCase() === 'HEAD' ? 'GET' : method.toUpperCase();
  const hit = PERMISSIONS[`${m} ${pattern}`];
  if (hit) return hit;
  return m === 'GET' ? 'view' : 'post';
}

// ---------- storage ----------

export interface UserRow {
  id: number;
  name: string;
  role: Role;
  active: number;
  created_at: string;
  last_login: string | null;
}

export function ensureUsersSchema(db: DB) {
  db.exec(`CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    role TEXT NOT NULL,
    pin_salt TEXT NOT NULL,
    pin_hash TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    last_login TEXT
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS user_sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    ip TEXT,
    remote INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    last_seen INTEGER NOT NULL
  )`);
}

const hashPin = (pin: string, salt: string) => scryptSync(pin, salt, 32).toString('hex');
const hashToken = (t: string) => createHash('sha256').update(t).digest('hex');

/** Users are "on" as soon as one active user exists. */
export function usersEnabled(db: DB): boolean {
  try {
    return !!db.prepare('SELECT 1 FROM users WHERE active = 1 LIMIT 1').get();
  } catch {
    return false;
  }
}

export function listUsers(db: DB): UserRow[] {
  return db.prepare('SELECT id, name, role, active, created_at, last_login FROM users ORDER BY active DESC, name').all() as UserRow[];
}

export function idleMinutes(db: DB): number {
  const v = (db.prepare("SELECT value FROM settings WHERE key = 'users_idle_minutes'").get() as { value: string } | undefined)?.value;
  const n = v == null || v === '' ? 15 : Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 15;
}

function checkPin(pin: string) {
  if (!/^\d{4,12}$/.test(pin)) throw new UserError('The PIN must be 4 to 12 digits.');
}

/** At least one active Owner whenever users are on, so the owner is never locked out of Users. */
function assertOwnerRemains(db: DB) {
  const active = db.prepare('SELECT COUNT(*) n FROM users WHERE active = 1').get() as { n: number };
  if (!active.n) return;
  const owners = db.prepare("SELECT COUNT(*) n FROM users WHERE active = 1 AND role = 'owner'").get() as { n: number };
  if (!owners.n) throw new UserError('Keep at least one active Owner, or nobody could manage users and settings.');
}

export function createUser(db: DB, b: { name?: string; role?: string; pin?: string }): number {
  const name = String(b.name ?? '').trim();
  if (!name) throw new UserError('Give the user a name.');
  if (name.length > 40) throw new UserError('Keep the name under 40 letters.');
  if (!isRole(b.role)) throw new UserError('Choose a role: Owner, Accountant, Data entry or Viewer.');
  const pin = String(b.pin ?? '');
  checkPin(pin);
  if (!usersEnabled(db) && b.role !== 'owner') throw new UserError('The first user must be an Owner, so someone can always manage users and settings.');
  const salt = randomBytes(16).toString('hex');
  try {
    const id = db.transaction(() => {
      const r = db.prepare('INSERT INTO users(name, role, pin_salt, pin_hash) VALUES (?,?,?,?)').run(name, b.role, salt, hashPin(pin, salt));
      assertOwnerRemains(db);
      return Number(r.lastInsertRowid);
    })();
    audit(db, 'create', 'users', id, { name, role: b.role });
    return id;
  } catch (e) {
    if (e instanceof UserError) throw e;
    throw new UserError(String((e as Error).message).includes('UNIQUE') ? `There is already a user called ${name}.` : (e as Error).message);
  }
}

export function updateUser(db: DB, id: number, b: { name?: string; role?: string; pin?: string; active?: boolean | number }) {
  const row = db.prepare('SELECT * FROM users WHERE id = ?').get(id) as UserRow | undefined;
  if (!row) throw new UserError('User not found');
  const changes: Record<string, unknown> = {};
  db.transaction(() => {
    if (b.name != null) {
      const name = String(b.name).trim();
      if (!name) throw new UserError('Give the user a name.');
      db.prepare('UPDATE users SET name = ? WHERE id = ?').run(name, id);
      changes.name = name;
    }
    if (b.role != null) {
      if (!isRole(b.role)) throw new UserError('Unknown role');
      db.prepare('UPDATE users SET role = ? WHERE id = ?').run(b.role, id);
      changes.role = b.role;
    }
    if (b.pin != null && b.pin !== '') {
      checkPin(String(b.pin));
      const salt = randomBytes(16).toString('hex');
      db.prepare('UPDATE users SET pin_salt = ?, pin_hash = ? WHERE id = ?').run(salt, hashPin(String(b.pin), salt), id);
      changes.pin_changed = true;
    }
    if (b.active != null) {
      db.prepare('UPDATE users SET active = ? WHERE id = ?').run(b.active ? 1 : 0, id);
      changes.active = b.active ? 1 : 0;
    }
    assertOwnerRemains(db);
    // A changed PIN, role or switched-off user signs that user out everywhere.
    if (changes.pin_changed || changes.role || changes.active === 0) db.prepare('DELETE FROM user_sessions WHERE user_id = ?').run(id);
  })();
  audit(db, 'update', 'users', id, changes);
}

// ---------- sign-in ----------

const LOCKOUT_TRIES = 5;
const LOCKOUT_MS = 5 * 60_000;
const failures = new Map<string, { n: number; until: number }>();
/** Forgets wrong-PIN counts (tests; each test has fresh books with the same user ids). */
export const clearSignInFailures = () => failures.clear();
/** Sessions on this computer end when the app closes; phones stay signed in up to 30 days. */
const MAX_AGE_MS = { local: 12 * 3600_000, remote: 30 * 24 * 3600_000 };

export function signIn(db: DB, userId: number, pin: string, where: { ip: string; remote: boolean }): { token: string; user: UserRow } {
  const key = `${where.ip}|${userId}`;
  const f = failures.get(key);
  if (f && f.until > Date.now()) throw new UserError('Too many wrong PINs. Try again in 5 minutes.');
  const row = db.prepare('SELECT * FROM users WHERE id = ? AND active = 1').get(userId) as (UserRow & { pin_salt: string; pin_hash: string }) | undefined;
  if (!row) throw new UserError('Choose your name from the list.');
  const ok = timingSafeEqual(Buffer.from(hashPin(String(pin ?? ''), row.pin_salt), 'hex'), Buffer.from(row.pin_hash, 'hex'));
  if (!ok) {
    const n = f && f.until && f.until <= Date.now() ? 1 : (f?.n ?? 0) + 1;
    failures.set(key, { n, until: n >= LOCKOUT_TRIES ? Date.now() + LOCKOUT_MS : 0 });
    audit(db, 'login_failed', 'users', row.id, { ip: where.ip, user: row.name });
    throw new UserError(n >= LOCKOUT_TRIES ? 'Too many wrong PINs. Try again in 5 minutes.' : 'Wrong PIN');
  }
  failures.delete(key);
  const token = randomBytes(32).toString('hex');
  db.prepare('INSERT INTO user_sessions(token_hash, user_id, ip, remote, last_seen) VALUES (?,?,?,?,?)').run(hashToken(token), row.id, where.ip, where.remote ? 1 : 0, Date.now());
  db.prepare("UPDATE users SET last_login = datetime('now') WHERE id = ?").run(row.id);
  audit(db, 'login', 'users', row.id, { user: row.name, ip: where.ip, remote: where.remote });
  const { pin_salt: _s, pin_hash: _h, ...user } = row;
  return { token, user: user as UserRow };
}

export function signOut(db: DB, token: string) {
  if (token) db.prepare('DELETE FROM user_sessions WHERE token_hash = ?').run(hashToken(token));
}

/** The signed-in user for a session token, or null (unknown, switched off, or idle too long). */
export function sessionUser(db: DB, token: string): UserRow | null {
  if (!token) return null;
  const s = db.prepare('SELECT * FROM user_sessions WHERE token_hash = ?').get(hashToken(token)) as { token_hash: string; user_id: number; remote: number; created_at: string; last_seen: number } | undefined;
  if (!s) return null;
  const now = Date.now();
  const idle = idleMinutes(db);
  const tooOld = now - Date.parse(s.created_at.replace(' ', 'T') + 'Z') > (s.remote ? MAX_AGE_MS.remote : MAX_AGE_MS.local);
  if (tooOld || (idle > 0 && now - s.last_seen > idle * 60_000)) {
    db.prepare('DELETE FROM user_sessions WHERE token_hash = ?').run(s.token_hash);
    return null;
  }
  const u = db.prepare('SELECT id, name, role, active, created_at, last_login FROM users WHERE id = ? AND active = 1').get(s.user_id) as UserRow | undefined;
  if (!u) return null;
  // Written at most every 20 seconds: the screens poll, and the database need not see each one.
  if (now - s.last_seen > 20_000) db.prepare('UPDATE user_sessions SET last_seen = ? WHERE token_hash = ?').run(now, s.token_hash);
  return u;
}

/**
 * Recovery when the owner forgets the PIN: put an empty file named RESET-USERS.txt in the books
 * folder and open the app. Every user is switched off (so this computer works without signing in,
 * as before users were added), the file is renamed so it acts once, and the change is in the log.
 * Someone who can put a file in the books folder could copy the books anyway.
 */
export const RESET_FILE = 'RESET-USERS.txt';
export function applyUserReset(db: DB, dataDir: string): boolean {
  const f = path.join(dataDir, RESET_FILE);
  if (!existsSync(f)) return false;
  ensureUsersSchema(db);
  db.prepare('UPDATE users SET active = 0').run();
  db.prepare('DELETE FROM user_sessions').run();
  audit(db, 'users_reset', 'users', null, { by: RESET_FILE });
  try {
    renameSync(f, path.join(dataDir, `RESET-USERS-done-${new Date().toISOString().slice(0, 10)}.txt`));
  } catch {
    /* stays; users are simply reset again next time */
  }
  return true;
}
