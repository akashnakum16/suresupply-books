import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import os from 'node:os';
import QRCode from 'qrcode';
import type { DB } from './db/index.js';
import { audit, getSettings } from './db/index.js';
import { UserError } from './engine/documents.js';
import { usersEnabled } from './engine/users.js';

/**
 * Phone access over the office Wi-Fi.
 *
 * Off by default: the server listens on 127.0.0.1 only. When it is turned on
 * (Settings > Phone access) and the app restarts, it listens on the local
 * network too. Requests from this computer never need a PIN. Requests from
 * any other device must sign in with the PIN, and by default can only read.
 */

export const runtime = { host: '127.0.0.1', port: 0 };

const COOKIE = 'books_lan';
const LOCKOUT_TRIES = 5;
const LOCKOUT_MS = 5 * 60_000;
const failures = new Map<string, { n: number; until: number }>();

export function ensureLanTables(db: DB) {
  db.exec(`CREATE TABLE IF NOT EXISTS lan_auth (id INTEGER PRIMARY KEY CHECK (id = 1), pin_salt TEXT, pin_hash TEXT, secret TEXT NOT NULL)`);
  db.prepare('INSERT OR IGNORE INTO lan_auth(id, secret) VALUES (1, ?)').run(randomBytes(32).toString('hex'));
}

/** Whether the server should listen beyond this computer. Read before listen(). */
export function lanEnabled(db: DB) {
  return getSettings(db).lan_enabled === 'Y';
}

export function isLocalRequest(req: FastifyRequest) {
  const a = req.socket.remoteAddress ?? '';
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}

function auth(db: DB) {
  return db.prepare('SELECT * FROM lan_auth WHERE id = 1').get() as { pin_salt: string | null; pin_hash: string | null; secret: string };
}

const hashPin = (pin: string, salt: string) => scryptSync(pin, salt, 32).toString('hex');

/** The cookie value is tied to the current PIN, so changing the PIN signs every phone out. */
function token(db: DB) {
  const a = auth(db);
  return createHmac('sha256', a.secret).update(a.pin_hash ?? '').digest('hex');
}

function cookieValue(req: FastifyRequest) {
  const m = new RegExp(`(?:^|;\\s*)${COOKIE}=([a-f0-9]+)`).exec(req.headers.cookie ?? '');
  return m?.[1] ?? '';
}

function signedIn(db: DB, req: FastifyRequest) {
  const a = auth(db);
  if (!a.pin_hash) return false;
  const got = Buffer.from(cookieValue(req));
  const want = Buffer.from(token(db));
  return got.length === want.length && timingSafeEqual(got, want);
}

/** IPv4 addresses of this computer on the local network. */
export function lanAddresses(): string[] {
  const out: string[] = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const n of list ?? []) if (n.family === 'IPv4' && !n.internal) out.push(n.address);
  }
  // Private ranges first: 192.168.x.x is the usual office Wi-Fi.
  const rank = (ip: string) => (ip.startsWith('192.168.') ? 0 : ip.startsWith('10.') ? 1 : /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ? 2 : 3);
  return out.sort((a, b) => rank(a) - rank(b));
}

