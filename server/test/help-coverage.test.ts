// Keeps the menu, routes, help articles and tours in step with each other.
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MODULES } from '../../web/src/nav';
import { ARTICLES, articlesForPath } from '../../web/src/help/content';
import { TOURS } from '../../web/src/help/tours';
import { DOC_TYPE_LIST } from '../src/engine/doctypes';

const web = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../web/src');
const appSrc = readFileSync(path.join(web, 'App.tsx'), 'utf8');
const ROUTES = [...appSrc.matchAll(/\['(\/[^']*)', </g)].map((m) => m[1]);

/** Can the app open this path? (Same rule as the router: PAGES, or /docs/<TYPE>[/new|/id].) */
function routed(p: string): boolean {
  const clean = p.split(/[?#]/)[0];
  const doc = clean.match(/^\/docs\/([A-Z_]+)(\/(new|\d+))?$/);
  if (doc) return (DOC_TYPE_LIST as string[]).includes(doc[1]);
  if (clean === '/') return true;
  return ROUTES.some((r) => r === clean || (r.includes(':') && new RegExp(`^${r.replace(/:[^/]+/g, '[^/]+')}$`).test(clean)));
}

const navPages = MODULES.flatMap((m) => m.pages.map((p) => p.to));

describe('menu and routes', () => {
  it('finds the PAGES list in App.tsx', () => expect(ROUTES.length).toBeGreaterThan(10));
  it.each(navPages)('menu entry %s opens a screen', (to) => expect(routed(to)).toBe(true));
  it('every Home tile action opens a screen', () => {
    for (const m of MODULES) if (m.action) expect(routed(m.action.to), m.action.to).toBe(true);
  });
});

describe('help coverage', () => {
  it.each(navPages)('screen %s has its own help article', (to) => {
    // The generic "Drafts, posting, amending" article covers every /docs screen; each screen still needs its own.
    const own = articlesForPath(to).filter((a) => a.id !== 'draft-post-cancel');
    expect(own.length, `add an article with routes: ['${to}'] to web/src/help/content.ts`).toBeGreaterThan(0);
  });
  it('article ids are unique', () => {
    const ids = ARTICLES.map((a) => a.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
  it('links inside articles go somewhere real', () => {
    const ids = new Set(ARTICLES.map((a) => a.id));
    const bad: string[] = [];
    for (const a of ARTICLES) {
      const text = JSON.stringify(a.body) + a.summary;
      for (const [, target] of text.matchAll(/\]\(([^)]+)\)/g)) {
        if (target.startsWith('help:')) { if (!ids.has(target.slice(5))) bad.push(`${a.id} → ${target}`); }
        else if (!routed(target)) bad.push(`${a.id} → ${target}`);
      }
      if (a.tour && !TOURS.some((t) => t.id === a.tour)) bad.push(`${a.id} → tour ${a.tour}`);
    }
    expect(bad).toEqual([]);
  });
});

describe('guided tours', () => {
  it('tour pages and step routes open a screen', () => {
    const bad: string[] = [];
    for (const t of TOURS) {
      if (!routed(t.page)) bad.push(`${t.id} page ${t.page}`);
      for (const s of t.steps) if (s.route && !routed(s.route)) bad.push(`${t.id} step ${s.route}`);
    }
    expect(bad).toEqual([]);
  });
  it('every data-tour target a tour points at exists in the code', () => {
    const src = execAll(web);
    const missing = TOURS.flatMap((t) => t.steps.filter((s) => s.target && !src.includes(`data-tour="${s.target}"`) && !src.includes(`tour="${s.target}"`)).map((s) => `${t.id}: ${s.target}`));
    expect(missing).toEqual([]);
  });
});

function execAll(dir: string): string {
  let out = '';
  for (const f of readdirSync(dir)) {
    const p = path.join(dir, f);
    if (statSync(p).isDirectory()) out += execAll(p);
    else if (f.endsWith('.tsx')) out += readFileSync(p, 'utf8');
  }
  return out;
}
