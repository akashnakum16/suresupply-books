// The Claude Desktop connector: a local MCP server inside the app, so Claude on Akash's own Claude plan can
// work on the books without an API key. Claude Desktop starts electron/claude-connector.cjs, which passes
// each MCP message to POST /mcp here. Only this computer can call it, and only with the connector token.
//
// What Claude can do through it is the same as in the chat panel, and no more: look things up, read the
// files uploaded in the app, and leave drafts and proposals on Claude Assistant › Approvals. It cannot post,
// cancel, delete, approve or change settings. Akash approves in the app.
import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type Anthropic from '@anthropic-ai/sdk';
import type { DB } from '../db/index.js';
import { audit, getSettings } from '../db/index.js';
import { UserError } from '../engine/documents.js';
import { isLocalRequest } from '../lan.js';
import { toLines, words } from '../engine/pdfstatement.js';
import { CHAT_TOOLS, chatSystem, runTool, type ChatCaller } from './chat.js';
import { BILL_INSTRUCTIONS, billMasters, billSchema } from './bills.js';
import { BANK_INSTRUCTIONS, bankAnswerSchema, bankPrompt, saveBankDrafts, type BankDraft } from './bank.js';
import { KIND_LABEL, RETURN_INSTRUCTIONS, completeBill, completeReturn, returnSchema, uploadFile, waitingUploads } from './inbox.js';
import { bookkeepingRules } from './rules.js';

export const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

/** The connector acts for the owner but can only draft: proposals still need Approve in the app. */
const CALLER: ChatCaller = { actions: ['view', 'draft', 'masters', 'profit'], name: 'Claude Desktop' };

type Content = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };
interface Tool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', additionalProperties: false, properties, required });
const SHARED = new Set(['find_records', 'find_documents', 'get_document', 'party_account', 'report', 'query_books', 'read_help', 'approvals_status', 'propose_document', 'propose_convert', 'propose_party']);

const OWN_TOOLS: Tool[] = [
  {
    name: 'books_guide',
    description: 'START HERE. How SureSupply Books works: the company, the bookkeeping rules to follow, every screen, the manual index and the database tables. Read it once at the start of a conversation.',
    inputSchema: obj({}),
  },
  {
    name: 'uploads_to_read',
    description: 'Files uploaded in the app that wait for you to read them (vendor bills, filed GSTR-1 / GSTR-3B). Bank statements and GSTR-2B are sorted by the app itself.',
    inputSchema: obj({}),
  },
  {
    name: 'read_upload',
    description: 'Open one uploaded file: you get the file (picture or the PDF text), the instructions for reading it, and the masters to match against. Then call save_bill_reading or save_return_reading with what you read.',
    inputSchema: obj({ upload_id: { type: 'integer' } }, ['upload_id']),
  },
  {
    name: 'save_bill_reading',
    description: 'Save what you read from an uploaded vendor bill. The app checks it (GSTIN, totals, duplicates) and puts it on Approvals; approving makes a DRAFT purchase bill or expense with the bill attached.',
    inputSchema: obj({ upload_id: { type: 'integer' }, reading: billSchema }, ['upload_id', 'reading']),
  },
  {
    name: 'save_return_reading',
    description: 'Save the totals you read from an uploaded filed GSTR-1 or GSTR-3B. The app compares them with the books table by table and lists the differences on Approvals, with "mark filed".',
    inputSchema: obj({ upload_id: { type: 'integer' }, reading: returnSchema }, ['upload_id', 'reading']),
  },
  {
    name: 'bank_lines_to_draft',
    description: 'Bank statement lines (imported in the app) that are not matched yet and no bank rule covers, with everything needed to draft them: ledgers, parties, open bills and how similar lines were booked before. Up to 60 at a time.',
    inputSchema: obj({ bank_account_id: { type: 'integer' }, from: { type: 'string', description: 'YYYY-MM-DD' }, to: { type: 'string', description: 'YYYY-MM-DD' }, limit: { type: 'integer' } }),
  },
  {
    name: 'save_bank_drafts',
    description: 'Save your drafts for bank lines (one per txn_id from bank_lines_to_draft). They wait on Approvals; nothing is posted until Akash approves.',
    inputSchema: obj({ lines: (bankAnswerSchema as { properties: { lines: unknown } }).properties.lines }, ['lines']),
  },
];

export function mcpTools(): Tool[] {
  const shared = (CHAT_TOOLS as Anthropic.Beta.BetaTool[])
    .filter((t) => SHARED.has(t.name))
    .map((t) => ({ name: t.name, description: t.description ?? '', inputSchema: t.input_schema as Record<string, unknown> }));
  return [...OWN_TOOLS, ...shared];
}

