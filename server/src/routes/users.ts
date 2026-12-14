import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { DB } from '../db/index.js';
import { audit, getSettings } from '../db/index.js';
import { actorStore, type Actor } from '../engine/actor.js';
import { UserError } from '../engine/documents.js';
import { isLocalRequest } from '../lan.js';
import {
  ACTIONS,
  ACTION_TEXT,
  ROLES,
  actionFor,
  can,
  createUser,
  ensureUsersSchema,
  idleMinutes,
  isRole,
  listUsers,
  sessionUser,
  signIn,
  signOut,
  updateUser,
  usersEnabled,
  type Action,
  type UserRow,
} from '../engine/users.js';

/**
 * Who is asking, and may they? Runs on every request:
 *  - Users off (no active user): nothing is checked here. The actor is "This computer" or
 *    "Phone <ip>" so the change log still says where each change came from.
 *  - Users on: the session cookie names the user; /api requests need a session and the role's
 *    permission for the route (engine/users.ts PERMISSIONS), else 401/403 with a plain message.
 * Phone access rules (lan.ts) still apply on top: phones need phone access on, and can only read
 * unless "Allow changes from phones" is on.
 */

const COOKIE = 'books_user';
const actors = new WeakMap<FastifyRequest, Actor>();

function cookieToken(req: FastifyRequest) {
  const m = new RegExp(`(?:^|;\\s*)${COOKIE}=([a-f0-9]+)`).exec(req.headers.cookie ?? '');
  return m?.[1] ?? '';
}

const where = (req: FastifyRequest) => (isLocalRequest(req) ? 'This computer' : `Phone ${req.socket.remoteAddress ?? '?'}`);

/** Phones never change settings, users, restore or phone access; and only read unless allowed. */
function phoneActions(db: DB, actions: Action[]): Action[] {
  const readOnly = getSettings(db).lan_read_only !== 'N';
  return actions.filter((a) => (readOnly ? a === 'view' || a === 'profit' : a !== 'settings' && a !== 'users' && a !== 'restore'));
}

export function meFor(db: DB, req: FastifyRequest) {
  const local = isLocalRequest(req);
  const enabled = usersEnabled(db);
  const user = enabled ? sessionUser(db, cookieToken(req)) : null;
  let actions: Action[] = enabled ? (user ? ROLES[user.role].actions.slice() : []) : [...ACTIONS];
  if (!local) actions = phoneActions(db, actions);
  const role = enabled ? user?.role ?? null : 'owner';
  return {
    users_enabled: enabled,
    signed_in: enabled ? !!user : true,
    user: user ? { id: user.id, name: user.name, role: user.role } : null,
    role,
    role_label: role && isRole(role) ? ROLES[role].label : null,
    actions,
    local,
    remote: !local,
    read_only: !local && getSettings(db).lan_read_only !== 'N',
    idle_minutes: idleMinutes(db),
    actor: user?.name ?? where(req),
  };
}

function setCookie(reply: FastifyReply, token: string, remote: boolean) {
  // This computer: a session cookie (ends when the app closes). Phones: kept up to 30 days.
  reply.header('Set-Cookie', `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict${remote ? `; Max-Age=${30 * 24 * 3600}` : ''}`);
}

