import type { FastifyInstance } from 'fastify';
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { DB } from '../db/index.js';
import { audit, getSettings } from '../db/index.js';
import { UserError } from '../engine/documents.js';
import { isLocalRequest } from '../lan.js';
import { DEFAULT_ID, addCompany, companyDir, companyFor, noteOpened, readRegistry, setCurrentCompany, updateCompany } from '../system/companies.js';

/**
 * Companies screen (Settings > Companies). The server lists, adds and renames companies, and
 * records which one to open; the desktop app then restarts into it (web: desktop().relaunch()).
 * Without a data folder (tests that build the app on a bare database) only the open books show.
 */
export function registerCompanies(app: FastifyInstance, db: DB, ctx: { dataDir?: string; registryDir?: string }) {
  const base = ctx.registryDir;
  const defaults = () => {
    const s = getSettings(db);
    return { name: s.company_name, gstin: s.gstin };
  };
  if (base && ctx.dataDir) {
    try {
      noteOpened(base, ctx.dataDir, defaults());
    } catch {
      /* the list is a convenience; the books open regardless */
    }
  }

  app.get('/api/companies', async () => {
    const s = getSettings(db);
    if (!base || !ctx.dataDir) {
      return { available: false, current_id: DEFAULT_ID, companies: [{ id: DEFAULT_ID, name: s.company_name, gstin: s.gstin, folder: '.', current: true, exists: true, last_opened: null }] };
    }
    const reg = readRegistry(base, defaults());
    const open = companyFor(reg, base, ctx.dataDir);
    return {
      available: true,
      current_id: open?.id ?? null,
      data_dir: base,
      companies: reg.companies.map((c) => ({
        ...c,
        // The open company's name and GSTIN come from its own Settings.
        ...(c.id === open?.id ? { gstin: c.gstin || s.gstin } : {}),
        path: companyDir(base, c),
        current: c.id === open?.id,
        exists: existsSync(path.join(companyDir(base, c), 'books.db')),
      })),
    };
  });

  const need = () => {
    if (!base) throw new UserError('Companies are kept by the desktop app. Open SureSupply Books on the office computer.');
    return base;
  };

  app.post('/api/companies', async (req) => {
    if (!isLocalRequest(req)) throw new UserError('Add companies on the office computer.');
    const c = addCompany(need(), (req.body ?? {}) as never, defaults());
    audit(db, 'create', 'companies', null, { id: c.id, name: c.name, folder: c.folder });
    return c;
  });

  app.put('/api/companies/:id', async (req) => {
    if (!isLocalRequest(req)) throw new UserError('Change companies on the office computer.');
    const id = (req.params as { id: string }).id;
    const c = updateCompany(need(), id, (req.body ?? {}) as never, defaults());
    audit(db, 'update', 'companies', null, { id, name: c.name, gstin: c.gstin });
    return c;
  });

  /** Chooses the company to open. The caller then restarts the desktop app into it. */
  app.post('/api/companies/:id/open', async (req) => {
    if (!isLocalRequest(req)) throw new UserError('Switch companies on the office computer: it changes the books for everyone.');
    const id = (req.params as { id: string }).id;
    const c = setCurrentCompany(need(), id, defaults());
    audit(db, 'switch_company', 'companies', null, { to: c.id, name: c.name });
    return { ok: true, id: c.id, name: c.name, restart: true };
  });
}
