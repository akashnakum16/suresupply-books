import { ARTICLES, type Block } from '../web/src/help/content';
import { MODULES } from '../web/src/nav';

const flat = (b: Block): string => {
  if ('p' in b) return b.p;
  if ('h' in b) return `## ${b.h}`;
  if ('steps' in b) return b.steps.map((s, i) => `${i + 1}. ${s}`).join('\n');
  if ('list' in b) return b.list.map((s) => `- ${s}`).join('\n');
  if ('tip' in b) return `Tip: ${b.tip}`;
  return `Warning: ${b.warn}`;
};

export function buildKnowledge() {
  return {
    screens: MODULES.flatMap((m) => m.pages.map((p) => ({ menu: m.label, label: p.label, path: p.to }))),
    articles: ARTICLES.filter((a) => a.category !== 'Coming soon').map((a) => ({
      id: a.id,
      title: a.title,
      category: a.category,
      summary: a.summary,
      routes: a.routes ?? [],
      text: a.body.map(flat).join('\n\n'),
    })),
  };
}