const LOGIN_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>SureSupply Books · Sign in</title>
<style>body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#f1f5f9;margin:0;display:flex;min-height:100vh;align-items:center;justify-content:center}
form{background:#fff;border:1px solid #e2e8f0;border-radius:14px;padding:28px;width:min(320px,88vw);box-shadow:0 1px 3px rgba(0,0,0,.06)}
h1{font-size:18px;margin:0 0 4px;color:#0f172a}p{color:#64748b;font-size:14px;margin:0 0 18px}
input{width:100%;box-sizing:border-box;font-size:24px;letter-spacing:8px;text-align:center;padding:10px;border:1px solid #cbd5e1;border-radius:10px}
button{margin-top:14px;width:100%;padding:12px;border:0;border-radius:10px;background:#0f766e;color:#fff;font-size:16px;font-weight:600}
.err{color:#b91c1c;font-size:14px;margin-top:10px;min-height:18px}</style></head>
<body><form id="f"><h1>SureSupply Books</h1><p>Enter the phone access PIN set on the office computer.</p>
<input id="pin" type="password" inputmode="numeric" autocomplete="current-password" maxlength="12" autofocus required>
<button>Sign in</button><div class="err" id="e"></div></form>
<script>document.getElementById('f').onsubmit=async function(ev){ev.preventDefault();var r=await fetch('/api/lan/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({pin:document.getElementById('pin').value})});
if(r.ok){location.href='/'}else{var j=await r.json().catch(function(){return{}});document.getElementById('e').textContent=j.error||'Wrong PIN'}}</script></body></html>`;

function deny(req: FastifyRequest, reply: FastifyReply, status: number, error: string) {
  if (req.url.startsWith('/api/')) return reply.status(status).send({ error });
  if (status === 401) return reply.redirect('/lan-login');
  return reply.status(status).type('text/plain; charset=utf-8').send(error);
}

export function registerLan(app: FastifyInstance, db: DB) {
  ensureLanTables(db);

  app.addHook('onRequest', async (req, reply) => {
    if (isLocalRequest(req)) return;
    const s = getSettings(db);
    if (s.lan_enabled !== 'Y') return deny(req, reply, 403, 'Phone access is turned off on the office computer.');
    const path = req.url.split('?')[0];
    // With users on, phones sign in as a user (routes/users.ts), not with the single phone PIN.
    const users = usersEnabled(db);
    if (users && path === '/lan-login') return reply.redirect('/');
    if (path === '/lan-login' || path === '/api/lan/login' || path === '/favicon.ico') return;
    if (!users && !signedIn(db, req)) return deny(req, reply, 401, 'Sign in with the phone access PIN');
    // Only the office computer can change phone access itself.
    if (path.startsWith('/api/lan') && path !== '/api/lan/logout' && path !== '/api/lan/me') return deny(req, reply, 403, 'Change phone access on the office computer.');
    if (path === '/api/settings' && req.method !== 'GET') return deny(req, reply, 403, 'Change settings on the office computer.');
    if (s.lan_read_only !== 'N' && req.method !== 'GET' && req.method !== 'HEAD' && path !== '/api/lan/logout' && path !== '/api/auth/login' && path !== '/api/auth/logout') {
      return deny(req, reply, 403, 'Phone access is view-only. Turn on "Allow changes from phones" in Settings on the office computer.');
    }
  });

  app.get('/lan-login', async (_req, reply) => reply.type('text/html; charset=utf-8').send(LOGIN_HTML));

  app.post('/api/lan/login', async (req, reply) => {
    const ip = req.socket.remoteAddress ?? '?';
    const f = failures.get(ip);
    if (f && f.until > Date.now()) throw new UserError('Too many wrong PINs. Try again in 5 minutes.');
    const pin = String((req.body as { pin?: string } | undefined)?.pin ?? '');
    const a = auth(db);
    if (!a.pin_hash || !a.pin_salt) throw new UserError('No PIN is set yet. Set one in Settings on the office computer.');
    const ok = timingSafeEqual(Buffer.from(hashPin(pin, a.pin_salt), 'hex'), Buffer.from(a.pin_hash, 'hex'));
    if (!ok) {
      const n = f && f.until && f.until <= Date.now() ? 1 : (f?.n ?? 0) + 1;
      failures.set(ip, { n, until: n >= LOCKOUT_TRIES ? Date.now() + LOCKOUT_MS : 0 });
      audit(db, 'login_failed', 'lan', null, { ip });
      throw new UserError(n >= LOCKOUT_TRIES ? 'Too many wrong PINs. Try again in 5 minutes.' : 'Wrong PIN');
    }
    failures.delete(ip);
    audit(db, 'login', 'lan', null, { ip, agent: req.headers['user-agent'] ?? '' });
    reply.header('Set-Cookie', `${COOKIE}=${token(db)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${60 * 60 * 24 * 90}`);
    return { ok: true };
  });

  app.post('/api/lan/logout', async (_req, reply) => {
    reply.header('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`);
    return { ok: true };
  });

  /** Lets the web app know it is on a phone, and whether it can make changes. */
  app.get('/api/lan/me', async (req) => {
    const s = getSettings(db);
    const local = isLocalRequest(req);
    return { remote: !local, read_only: !local && s.lan_read_only !== 'N' };
  });

  app.get('/api/lan/status', async () => {
    const s = getSettings(db);
    const enabled = s.lan_enabled === 'Y';
    const listening = runtime.host !== '127.0.0.1' && runtime.host !== 'localhost';
    const urls = listening ? lanAddresses().map((ip) => `http://${ip}:${runtime.port}`) : [];
    return {
      enabled,
      listening,
      restart_needed: enabled !== listening,
      read_only: s.lan_read_only !== 'N',
      pin_set: !!auth(db).pin_hash,
      port: runtime.port,
      urls,
      qr: urls[0] ? await QRCode.toString(urls[0], { type: 'svg', margin: 1, width: 180 }) : null,
    };
  });

  app.put('/api/lan', async (req) => {
    const b = (req.body ?? {}) as { enabled?: boolean; read_only?: boolean; pin?: string };
    if (b.pin != null && b.pin !== '') {
      if (!/^\d{4,12}$/.test(b.pin)) throw new UserError('The PIN must be 4 to 12 digits.');
      const salt = randomBytes(16).toString('hex');
      db.prepare('UPDATE lan_auth SET pin_salt = ?, pin_hash = ? WHERE id = 1').run(salt, hashPin(b.pin, salt));
    }
    if (b.enabled && !auth(db).pin_hash) throw new UserError('Set a PIN before turning on phone access.');
    const up = db.prepare('INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
    if (b.enabled != null) up.run('lan_enabled', b.enabled ? 'Y' : 'N');
    if (b.read_only != null) up.run('lan_read_only', b.read_only ? 'Y' : 'N');
    audit(db, 'update', 'lan', null, { enabled: b.enabled, read_only: b.read_only, pin_changed: !!b.pin });
    return { ok: true };
  });
}