function instructions(db: DB) {
  const s = getSettings(db);
  return `SureSupply Books is ${s.company_name || 'the company'}'s accounting, GST and stock app, open on this computer. You work on its books for the owner. You can look things up and prepare drafts; you cannot post or change anything yourself. Every draft waits on Claude Assistant › Approvals in the app, where the owner approves it.

Monthly work, when asked to "sort my uploads" or "do the month":
1. uploads_to_read, then read_upload + save_bill_reading / save_return_reading for each file.
2. bank_lines_to_draft, then save_bank_drafts, until no lines are left.
3. approvals_status, and tell the owner in a few lines what is waiting and anything that looks wrong.
Call books_guide first for the rules and the app's structure.

${bookkeepingRules(db)}`;
}

/** A chat in the app that holds this connector's proposals, one per day, so they show in the app. */
function connectorChat(db: DB): number {
  const title = `Claude Desktop ${new Date().toISOString().slice(0, 10)}`;
  const c = db.prepare('SELECT id FROM ai_chats WHERE title = ?').get(title) as { id: number } | undefined;
  if (c) return c.id;
  const msgs = [{ role: 'user', content: [{ type: 'text', text: 'Work from Claude Desktop through the SureSupply Books connector.' }] }, { role: 'assistant', content: [{ type: 'text', text: 'Proposals from Claude Desktop appear below. Approve or reject each one.' }] }];
  return Number(db.prepare('INSERT INTO ai_chats(title, messages) VALUES (?,?)').run(title, JSON.stringify(msgs)).lastInsertRowid);
}

async function pdfAsText(data: Buffer): Promise<string> {
  const lines = toLines(await words(data));
  return lines.map((l) => l.cells.map((c) => c.s).join('  ')).join('\n');
}

const tsv = (rows: (string | number | null)[][]) => rows.map((r) => r.map((v) => String(v ?? '').replace(/[\t\n]/g, ' ')).join('\t')).join('\n');

export async function callTool(db: DB, name: string, args: Record<string, unknown>): Promise<Content[]> {
  const text = (t: string): Content[] => [{ type: 'text', text: t }];
  switch (name) {
    case 'books_guide':
      return text(chatSystem(db).replace(/sit in a chat panel on every screen/, 'are connected to the app from Claude Desktop'));
    case 'uploads_to_read': {
      const w = waitingUploads(db);
      return text(
        w.length
          ? JSON.stringify(w.map((u) => ({ upload_id: u.id, file: u.file_name, kind: KIND_LABEL[u.kind], month: u.month, uploaded: u.created_at })))
          : 'No uploaded files are waiting to be read.',
      );
    }
    case 'read_upload': {
      const f = uploadFile(db, Number(args.upload_id));
      if (f.status !== 'waiting') return text('That file was already read. Its result is on Approvals.');
      const out: Content[] = [];
      if (f.kind === 'bill') {
        const m = billMasters(db);
        const s = getSettings(db);
        out.push({
          type: 'text',
          text: [
            BILL_INSTRUCTIONS,
            `Our company (the buyer): ${s.company_name || '?'}${s.gstin ? `, GSTIN ${s.gstin}` : ''}, state code ${s.state_code || '?'}.`,
            `## Vendors (id, name, GSTIN)\n${tsv(m.vendors.map((v) => [v.id, v.name, v.gstin]))}`,
            `## Items (id, code, name, HSN, type, unit)\n${tsv(m.items.map((i) => [i.id, i.code, i.name, i.hsn, i.type, i.uom]))}`,
            `## Ledgers for non-stock lines (id, name, kind, group)\n${tsv(m.ledgers.map((a) => [a.id, a.name, a.kind, a.l1]))}`,
            `Read the bill below (upload ${f.id}, ${f.file_name}) and call save_bill_reading with upload_id ${f.id}.`,
          ].join('\n\n'),
        });
      } else {
        out.push({ type: 'text', text: `${RETURN_INSTRUCTIONS}\n\nRead the return below (upload ${f.id}, ${f.file_name}) and call save_return_reading with upload_id ${f.id}.` });
      }
      const mime = f.file_mime ?? '';
      if (mime.startsWith('image/')) out.push({ type: 'image', data: f.file_data!.toString('base64'), mimeType: mime });
      else {
        const t = await pdfAsText(f.file_data!).catch(() => '');
        out.push({
          type: 'text',
          text: t.trim()
            ? `--- ${f.file_name} (text of the PDF, line by line) ---\n${t.slice(0, 60_000)}`
            : `${f.file_name} is a scanned PDF with no text in it. Tell the owner to upload a photo (JPG or PNG) of each page instead, then reject nothing and move on.`,
        });
      }
      return out;
    }
    case 'save_bill_reading': {
      const r = completeBill(db, Number(args.upload_id), args.reading);
      return text(`Saved (suggestion ${r.suggestion_id}). ${r.summary}`);
    }
    case 'save_return_reading': {
      const r = completeReturn(db, Number(args.upload_id), args.reading);
      return text(r.summary);
    }
    case 'bank_lines_to_draft': {
      const limit = Math.min(Math.max(Number(args.limit) || 40, 1), 60);
      const p = bankPrompt(db, { bankAccountId: args.bank_account_id ? Number(args.bank_account_id) : undefined, from: args.from as string | undefined, to: args.to as string | undefined, limit });
      if (!p.lines.length) return text('No bank lines are waiting to be drafted.');
      return text(`${BANK_INSTRUCTIONS}\n\n${p.text}\n\nCall save_bank_drafts with one entry per txn_id above.`);
    }
    case 'save_bank_drafts': {
      const r = saveBankDrafts(db, (args.lines ?? []) as BankDraft[]);
      return text(`Saved ${r.drafted} draft${r.drafted === 1 ? '' : 's'} to Approvals.${r.skipped.length ? ` Skipped txn_id ${r.skipped.join(', ')} (already booked or already drafted).` : ''}`);
    }
    default: {
      if (!SHARED.has(name)) throw new UserError(`Unknown tool ${name}`);
      const st = { chatId: connectorChat(db), caller: CALLER, proposals: [] as number[] };
      const out = runTool(db, st as Parameters<typeof runTool>[1], name, args, `mcp_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`);
      return text(st.proposals.length ? `${out}\n\nThis proposal now waits on Claude Assistant › Approvals in the app.` : out);
    }
  }
}

