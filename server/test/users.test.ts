import { describe, it, expect, beforeEach } from 'vitest';
import { mkdtempSync, writeFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb, type DB } from '../src/db/index.js';
import { buildApp } from '../src/app.js';
import { ACTIONS, PERMISSIONS, ROLES, actionFor, applyUserReset, can, clearSignInFailures, createUser, usersEnabled } from '../src/engine/users.js';

let db: DB;
beforeEach(() => {
  db = openDb(':memory:');
  clearSignInFailures();
});

const cookieOf = (res: { headers: Record<string, unknown> }) => {
  const h = res.headers['set-cookie'];
  const v = Array.isArray(h) ? h[0] : String(h ?? '');
  return v.split(';')[0];
};

describe('permission map', () => {
  it('gives each role the right actions', () => {
    expect(ROLES.owner.actions).toEqual([...ACTIONS]);
    expect(can('accountant', 'post')).toBe(true);
    expect(can('accountant', 'settings')).toBe(false);
    expect(can('accountant', 'users')).toBe(false);
    expect(can('accountant', 'restore')).toBe(false);
    expect(can('data_entry', 'draft')).toBe(true);
    expect(can('data_entry', 'post')).toBe(false);
    expect(can('data_entry', 'profit')).toBe(false);
    expect(can('data_entry', 'masters')).toBe(false);
    expect(can('viewer', 'view')).toBe(true);
    expect(can('viewer', 'draft')).toBe(false);
    expect(can('nobody', 'view')).toBe(false);
  });
  it('maps routes, and defaults unknown routes to read=view, change=post', () => {
    expect(actionFor('POST', '/api/documents')).toBe('draft');
    expect(actionFor('POST', '/api/documents/:id/post')).toBe('post');
    expect(actionFor('DELETE', '/api/documents/:id')).toBe('post');
    expect(actionFor('GET', '/api/reports/pnl')).toBe('profit');
    expect(actionFor('HEAD', '/api/reports/pnl')).toBe('profit');
    expect(actionFor('PUT', '/api/settings')).toBe('settings');
    expect(actionFor('POST', '/api/system/restore')).toBe('restore');
    expect(actionFor('GET', '/api/something-new')).toBe('view');
    expect(actionFor('POST', '/api/something-new')).toBe('post');
    for (const [k, v] of Object.entries(PERMISSIONS)) {
      expect(k).toMatch(/^(GET|POST|PUT|DELETE) \//);
      expect(v === 'public' || (ACTIONS as readonly string[]).includes(v)).toBe(true);
    }
  });
  it('every route in the map exists in the app (no typos)', async () => {
    const app = await buildApp({ db });
    await app.ready();
    // System routes (backup, restore, checks) need a data folder; tests build the app without one.
    const missing = Object.keys(PERMISSIONS)
      .map((k) => k.split(' ') as [string, string])
      .filter(([method, url]) => !url.startsWith('/api/system/') && !app.hasRoute({ method: method as 'GET', url }))
      .map((p) => p.join(' '));
    expect(missing).toEqual([]);
  });
});

describe('users off', () => {
  it('changes nothing: no sign-in, and the change log says "This computer" or the phone', async () => {
    const app = await buildApp({ db });
    const me = (await app.inject({ method: 'GET', url: '/api/me' })).json();
    expect(me).toMatchObject({ users_enabled: false, signed_in: true, role: 'owner', actor: 'This computer' });
    expect(me.actions).toContain('restore');
    const r = await app.inject({ method: 'POST', url: '/api/parties', payload: { name: 'Acme Traders', is_customer: 1 } });
    expect(r.statusCode).toBe(200);
    const row = db.prepare("SELECT user_name FROM audit_log WHERE entity = 'parties' ORDER BY id DESC").get() as { user_name: string };
    expect(row.user_name).toBe('This computer');
  });
  it('the first user must be an Owner, and is signed in straight away', async () => {
    const app = await buildApp({ db });
    const bad = await app.inject({ method: 'POST', url: '/api/users', payload: { name: 'Ravi', role: 'accountant', pin: '1234' } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toMatch(/first user must be an Owner/);
    const ok = await app.inject({ method: 'POST', url: '/api/users', payload: { name: 'Asha', role: 'owner', pin: '1234' } });
    expect(ok.statusCode).toBe(200);
    const c = cookieOf(ok);
    expect(c).toMatch(/^books_user=[a-f0-9]+$/);
    const me = (await app.inject({ method: 'GET', url: '/api/me', headers: { cookie: c } })).json();
    expect(me).toMatchObject({ users_enabled: true, signed_in: true, role: 'owner', user: { name: 'Asha' } });
  });
  it('phones cannot add users while users are off', async () => {
    db.prepare("INSERT INTO settings(key,value) VALUES ('lan_enabled','Y'),('lan_read_only','N') ON CONFLICT(key) DO UPDATE SET value=excluded.value").run();
    const app = await buildApp({ db });
    await app.inject({ method: 'PUT', url: '/api/lan', payload: { pin: '4826', enabled: true, read_only: false } });
    const login = await app.inject({ method: 'POST', url: '/api/lan/login', payload: { pin: '4826' }, remoteAddress: '192.168.1.9' });
    const r = await app.inject({ method: 'POST', url: '/api/users', payload: { name: 'X', role: 'owner', pin: '1234' }, remoteAddress: '192.168.1.9', headers: { cookie: cookieOf(login) } });
    expect(r.statusCode).toBe(400);
    expect(usersEnabled(db)).toBe(false);
  });
});

describe('users on', () => {
  async function setup() {
    const app = await buildApp({ db });
    const owner = await app.inject({ method: 'POST', url: '/api/users', payload: { name: 'Asha', role: 'owner', pin: '1111' } });
    const ownerCookie = cookieOf(owner);
    const ids: Record<string, number> = { owner: owner.json().id };
    for (const [name, role] of [['Ravi', 'accountant'], ['Dev', 'data_entry'], ['Vimla', 'viewer']] as const) {
      const r = await app.inject({ method: 'POST', url: '/api/users', payload: { name, role, pin: '2222' }, headers: { cookie: ownerCookie } });
      expect(r.statusCode).toBe(200);
      ids[role] = r.json().id;
    }
    const signIn = async (role: string, pin = '2222') => {
      const r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { user_id: ids[role], pin } });
      expect(r.statusCode).toBe(200);
      return cookieOf(r);
    };
    return { app, ownerCookie, ids, signIn };
  }

  it('asks everyone to sign in, but lists names for the sign-in screen', async () => {
    const { app } = await setup();
    const r = await app.inject({ method: 'GET', url: '/api/parties' });
    expect(r.statusCode).toBe(401);
    expect(r.json().signin).toBe(true);
    const names = (await app.inject({ method: 'GET', url: '/api/auth/users' })).json();
    expect(names.map((u: { name: string }) => u.name).sort()).toEqual(['Asha', 'Dev', 'Ravi', 'Vimla']);
    expect(JSON.stringify(names)).not.toMatch(/pin/);
    const me = (await app.inject({ method: 'GET', url: '/api/me' })).json();
    expect(me).toMatchObject({ users_enabled: true, signed_in: false, actions: [] });
  });

  it('refuses a wrong PIN and locks after five tries', async () => {
    const { app, ids } = await setup();
    for (let i = 0; i < 4; i++) expect((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { user_id: ids.viewer, pin: '9999' } })).json().error).toBe('Wrong PIN');
    expect((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { user_id: ids.viewer, pin: '9999' } })).json().error).toMatch(/Too many/);
    expect((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { user_id: ids.viewer, pin: '2222' } })).statusCode).toBe(400);
  });

  it('returns 403 with a clear message for what the role cannot do', async () => {
    const { app, signIn } = await setup();
    const dev = await signIn('data_entry');
    const party = db.prepare('INSERT INTO parties(code, name, is_customer) VALUES (?,?,1)').run('C9', 'Shree Traders').lastInsertRowid;
    // Data entry: drafts yes, posting / profit / settings / masters no.
    const draft = await app.inject({ method: 'POST', url: '/api/documents', headers: { cookie: dev }, payload: { doc_type: 'QUOTATION', doc_date: '2026-05-01', party_id: party, lines: [] } });
    expect(draft.statusCode).not.toBe(403);
    expect(draft.statusCode).not.toBe(401);
    const post = await app.inject({ method: 'POST', url: '/api/documents/1/post', headers: { cookie: dev } });
    expect(post.statusCode).toBe(403);
    expect(post.json().error).toBe('Data entry cannot post, cancel, amend or delete entries. Ask the owner if you need this.');
    expect((await app.inject({ method: 'GET', url: '/api/reports/pnl', headers: { cookie: dev } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'PUT', url: '/api/settings', headers: { cookie: dev }, payload: {} })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/parties', headers: { cookie: dev }, payload: { name: 'X' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/api/parties', headers: { cookie: dev } })).statusCode).toBe(200);

    const acc = await signIn('accountant');
    expect((await app.inject({ method: 'GET', url: '/api/reports/pnl', headers: { cookie: acc } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/users', headers: { cookie: acc } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/system/restore', headers: { cookie: acc }, payload: {} })).statusCode).toBe(403);
    expect((await app.inject({ method: 'PUT', url: '/api/settings', headers: { cookie: acc }, payload: {} })).json().error).toMatch(/^Accountant cannot change settings/);

    const viewer = await signIn('viewer');
    expect((await app.inject({ method: 'POST', url: '/api/documents', headers: { cookie: viewer }, payload: {} })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/api/dashboard', headers: { cookie: viewer } })).statusCode).toBe(200);
  });

  it('writes the signed-in name into the change log', async () => {
    const { app, signIn } = await setup();
    const acc = await signIn('accountant');
    const r = await app.inject({ method: 'POST', url: '/api/parties', headers: { cookie: acc }, payload: { name: 'Mehta Steel', is_vendor: 1 } });
    expect(r.statusCode).toBe(200);
    const row = db.prepare("SELECT user_name FROM audit_log WHERE entity = 'parties' AND action = 'create' ORDER BY id DESC").get() as { user_name: string };
    expect(row.user_name).toBe('Ravi');
    const login = db.prepare("SELECT detail FROM audit_log WHERE action = 'login' ORDER BY id DESC").get() as { detail: string };
    expect(JSON.parse(login.detail).user).toBe('Ravi');
  });

  it('signs out, and a switched-off user loses the session', async () => {
    const { app, signIn, ownerCookie, ids } = await setup();
    const v = await signIn('viewer');
    expect((await app.inject({ method: 'GET', url: '/api/parties', headers: { cookie: v } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'PUT', url: `/api/users/${ids.viewer}`, headers: { cookie: ownerCookie }, payload: { active: false } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/parties', headers: { cookie: v } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie: ownerCookie } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/parties', headers: { cookie: ownerCookie } })).statusCode).toBe(401);
  });

  it('never leaves the books without an active Owner', async () => {
    const { app, ownerCookie, ids } = await setup();
    const r = await app.inject({ method: 'PUT', url: `/api/users/${ids.owner}`, headers: { cookie: ownerCookie }, payload: { role: 'accountant' } });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toMatch(/at least one active Owner/);
    expect(() => createUser(db, { name: 'asha', role: 'owner', pin: '1234' })).toThrow(/already a user/);
  });

  it('signs out after the idle time', async () => {
    const { app, signIn, ownerCookie } = await setup();
    const v = await signIn('viewer');
    expect((await app.inject({ method: 'PUT', url: '/api/users/options', headers: { cookie: ownerCookie }, payload: { idle_minutes: 5 } })).statusCode).toBe(200);
    db.prepare('UPDATE user_sessions SET last_seen = ?').run(Date.now() - 6 * 60_000);
    expect((await app.inject({ method: 'GET', url: '/api/parties', headers: { cookie: v } })).statusCode).toBe(401);
  });

  it('phones sign in with a user and PIN instead of the single phone PIN', async () => {
    const { app, ids, ownerCookie } = await setup();
    await app.inject({ method: 'PUT', url: '/api/lan', headers: { cookie: ownerCookie }, payload: { pin: '4826', enabled: true, read_only: false } });
    const phone = { remoteAddress: '192.168.1.40' };
    expect((await app.inject({ method: 'GET', url: '/lan-login', ...phone })).headers.location).toBe('/');
    expect((await app.inject({ method: 'GET', url: '/api/parties', ...phone })).statusCode).toBe(401);
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { user_id: ids.accountant, pin: '2222' }, ...phone });
    expect(login.statusCode).toBe(200);
    expect(String(login.headers['set-cookie'])).toMatch(/Max-Age=/);
    const c = cookieOf(login);
    expect((await app.inject({ method: 'GET', url: '/api/parties', headers: { cookie: c }, ...phone })).statusCode).toBe(200);
    const me = (await app.inject({ method: 'GET', url: '/api/me', headers: { cookie: c }, ...phone })).json();
    expect(me).toMatchObject({ remote: true, user: { name: 'Ravi' } });
    expect(me.actions).not.toContain('settings');
    // Phone access off again: phones are turned away whoever they are.
    await app.inject({ method: 'PUT', url: '/api/lan', headers: { cookie: ownerCookie }, payload: { enabled: false } });
    expect((await app.inject({ method: 'GET', url: '/api/parties', headers: { cookie: c }, ...phone })).statusCode).toBe(403);
  });

  it('RESET-USERS.txt in the books folder switches users off (forgotten owner PIN)', async () => {
    await setup();
    const dir = mkdtempSync(path.join(os.tmpdir(), 'books-reset-'));
    expect(applyUserReset(db, dir)).toBe(false);
    writeFileSync(path.join(dir, 'RESET-USERS.txt'), '');
    expect(applyUserReset(db, dir)).toBe(true);
    expect(usersEnabled(db)).toBe(false);
    expect(existsSync(path.join(dir, 'RESET-USERS.txt'))).toBe(false);
  });
});
