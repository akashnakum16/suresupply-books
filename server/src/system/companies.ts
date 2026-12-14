import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { openDb } from '../db/index.js';
import { UserError } from '../engine/documents.js';
import { STATES, validGstin } from '../engine/tax.js';
import { closeDb } from './backup.js';

/**
 * Several companies, each with its own books.
 *
 * The first company's books stay exactly where they always were (the data folder, "default").
 * Each added company gets its own folder, <data folder>/companies/<slug>, with its own books.db,
 * backups and logs. companies.json in the data folder lists them and remembers which one is open;
 * the desktop app opens that one when it starts. Only one company is open at a time.
 */

export interface Company {
  id: string;
  name: string;
  /** Relative to the data folder: '.' for the default company, else companies/<slug>. */
  folder: string;
  gstin: string;
  state_code?: string;
  created_at: string;
  last_opened: string | null;
}
export interface Registry {
  current: string;
  companies: Company[];
}

export const REGISTRY_FILE = 'companies.json';
export const DEFAULT_ID = 'default';

const now = () => new Date().toISOString();

/** The registry, with the default company always present (even before companies.json exists). */
export function readRegistry(baseDir: string, defaults: { name?: string; gstin?: string } = {}): Registry {
  let reg: Partial<Registry> = {};
  try {
    reg = JSON.parse(readFileSync(path.join(baseDir, REGISTRY_FILE), 'utf8'));
  } catch {
    /* none yet */
  }
  const companies = Array.isArray(reg.companies) ? reg.companies.filter((c) => c && typeof c.id === 'string' && typeof c.folder === 'string') : [];
  if (!companies.some((c) => c.id === DEFAULT_ID)) {
    companies.unshift({ id: DEFAULT_ID, name: defaults.name || 'My Company', folder: '.', gstin: defaults.gstin ?? '', created_at: now(), last_opened: null });
  }
  const current = typeof reg.current === 'string' && companies.some((c) => c.id === reg.current) ? reg.current : DEFAULT_ID;
  return { current, companies };
}

export function writeRegistry(baseDir: string, reg: Registry) {
  mkdirSync(baseDir, { recursive: true });
  const file = path.join(baseDir, REGISTRY_FILE);
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(reg, null, 2));
  renameSync(tmp, file);
}

/** A company's own folder: the data folder itself for the default company. */
export function companyDir(baseDir: string, c: Pick<Company, 'folder'>) {
  return c.folder === '.' ? baseDir : path.join(baseDir, c.folder);
}

const same = (a: string, b: string) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

/** The company whose folder is dataDir, if any. */
export function companyFor(reg: Registry, baseDir: string, dataDir: string) {
  return reg.companies.find((c) => same(companyDir(baseDir, c), dataDir));
}

export function slugify(name: string) {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'company'
  );
}

function cleanGstin(g: unknown) {
  const v = String(g ?? '').toUpperCase().trim();
  if (v && !validGstin(v)) throw new UserError(`GSTIN ${v} looks wrong. Check the 15 characters.`);
  return v;
}