interface RpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export async function handleRpc(db: DB, msg: RpcRequest, version: string) {
  const ok = (result: unknown) => ({ jsonrpc: '2.0', id: msg.id ?? null, result });
  const fail = (code: number, message: string) => ({ jsonrpc: '2.0', id: msg.id ?? null, error: { code, message } });
  switch (msg.method) {
    case 'initialize': {
      const asked = String(msg.params?.protocolVersion ?? '');
      return ok({
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'suresupply-books', title: 'SureSupply Books', version },
        instructions: instructions(db),
      });
    }
    case 'ping':
      return ok({});
    case 'tools/list':
      return ok({ tools: mcpTools() });
    case 'tools/call': {
      const name = String(msg.params?.name ?? '');
      const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
      if (!mcpTools().some((t) => t.name === name)) return fail(-32602, `Unknown tool: ${name}`);
      try {
        return ok({ content: await callTool(db, name, args) });
      } catch (e) {
        const m = e instanceof UserError ? e.message : (e as Error).message;
        return ok({ content: [{ type: 'text', text: `Error: ${m}` }], isError: true });
      }
    }
    default:
      return fail(-32601, `Method not found: ${msg.method}`);
  }
}

const same = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/** POST /mcp (Streamable HTTP, JSON responses, no sessions). Local requests with the connector token only. */
export function registerMcp(app: FastifyInstance, db: DB, opts: { token?: string | null; version: string }) {
  app.post('/mcp', async (req, reply) => {
    const token = opts.token;
    const given = String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
    if (!token || !isLocalRequest(req) || !same(given, token)) return reply.code(401).send({ error: 'Not allowed' });
    // Only the connector on this computer talks to /mcp. A web page in a browser always sends an Origin, and a
    // DNS-rebinding page sends its own host name: both are refused even if they somehow had the token.
    if (req.headers.origin) return reply.code(403).send({ error: 'Not allowed from a browser' });
    if (!/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(String(req.headers.host ?? ''))) return reply.code(403).send({ error: 'Not allowed' });
    if (getSettings(db).claude_desktop === 'N') return reply.code(403).send({ error: 'Claude Desktop is switched off in Settings › Claude.' });
    const body = req.body as RpcRequest | RpcRequest[];
    if (Array.isArray(body)) return reply.code(400).send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Batches are not supported' } });
    if (!body || body.jsonrpc !== '2.0' || typeof body.method !== 'string') return reply.code(400).send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } });
    // Notifications and responses get no answer.
    if (body.id === undefined || body.id === null) return reply.code(202).send();
    // Every tool Claude Desktop uses is written to the change log (the tool name only, not what it read).
    if (body.method === 'tools/call') audit(db, 'claude_desktop', 'connector', null, { tool: String((body.params as { name?: unknown } | undefined)?.name ?? '') });
    return reply.header('content-type', 'application/json').send(await handleRpc(db, body, opts.version));
  });
  app.get('/mcp', async (_req, reply) => reply.code(405).header('allow', 'POST').send());
}
