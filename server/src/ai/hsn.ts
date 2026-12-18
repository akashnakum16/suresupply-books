// Claude suggests HSN / SAC codes for an item from its name. The app's own code list gives Claude
// candidates, and every code Claude sends back is checked against that list before it is shown.
import { z } from 'zod';
import { askJson, type AiContext } from './claude.js';
import { knownHsn, searchHsn } from '../engine/hsn.js';
import { UserError } from '../engine/documents.js';

const shape = z.object({
  suggestions: z.array(z.object({ code: z.string(), why: z.string(), gst_rate: z.number().nullable() })).max(5),
  question: z.string(),
});
const schema = {
  type: 'object',
  additionalProperties: false,
  required: ['suggestions', 'question'],
  properties: {
    suggestions: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['code', 'why', 'gst_rate'],
        properties: { code: { type: 'string' }, why: { type: 'string' }, gst_rate: { type: ['number', 'null'] } },
      },
    },
    question: { type: 'string' },
  },
};

const SYSTEM = `You help a small Indian engineering business pick the HSN (goods) or SAC (services) code for an item in its accounting app.
Give up to 3 codes, best first, as 8-digit HSN codes for goods (6-digit SAC for services). Prefer codes from the candidate list when one fits.
For each, say in one short plain sentence why it fits (what the item is made of and what it is used for decide the heading).
gst_rate: the usual GST rate in percent for that code under the current Indian GST rates, or null if you are not sure. It will be shown as "check".
question: if the name is too vague to be sure (for example a drawing number), one short question to ask the user (e.g. "What is the tank made of?"), else "".`;

export async function suggestHsnWithClaude(ctx: AiContext, input: { name: string; category?: string; notes?: string; uom?: string }) {
  const name = String(input.name ?? '').trim();
  if (!name) throw new UserError('Type the item name first');
  const candidates = (await searchHsn(ctx.db, [name, input.category ?? ''].join(' '), 40)).map((h) => `${h.code} ${h.description.slice(0, 220)}`);
  const text = [
    `Item name: ${name}`,
    input.category ? `Category: ${input.category}` : '',
    input.uom ? `Unit: ${input.uom}` : '',
    input.notes ? `Notes: ${input.notes}` : '',
    '',
    'Candidates from the official list (may be off):',
    ...candidates,
  ].filter((l) => l !== '').join('\n');
  const { data } = await askJson(ctx, { task: 'hsn', system: SYSTEM, content: [{ type: 'text', text }], schema, check: shape, effort: 'low', maxTokens: 4000 });
  const out = [];
  for (const s of data.suggestions) {
    const code = s.code.replace(/\D/g, '');
    const row = await knownHsn(code);
    if (!row) continue;
    out.push({ code: row.code === code ? code : code.length >= 4 ? code : row.code, description: row.d, why: s.why, gst_rate: s.gst_rate });
  }
  return { suggestions: out, question: data.question };
}