/** Creates fresh books for a new company and adds it to the list. Does not open it. */
export function addCompany(baseDir: string, b: { name?: string; gstin?: string; state_code?: string; fy_start?: string }, defaults: { name?: string; gstin?: string } = {}): Company {
  const name = String(b.name ?? '').trim();
  if (!name) throw new UserError('Give the company a name.');
  if (name.length > 80) throw new UserError('Keep the company name under 80 letters.');
  const gstin = cleanGstin(b.gstin);
  const stateCode = String(b.state_code || (gstin ? gstin.slice(0, 2) : '')).padStart(2, '0');
  if (b.state_code && !STATES[stateCode]) throw new UserError('Choose the state.');
  const fy = String(b.fy_start ?? '').trim();
  if (fy && !/^\d{4}-\d{2}-\d{2}$/.test(fy)) throw new UserError('Financial year start must be a date like 2026-04-01.');
  const reg = readRegistry(baseDir, defaults);
  if (reg.companies.some((c) => c.name.toLowerCase() === name.toLowerCase())) throw new UserError(`There is already a company called ${name}.`);

  const base = slugify(name);
  let slug = base;
  for (let i = 2; reg.companies.some((c) => c.id === slug) || existsSync(path.join(baseDir, 'companies', slug)); i++) slug = `${base}-${i}`;
  const folder = path.join('companies', slug);
  const dir = path.join(baseDir, folder);
  mkdirSync(path.join(dir, 'backups'), { recursive: true });

  // Fresh books, with the company's own details in its settings.
  const db = openDb(path.join(dir, 'books.db'));
  try {
    const up = db.prepare('INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
    db.transaction(() => {
      up.run('company_name', name);
      if (gstin) up.run('gstin', gstin);
      if (STATES[stateCode]) {
        up.run('state_code', stateCode);
        up.run('state', STATES[stateCode]);
      }
      if (fy) up.run('fy_start', fy);
    })();
  } finally {
    closeDb(db);
  }

  const c: Company = { id: slug, name, folder: folder.split(path.sep).join('/'), gstin, state_code: STATES[stateCode] ? stateCode : undefined, created_at: now(), last_opened: null };
  reg.companies.push(c);
  writeRegistry(baseDir, reg);
  return c;
}

/** Renames a company in the list (its letterhead and invoices keep the name in its own Settings). */
export function updateCompany(baseDir: string, id: string, b: { name?: string; gstin?: string }, defaults: { name?: string; gstin?: string } = {}): Company {
  const reg = readRegistry(baseDir, defaults);
  const c = reg.companies.find((x) => x.id === id);
  if (!c) throw new UserError('Company not found');
  if (b.name != null) {
    const name = String(b.name).trim();
    if (!name) throw new UserError('Give the company a name.');
    if (reg.companies.some((x) => x.id !== id && x.name.toLowerCase() === name.toLowerCase())) throw new UserError(`There is already a company called ${name}.`);
    c.name = name;
  }
  if (b.gstin != null) c.gstin = cleanGstin(b.gstin);
  writeRegistry(baseDir, reg);
  return c;
}

/** Marks a company as the one to open (the desktop app restarts into it). */
export function setCurrentCompany(baseDir: string, id: string, defaults: { name?: string; gstin?: string } = {}) {
  const reg = readRegistry(baseDir, defaults);
  const c = reg.companies.find((x) => x.id === id);
  if (!c) throw new UserError('Company not found');
  if (c.id !== DEFAULT_ID && !existsSync(path.join(companyDir(baseDir, c), 'books.db'))) {
    throw new UserError(`The books of ${c.name} are not in ${companyDir(baseDir, c)}. Was the folder moved or deleted?`);
  }
  reg.current = id;
  writeRegistry(baseDir, reg);
  return c;
}

/** Called when a company's books open: remembers it as the last opened. */
export function noteOpened(baseDir: string, dataDir: string, defaults: { name?: string; gstin?: string } = {}) {
  // Nothing is written for someone who never added a second company.
  if (!existsSync(path.join(baseDir, REGISTRY_FILE))) return null;
  const reg = readRegistry(baseDir, defaults);
  const c = companyFor(reg, baseDir, dataDir);
  if (!c) return null;
  c.last_opened = now();
  reg.current = c.id;
  // Keep the list in step with the company's own Settings until it is renamed here.
  if (c.id === DEFAULT_ID && defaults.name && (c.name === 'My Company' || !c.name)) c.name = defaults.name;
  if (!c.gstin && defaults.gstin) c.gstin = defaults.gstin;
  writeRegistry(baseDir, reg);
  return c;
}

/**
 * After "Move books folder" copied the default company (system/backup.ts moveDataFolder), bring
 * the other companies and the list along. All books are closed by then. The old company files are
 * renamed books.db.moved, like the default company's, so nobody keeps working in the old place.
 */
export function moveCompanies(fromDir: string, toDir: string): { ok: boolean; message: string } {
  try {
    const list = path.join(fromDir, REGISTRY_FILE);
    if (existsSync(list)) cpSync(list, path.join(toDir, REGISTRY_FILE));
    const from = path.join(fromDir, 'companies');
    if (!existsSync(from)) return { ok: true, message: 'No other companies' };
    cpSync(from, path.join(toDir, 'companies'), { recursive: true, errorOnExist: false, force: false, filter: (src) => !/books\.db-(wal|shm)$/.test(src) });
    const reg = readRegistry(fromDir);
    for (const c of reg.companies) {
      if (c.id === DEFAULT_ID) continue;
      const old = path.join(companyDir(fromDir, c), 'books.db');
      if (existsSync(old) && existsSync(path.join(companyDir(toDir, c), 'books.db'))) {
        try {
          renameSync(old, `${old}.moved`);
        } catch {
          /* the copy is complete; the old file just stays */
        }
      }
    }
    return { ok: true, message: `Moved ${reg.companies.length - 1} other compan${reg.companies.length === 2 ? 'y' : 'ies'}` };
  } catch (e) {
    return { ok: false, message: `Could not copy the other companies: ${(e as Error).message}` };
  }
}