export function registerUsers(app: FastifyInstance, db: DB) {
  ensureUsersSchema(db);

  app.addHook('onRequest', (req, reply, done) => {
    const path = req.url.split('?')[0];
    let user: UserRow | null = null;
    const on = usersEnabled(db);
    if (on) user = sessionUser(db, cookieToken(req));
    const actor: Actor = user ? { user: user.name, userId: user.id, role: user.role } : { user: where(req), role: on ? undefined : 'owner' };
    actors.set(req, actor);
    actorStore.enterWith(actor);
    if (!on) return done();
    // A phone while phone access is off: lan.ts turns it away.
    if (!isLocalRequest(req) && getSettings(db).lan_enabled !== 'Y') return done();
    // The app's pages and scripts load before sign-in; the data behind them does not.
    if (!path.startsWith('/api/')) return done();
    const need = actionFor(req.method, req.routeOptions?.url ?? path);
    if (need === 'public') return done();
    if (!user) {
      reply.code(401).send({ error: 'Sign in to continue.', signin: true });
      return;
    }
    if (!can(user.role, need)) {
      reply.code(403).send({ error: `${ROLES[user.role].label} cannot ${ACTION_TEXT[need]}. Ask the owner if you need this.`, forbidden: need });
      return;
    }
    done();
  });
  // Body parsing can lose the async context set above; re-enter it right before each handler.
  app.addHook('preHandler', (req, _reply, done) => {
    const a = actors.get(req);
    if (a) actorStore.run(a, done);
    else done();
  });

  app.get('/api/me', async (req) => meFor(db, req));

  /** Names for the sign-in screen. Empty while users are off. */
  app.get('/api/auth/users', async () =>
    usersEnabled(db) ? listUsers(db).filter((u) => u.active).map((u) => ({ id: u.id, name: u.name, role: u.role, role_label: ROLES[u.role]?.label ?? u.role })) : [],
  );

  app.post('/api/auth/login', async (req, reply) => {
    const b = (req.body ?? {}) as { user_id?: number; pin?: string };
    if (!usersEnabled(db)) throw new UserError('Users are not turned on. Nothing to sign in to.');
    const remote = !isLocalRequest(req);
    const { token, user } = signIn(db, Number(b.user_id), String(b.pin ?? ''), { ip: req.socket.remoteAddress ?? '?', remote });
    setCookie(reply, token, remote);
    // The reply's /api/me as this user would see it.
    const actions = remote ? phoneActions(db, ROLES[user.role].actions.slice()) : ROLES[user.role].actions.slice();
    return { ok: true, user: { id: user.id, name: user.name, role: user.role }, role: user.role, role_label: ROLES[user.role].label, actions };
  });

  app.post('/api/auth/logout', async (req, reply) => {
    const t = cookieToken(req);
    if (t && usersEnabled(db)) {
      const u = sessionUser(db, t);
      if (u) audit(db, 'logout', 'users', u.id, { user: u.name });
    }
    signOut(db, t);
    reply.header('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`);
    return { ok: true };
  });

  // ---- Settings > Users (owner only once users are on; this computer only while they are off) ----
  const officeOnly = (req: FastifyRequest) => {
    if (!isLocalRequest(req) && !usersEnabled(db)) throw new UserError('Add users on the office computer.');
  };

  app.get('/api/users', async () => ({
    enabled: usersEnabled(db),
    users: listUsers(db).map((u) => ({ ...u, role_label: ROLES[u.role]?.label ?? u.role })),
    idle_minutes: idleMinutes(db),
    roles: Object.entries(ROLES).map(([key, r]) => ({ key, label: r.label, actions: r.actions })),
  }));

  app.post('/api/users', async (req, reply) => {
    officeOnly(req);
    const wasOff = !usersEnabled(db);
    const b = (req.body ?? {}) as { name?: string; role?: string; pin?: string };
    const id = createUser(db, b);
    // The first user (the owner) is signed in straight away on this computer, so adding yourself
    // never shows you a sign-in screen in the middle of Settings.
    if (wasOff && isLocalRequest(req)) {
      const { token } = signIn(db, id, String(b.pin ?? ''), { ip: req.socket.remoteAddress ?? '?', remote: false });
      setCookie(reply, token, false);
    }
    return { id, signed_in: wasOff };
  });

  app.put('/api/users/options', async (req) => {
    officeOnly(req);
    const b = (req.body ?? {}) as { idle_minutes?: number | string };
    const n = Number(b.idle_minutes);
    if (!Number.isFinite(n) || n < 0 || n > 24 * 60) throw new UserError('Sign-out after idle: 0 (never) to 1440 minutes.');
    db.prepare("INSERT INTO settings(key,value) VALUES ('users_idle_minutes', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(Math.floor(n)));
    audit(db, 'update', 'settings', null, { users_idle_minutes: Math.floor(n) });
    return { ok: true };
  });

  app.put('/api/users/:id', async (req) => {
    officeOnly(req);
    updateUser(db, Number((req.params as { id: string }).id), (req.body ?? {}) as never);
    return { ok: true };
  });
}
