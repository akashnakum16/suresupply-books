import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Plus, Lock } from 'lucide-react';
import { api, type Account } from '../api';
import { useAccounts } from '../hooks';
import { Alert, Button, Field, Input, Modal, PageHeader, Select, Table } from '../components/ui';
import { confirmDiscard, toast } from '../components/Feedback';
import { useNavigate } from 'react-router-dom';
import { RowActions, deleteMaster } from '../components/RowActions';
import { saveStore, useEditDirty, useUnsavedChanges } from '../safety/unsaved';
import { InProgressNote, InProgressStrip, useFormDrafts, useOpenDraftFromUrl, type FormDraft } from '../safety/drafts';

const KINDS = ['asset', 'liability', 'equity', 'income', 'expense'];

export default function Accounts() {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { data = [] } = useAccounts();
  const [edit, setEdit] = useState<Partial<Account> | null>(null);
  const [err, setErr] = useState('');
  const dirty = useEditDirty(edit);
  const drafts = useFormDrafts<Partial<Account>>('account');
  const closeForm = () => {
    setEdit(null);
    drafts.detach();
  };
  const keepDraft = async () => {
    if (!edit) return true;
    const ok = await drafts.keep(edit, String(edit.name ?? '').trim() || 'New ledger head (no name yet)', edit.id ?? null);
    if (ok) closeForm();
    return ok;
  };
  const resumeDraft = (d: FormDraft<Partial<Account>>) => {
    setErr('');
    drafts.resume(d);
    setEdit(d.data ?? {});
  };
  useOpenDraftFromUrl(drafts, resumeDraft);
  useUnsavedChanges({ label: edit?.name || 'New ledger head', dirty, onSave: () => save(), onKeep: keepDraft });
  const [q, setQ] = useState('');
  const rows = data.filter((a) => !q || `${a.name} ${a.l1 ?? ''} ${a.l2 ?? ''}`.toLowerCase().includes(q.toLowerCase()));

  const save = async (): Promise<boolean> => {
    setErr('');
    try {
      if (edit!.id) await api.put(`/api/accounts/${edit!.id}`, edit);
      else await api.post('/api/accounts', edit);
      const name = String(edit!.name ?? '');
      setEdit(null);
      await drafts.finish();
      saveStore.markSaved(name);
      toast(`${edit!.id ? 'Saved' : 'Added'} ${name}.`);
      qc.invalidateQueries({ queryKey: ['accounts'] });
      return true;
    } catch (e) {
      setErr((e as Error).message);
      return false;
    }
  };
  const f = (k: keyof Account) => ({ value: (edit?.[k] as string | number | null) ?? '', onChange: (e: { target: { value: string } }) => setEdit((x) => ({ ...x, [k]: e.target.value })) });

  return (
    <div>
      <PageHeader
        title="Chart of Accounts"
        subtitle="Your 3-level heads from Excel (P&L group → cost head → ledger head), plus the system accounts the app posts to."
        actions={<Button variant="primary" onClick={() => setEdit({ name: '', kind: 'expense', l1: '', l2: '', nature: 'Variable', in_pnl: 1, active: 1 })}><Plus size={16} /> New ledger head</Button>}
      />
      <Input className="mb-3 !w-72" placeholder="Search" value={q} onChange={(e) => setQ(e.target.value)} />
      <InProgressStrip drafts={drafts} onOpen={resumeDraft} />
      <Table>
        <thead><tr><th>Ledger head (L3)</th><th>Cost head (L2)</th><th>Group (L1)</th><th>Kind</th><th>Nature</th><th className="!text-right">Def. GST %</th><th></th></tr></thead>
        <tbody>
          {rows.map((a) => (
            <tr key={a.id}>
              <td>
                <button className="flex items-center gap-1.5 text-left font-medium text-brand-600 hover:underline" onClick={() => setEdit(a)}>
                  {a.system_tag && <Lock size={12} className="text-slate-400" />}
                  {a.name}
                </button>
              </td>
              <td>{a.l2}</td>
              <td>{a.l1}</td>
              <td className="capitalize">{a.kind}</td>
              <td>{a.nature}</td>
              <td className="num">{a.default_gst ?? ''}</td>
              <td>
                <RowActions
                  onView={() => navigate(`/books?account=${a.id}`)}
                  onEdit={() => setEdit(a)}
                  onDelete={a.system_tag ? undefined : () => void deleteMaster('accounts', a, () => qc.invalidateQueries({ queryKey: ['accounts'] }))}
                />
              </td>
            </tr>
          ))}
        </tbody>
      </Table>
      <Modal open={!!edit} dirty={dirty} onKeep={keepDraft} onClose={closeForm} title={edit?.id ? `Edit ${edit.name}` : 'New ledger head'}>
        <InProgressNote show={!!drafts.currentId} />
        {err && <div className="mb-3"><Alert>{err}</Alert></div>}
        {edit?.system_tag && <div className="mb-3"><Alert tone="info">This is a system account used by the posting engine. You can rename it but not change its kind.</Alert></div>}
        <div className="grid grid-cols-2 gap-3">
          <Field label="Ledger head (L3)" className="col-span-2"><Input {...f('name')} autoFocus /></Field>
          <Field label="Cost head (L2)"><Input {...f('l2')} /></Field>
          <Field label="Group (L1)"><Input {...f('l1')} list="l1s" /></Field>
          <datalist id="l1s">{[...new Set(data.map((a) => a.l1).filter(Boolean))].map((l) => <option key={l!} value={l!} />)}</datalist>
          <Field label="Kind">
            <Select {...f('kind')} disabled={!!edit?.system_tag}>{KINDS.map((k) => <option key={k} value={k}>{k}</option>)}</Select>
          </Field>
          <Field label="Nature">
            <Select {...f('nature')}>{['Variable', 'Fixed', 'Capital'].map((k) => <option key={k}>{k}</option>)}</Select>
          </Field>
          <Field label="Default GST %"><Input type="number" {...f('default_gst')} /></Field>
          <Field label="Notes"><Input {...f('notes')} /></Field>
        </div>
        <div className="mt-4 flex justify-end gap-2">
          <Button onClick={async () => (await confirmDiscard(dirty, keepDraft)) && closeForm()}>{dirty ? 'Cancel' : 'Close'}</Button>
          <Button onClick={() => void keepDraft()} title="Keep what you typed, even if it's incomplete, and finish it later">Save as in progress</Button>
          <Button variant="primary" onClick={() => void save()}>Save</Button>
        </div>
      </Modal>
    </div>
  );
}
