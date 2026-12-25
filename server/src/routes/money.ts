/** Phase 2 routes: vouchers' helpers, bank statements, reconciliation, books, GST returns, generated files. */
import type { FastifyInstance } from 'fastify';
import { existsSync, statSync, createReadStream } from 'node:fs';
import path from 'node:path';
import type { DB } from '../db/index.js';
import { audit } from '../db/index.js';
import { UserError } from '../engine/documents.js';
import { billOutstanding, openBills, type BillKind } from '../engine/allocations.js';
import {
  accountLedger,
  bankAccounts,
  importStatement,
  linkTxn,
  markBeforeStart,
  listTxns,
  markCleared,
  matchCandidates,
  parseStatement,
  postTxn,
  reconciliation,
  sameTxn,
  setTxnStatus,
  type PostTxnInput,
} from '../engine/bank.js';
import { employeeBankPayments, moveBankPayments, wrongEmployeeLinks } from '../engine/employeematch.js';
import { listEmployees, saveEmployee, deleteEmployee, employeeLedger, postEmployeeEntry, linkEmployeeExpenses, employeeReceipts, bookAsEmployeeLoan, type EmployeeEntry } from '../engine/employees.js';
import { knockOffDesk, partyKnockOff, knockOff, undoKnockOff, autoKnockOff } from '../engine/knockoff.js';
import { gstr1, gstr1Csv, gstr3b } from '../engine/gst.js';
import { draftGstPayment, gstr1Checks, gstr1Json, listFilings, markFiled, reopenFiling, type GstForm } from '../engine/gstfiling.js';
import { itcAtRisk } from '../engine/itc180.js';
import { bankCheck, fixDuplicates, repostTxn } from '../engine/bankcheck.js';
import { directorSummary, postDirectorEntry, listDirectors, saveDirector, deleteDirector, directorLedger, assignUnassigned, type DirectorEntry } from '../engine/director.js';
import { listValues } from '../engine/lists.js';
import { PAY_MODES } from '../engine/doctypes.js';
import { renderAccountLedger, renderPartyStatement, renderStockLedger, renderStoredReport, storeReport } from '../print/statements.js';

const num = (v: unknown) => (v === undefined || v === null || v === '' ? undefined : Number(v));

export function registerMoneyRoutes(app: FastifyInstance, db: DB) {
  // ---- bills and settlement ----
  app.get('/api/bills/open', async (req) => {
    const q = req.query as { kind?: BillKind; party_id?: string; exclude?: string };
    if (q.kind !== 'receivable' && q.kind !== 'payable') throw new UserError('kind must be receivable or payable');
    return openBills(db, q.kind, { partyId: num(q.party_id), excludeFrom: num(q.exclude) });
  });
  app.get('/api/bills/outstanding', async (req) => {
    const q = req.query as { kind?: BillKind; party_id?: string; upto?: string };
    if (q.kind !== 'receivable' && q.kind !== 'payable') throw new UserError('kind must be receivable or payable');
    return billOutstanding(db, q.kind, { partyId: num(q.party_id), upto: q.upto });
  });
  const kindOf = (k?: string): BillKind => {
    if (k !== 'receivable' && k !== 'payable') throw new UserError('kind must be receivable or payable');
    return k;
  };
  app.get('/api/knock-off', async (req) => knockOffDesk(db, kindOf((req.query as { kind?: string }).kind)));
  app.get('/api/knock-off/party/:id', async (req) => partyKnockOff(db, kindOf((req.query as { kind?: string }).kind), Number((req.params as { id: string }).id)));
  app.post('/api/knock-off', async (req) => {
    const b = req.body as { from_id: number; to_id: number; amount: number };
    knockOff(db, Number(b.from_id), Number(b.to_id), Math.round(Number(b.amount)));
    return { ok: true };
  });
  app.delete('/api/knock-off/:id', async (req) => {
    undoKnockOff(db, Number((req.params as { id: string }).id));
    return { ok: true };
  });
  app.post('/api/knock-off/auto', async (req) => {
    const b = req.body as { kind: string; party_id?: number };
    return autoKnockOff(db, kindOf(b.kind), b.party_id ? Number(b.party_id) : null);
  });
  app.get('/api/pay-modes', async () => {
    try {
      const v = listValues(db, 'pay_mode');
      return v.length ? v : PAY_MODES;
    } catch {
      return PAY_MODES;
    }
  });

  // ---- bank check: duplicates, where books and statement part ways, negative cash ----
  app.get('/api/bank/check', async (req) => {
    const bank = Number((req.query as { bank?: string }).bank);
    markBeforeStart(db, bank); // lines imported before this rule existed
    return bankCheck(db, bank);
  });
  app.post('/api/bank/check/fix-duplicates', async (req) => {
    const b = req.body as { bank: number; ids?: number[] };
    return fixDuplicates(db, Number(b.bank), b.ids);
  });
  app.post('/api/bank/txns/:id/repost', async (req) => repostTxn(db, Number((req.params as { id: string }).id), req.body as PostTxnInput));

  // ---- director's money ----
  app.get('/api/director', async () => directorSummary(db));
  app.post('/api/director/entry', async (req) => postDirectorEntry(db, req.body as DirectorEntry));
  app.get('/api/directors', async () => listDirectors(db));
  app.post('/api/directors', async (req) => ({ id: saveDirector(db, req.body as Parameters<typeof saveDirector>[1]) }));
  app.put('/api/directors/:id', async (req) => ({ id: saveDirector(db, { ...(req.body as Parameters<typeof saveDirector>[1]), id: Number((req.params as { id: string }).id) }) }));
  app.delete('/api/directors/:id', async (req) => deleteDirector(db, Number((req.params as { id: string }).id)));
  // :id = a director, or "unassigned" for Director Loan entries not yet in anyone's name.
  app.get('/api/directors/:id/ledger', async (req) => {
    const id = (req.params as { id: string }).id;
    return directorLedger(db, id === 'unassigned' ? null : Number(id));
  });
  app.post('/api/directors/:id/assign-unassigned', async (req) => assignUnassigned(db, Number((req.params as { id: string }).id)));
  app.get('/api/employees', async () => listEmployees(db));
  app.post('/api/employees', async (req) => ({ id: saveEmployee(db, req.body as Parameters<typeof saveEmployee>[1]) }));
  app.put('/api/employees/:id', async (req) => ({ id: saveEmployee(db, { ...(req.body as Parameters<typeof saveEmployee>[1]), id: Number((req.params as { id: string }).id) }) }));
  app.delete('/api/employees/:id', async (req) => deleteEmployee(db, Number((req.params as { id: string }).id)));
  app.get('/api/employees/:id/ledger', async (req) => employeeLedger(db, Number((req.params as { id: string }).id)));
  app.get('/api/employees/wrong-links', async () => wrongEmployeeLinks(db));
  app.get('/api/employees/:id/bank-payments', async (req) => employeeBankPayments(db, Number((req.params as { id: string }).id)));
  // employee_id null = not an employee payment: take it off whoever it is on.
  app.post('/api/employees/move-payments', async (req) => {
    const b = (req.body ?? {}) as { document_ids?: number[]; employee_id?: number | null };
    return moveBankPayments(db, b.document_ids ?? [], b.employee_id ?? null);
  });
  app.post('/api/employees/:id/link-expenses', async (req) => {
    const b = (req.body ?? {}) as { match?: string; apply?: boolean };
    return linkEmployeeExpenses(db, Number((req.params as { id: string }).id), b.match ?? '', !!b.apply);
  });
  app.post('/api/employees/:id/receipts', async (req) => employeeReceipts(db, Number((req.params as { id: string }).id), ((req.body ?? {}) as { match?: string }).match ?? ''));
  app.post('/api/employees/:id/book-as-loan', async (req) =>
    bookAsEmployeeLoan(db, Number((req.params as { id: string }).id), ((req.body ?? {}) as { txn_ids?: number[] }).txn_ids ?? [], (t, input) => repostTxn(db, t, input)),
  );
  app.post('/api/employees/entry', async (req) => postEmployeeEntry(db, req.body as EmployeeEntry));

  // ---- bank and cash accounts ----
  app.get('/api/bank/accounts', async () => bankAccounts(db));
  app.post('/api/bank/accounts', async (req) => {
    const b = req.body as { name?: string; kind?: 'Bank' | 'Cash'; account_no?: string; opening_balance?: number; opening_date?: string };
    if (!b.name?.trim()) throw new UserError('Enter the account name, e.g. "Bank - HDFC 1234"');
    const r = db
      .prepare(`INSERT INTO accounts(name,kind,l1,l2,in_pnl,notes) VALUES (?, 'asset', 'Current Assets', ?, 0, ?)`)
      .run(b.name.trim(), b.kind === 'Cash' ? 'Cash' : 'Bank', b.account_no ?? null);
    audit(db, 'create', 'account', Number(r.lastInsertRowid), b);
    return { id: Number(r.lastInsertRowid) };
  });

  // ---- statements ----
  app.post('/api/bank/statements', async (req) => {
    const file = await req.file();
    if (!file) throw new UserError('Choose the statement file (CSV or Excel)');
    const bank = Number((file.fields.bank_account_id as { value?: string } | undefined)?.value ?? (req.query as { bank?: string }).bank);
    if (!bank) throw new UserError('Pick the bank account');
    const rows = await parseStatement(await file.toBuffer(), file.filename, (file.fields.password as { value?: string } | undefined)?.value);
    return importStatement(db, bank, rows, `${file.filename} @ ${new Date().toISOString()}`);
  });
  app.post('/api/bank/statements/preview', async (req) => {
    const file = await req.file();
    if (!file) throw new UserError('Choose the statement file');
    const rows = await parseStatement(await file.toBuffer(), file.filename, (file.fields.password as { value?: string } | undefined)?.value);
    const bank = Number((file.fields.bank_account_id as { value?: string } | undefined)?.value);
    // How many of these lines are already in the app (from an earlier file or the Excel import).
    let already = 0;
    if (bank) {
      const near = db
        .prepare(`SELECT txn_date, narration, ref_no, withdrawal, deposit, balance, id FROM bank_txns WHERE bank_account_id = ? AND txn_date BETWEEN date(?, '-5 days') AND date(?, '+5 days')`)
        .all(bank, rows.reduce((a, r) => (r.date < a ? r.date : a), rows[0].date), rows.reduce((a, r) => (r.date > a ? r.date : a), rows[0].date)) as { id: number; txn_date: string; narration: string; ref_no: string | null; withdrawal: number; deposit: number; balance: number | null }[];
      const taken = new Set<number>();
      for (const r of rows) {
        const t = near.find((e) => !taken.has(e.id) && sameTxn(r, e));
        if (t) {
          taken.add(t.id);
          already++;
        }
      }
    }
    const total = (k: 'withdrawal' | 'deposit') => rows.reduce((a, r) => a + r[k], 0);
    return { count: rows.length, already, withdrawals: total('withdrawal'), deposits: total('deposit'), from: rows.reduce((a, r) => (r.date < a ? r.date : a), rows[0].date), to: rows.reduce((a, r) => (r.date > a ? r.date : a), rows[0].date), rows: rows.slice(0, 20) };
  });
  app.get('/api/bank/txns', async (req) => {
    const q = req.query as { bank?: string; status?: string; from?: string; to?: string; q?: string };
    return listTxns(db, { bankAccountId: num(q.bank), status: q.status, from: q.from, to: q.to, q: q.q });
  });
  app.post('/api/bank/txns/:id/post', async (req) => postTxn(db, Number((req.params as { id: string }).id), req.body as PostTxnInput));
  app.post('/api/bank/txns/:id/link', async (req) => {
    linkTxn(db, Number((req.params as { id: string }).id), Number((req.body as { document_id: number }).document_id));
    return { ok: true };
  });
  app.post('/api/bank/txns/:id/ignore', async (req) => {
    setTxnStatus(db, Number((req.params as { id: string }).id), 'ignored', (req.body as { note?: string } | undefined)?.note);
    return { ok: true };
  });
  app.post('/api/bank/txns/:id/reopen', async (req) => {
    setTxnStatus(db, Number((req.params as { id: string }).id), 'new');
    return { ok: true };
  });
  app.get('/api/bank/txns/:id/candidates', async (req) => matchCandidates(db, Number((req.params as { id: string }).id)));
  app.post('/api/bank/txns/bulk-post', async (req) => {
    // Posts every to-do line that has a rule (or high-confidence) suggestion.
    const b = req.body as { bank?: number; ids?: number[] };
    const rows = listTxns(db, { bankAccountId: b.bank, status: 'todo' }).filter((t) => !b.ids || b.ids.includes(t.id));
    const done: number[] = [];
    const failed: { id: number; error: string }[] = [];
    for (const t of rows) {
      const s = (t as { suggestion?: { action: string; confidence: string; party_id?: number | null; account_id?: number | null; gst_rate?: number; itc?: boolean; allocations?: { to_doc_id: number; amount: number }[] } }).suggestion;
      if (!s || (s.confidence !== 'rule' && s.confidence !== 'high')) continue;
      try {
        if (s.action === 'IGNORE') setTxnStatus(db, t.id, 'ignored', 'By rule');
        else postTxn(db, t.id, { action: s.action as PostTxnInput['action'], party_id: s.party_id, account_id: s.account_id, gst_rate: s.gst_rate, itc: s.itc, allocations: s.allocations });
        done.push(t.id);
      } catch (e) {
        failed.push({ id: t.id, error: (e as Error).message });
      }
    }
    return { posted: done.length, failed };
  });

  // ---- rules ----
  app.get('/api/bank/rules', async () =>
    db
      .prepare(
        `SELECT r.*, p.name AS party_name, a.name AS account_name FROM bank_rules r
           LEFT JOIN parties p ON p.id = r.party_id LEFT JOIN accounts a ON a.id = r.account_id ORDER BY r.priority, r.id`,
      )
      .all(),
  );
  app.post('/api/bank/rules', async (req) => {
    const b = req.body as Record<string, unknown>;
    if (!String(b.pattern ?? '').trim()) throw new UserError('Enter the text to look for in the narration');
    const r = db
      .prepare(`INSERT INTO bank_rules(pattern,direction,action,party_id,account_id,gst_rate,itc,priority) VALUES (@pattern,@direction,@action,@party_id,@account_id,@gst_rate,@itc,@priority)`)
      .run({ pattern: String(b.pattern).trim(), direction: b.direction ?? 'any', action: b.action, party_id: b.party_id ?? null, account_id: b.account_id ?? null, gst_rate: b.gst_rate ?? 0, itc: b.itc ? 1 : 0, priority: b.priority ?? 100 });
    return { id: Number(r.lastInsertRowid) };
  });
  app.put('/api/bank/rules/:id', async (req) => {
    const b = req.body as Record<string, unknown>;
    db.prepare(
      `UPDATE bank_rules SET pattern=@pattern, direction=@direction, action=@action, party_id=@party_id, account_id=@account_id, gst_rate=@gst_rate, itc=@itc, priority=@priority, active=@active WHERE id=@id`,
    ).run({ id: Number((req.params as { id: string }).id), pattern: b.pattern, direction: b.direction ?? 'any', action: b.action, party_id: b.party_id ?? null, account_id: b.account_id ?? null, gst_rate: b.gst_rate ?? 0, itc: b.itc ? 1 : 0, priority: b.priority ?? 100, active: b.active === 0 ? 0 : 1 });
    return { ok: true };
  });
  app.delete('/api/bank/rules/:id', async (req) => {
    db.prepare('DELETE FROM bank_rules WHERE id = ?').run(Number((req.params as { id: string }).id));
    return { ok: true };
  });

  // ---- reconciliation and books ----
  app.get('/api/bank/reconciliation', async (req) => {
    const q = req.query as { bank?: string; as_of?: string };
    if (!q.bank) throw new UserError('Pick the bank account');
    return reconciliation(db, Number(q.bank), q.as_of || new Date().toISOString().slice(0, 10));
  });
  app.post('/api/documents/:id/cleared', async (req) => {
    markCleared(db, Number((req.params as { id: string }).id), (req.body as { date?: string | null }).date ?? null);
    return { ok: true };
  });
  app.get('/api/ledger/:accountId', async (req) => {
    const q = req.query as { from?: string; to?: string };
    return accountLedger(db, Number((req.params as { accountId: string }).accountId), q.from, q.to);
  });

  // ---- printable statements ----
  const html = (reply: { type: (t: string) => { send: (b: string) => unknown } }, body: string) => reply.type('text/html; charset=utf-8').send(body);
  app.get('/api/parties/:id/statement/print', async (req, reply) => {
    const q = req.query as { from?: string; to?: string };
    return html(reply, renderPartyStatement(db, Number((req.params as { id: string }).id), q.from || undefined, q.to || undefined));
  });
  app.get('/api/ledger/:accountId/print', async (req, reply) => {
    const q = req.query as { from?: string; to?: string };
    return html(reply, renderAccountLedger(db, Number((req.params as { accountId: string }).accountId), q.from || undefined, q.to || undefined));
  });
  app.post('/api/print/report', async (req) => ({ id: storeReport(req.body as { title: string; subtitle?: string; html: string; landscape?: boolean }) }));
  app.get('/api/print/report/:id', async (req, reply) => {
    reply.type('text/html');
    return renderStoredReport(db, (req.params as { id: string }).id);
  });
  app.get('/api/stock/ledger/:itemId/print', async (req, reply) => {
    const q = req.query as { from?: string; to?: string };
    return html(reply, renderStockLedger(db, Number((req.params as { itemId: string }).itemId), q.from || undefined, q.to || undefined));
  });

  // ---- GST ----
  app.get('/api/gst/gstr1', async (req) => gstr1(db, String((req.query as { month?: string }).month ?? '')));
  app.get('/api/gst/gstr3b', async (req) => gstr3b(db, String((req.query as { month?: string }).month ?? '')));
  app.get('/api/gst/gstr1.csv', async (req, reply) => {
    const q = req.query as { month: string; section: string };
    reply.header('Content-Disposition', `attachment; filename="GSTR1-${q.month}-${q.section}.csv"`);
    return reply.type('text/csv; charset=utf-8').send(gstr1Csv(db, q.month, q.section));
  });
  app.get('/api/gst/gstr1-checks', async (req) => gstr1Checks(db, String((req.query as { month?: string }).month ?? '')));
  app.get('/api/gst/gstr1.json', async (req, reply) => {
    const month = String((req.query as { month?: string }).month ?? '');
    const json = gstr1Json(db, month);
    const [y, m] = month.split('-');
    reply.header('Content-Disposition', `attachment; filename="GSTR1_${json.gstin || 'GSTIN'}_${m}${y}.json"`);
    return reply.type('application/json; charset=utf-8').send(JSON.stringify(json));
  });
  app.get('/api/gst/filings', async () => listFilings(db));
  app.put('/api/gst/filings', async (req) => markFiled(db, req.body as { month: string; form: GstForm; filed_on?: string; arn?: string }));
  app.delete('/api/gst/filings', async (req) => {
    const q = req.query as { month: string; form: GstForm; reason?: string };
    return reopenFiling(db, q.month, q.form, q.reason);
  });
  app.post('/api/gst/payment', async (req) => draftGstPayment(db, req.body as { month: string; date?: string; bank_account_id?: number | null }));
  app.get('/api/gst/itc-180', async (req) => itcAtRisk(db, String((req.query as { as_of?: string }).as_of || new Date().toISOString().slice(0, 10))));

  // ---- generated files (PDF archive) ----
  app.post('/api/files', async (req) => {
    const b = req.body as { document_id?: number | null; path: string; size?: number; source?: string };
    if (!b.path) throw new UserError('path required');
    db.prepare(
      `INSERT INTO doc_files(document_id,path,size,source,kind) VALUES (?,?,?,?,?)
       ON CONFLICT(path) DO UPDATE SET document_id = excluded.document_id, size = excluded.size, source = excluded.source, created_at = datetime('now')`,
    ).run(b.document_id ?? null, b.path, b.size ?? null, b.source ?? 'print', path.extname(b.path).slice(1).toLowerCase() || 'pdf');
    return { ok: true };
  });
  app.get('/api/files', async (req) => {
    const q = req.query as { document_id?: string; q?: string; type?: string; party_id?: string; from?: string; to?: string };
    const where: string[] = [];
    const args: Record<string, unknown> = {};
    if (q.document_id) {
      where.push('f.document_id = @doc');
      args.doc = Number(q.document_id);
    }
    if (q.type) {
      where.push('d.doc_type = @type');
      args.type = q.type;
    }
    if (q.party_id) {
      where.push('d.party_id = @party');
      args.party = Number(q.party_id);
    }
    if (q.from) {
      where.push('COALESCE(d.doc_date, f.created_at) >= @from');
      args.from = q.from;
    }
    if (q.to) {
      where.push('COALESCE(d.doc_date, f.created_at) <= @to');
      args.to = q.to + ' 99';
    }
    if (q.q) {
      where.push('(f.path LIKE @q OR d.doc_no LIKE @q OR p.name LIKE @q)');
      args.q = `%${q.q}%`;
    }
    const rows = db
      .prepare(
        `SELECT f.*, d.doc_type, d.doc_no, d.doc_date, d.status, p.name AS party_name FROM doc_files f
           LEFT JOIN documents d ON d.id = f.document_id LEFT JOIN parties p ON p.id = d.party_id
          ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY f.created_at DESC LIMIT 2000`,
      )
      .all(args) as { path: string }[];
    return rows.map((r) => ({ ...r, exists: existsSync(r.path) }));
  });
  app.get('/api/files/:id/raw', async (req, reply) => {
    const f = db.prepare('SELECT path FROM doc_files WHERE id = ?').get(Number((req.params as { id: string }).id)) as { path: string } | undefined;
    if (!f || !existsSync(f.path)) throw new UserError('The file is missing. It may have been moved or the archive drive (e.g. Z:) is not connected.');
    reply.header('Content-Length', statSync(f.path).size);
    reply.header('Content-Disposition', `inline; filename="${path.basename(f.path).replace(/"/g, '')}"`);
    return reply.type(f.path.toLowerCase().endsWith('.pdf') ? 'application/pdf' : 'application/octet-stream').send(createReadStream(f.path));
  });
  app.delete('/api/files/:id', async (req) => {
    // Forgets the entry only; the file on disk is left alone.
    db.prepare('DELETE FROM doc_files WHERE id = ?').run(Number((req.params as { id: string }).id));
    return { ok: true };
  });
}
