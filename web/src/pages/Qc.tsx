import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, fmtDate, qty, today } from '../api';
import { Alert, Button, Field, Input, Modal, PageHeader, Table, Tabs } from '../components/ui';
import { toast } from '../components/Feedback';
import { QcPill } from './Stock';

interface Inspection {
  id: number;
  insp_date: string;
  sample_qty: number;
  accepted: number;
  rejected: number;
  checked_by: string | null;
  remarks: string | null;
}
interface QcLot {
  lot_id: number;
  lot_no: string;
  vendor_series: string | null;
  qc_status: string;
  first_in: string;
  item_id: number;
  item_code: string;
  item_name: string;
  uom: string;
  vendor_name: string | null;
  document_id: number | null;
  doc_type: string | null;
  doc_no: string | null;
  party_ref: string | null;
  in_qc: number;
  accepted: number;
  rejected: number;
  inspections: Inspection[];
}

/** QC queue: lots of QC-required items wait here after the GRN until inspected. */
export default function QcPage() {
  const [tab, setTab] = useState<'pending' | 'all'>('pending');
  const qc = useQueryClient();
  const { data = [], isLoading } = useQuery({ queryKey: ['qc', tab], queryFn: () => api.get<QcLot[]>(`/api/qc${tab === 'all' ? '?all=1' : ''}`) });
  const [open, setOpen] = useState<QcLot | null>(null);
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['qc'] });
    void qc.invalidateQueries({ queryKey: ['stock'] });
    void qc.invalidateQueries({ queryKey: ['lots'] });
  };
  const undo = async (i: Inspection) => {
    try {
      await api.del(`/api/qc/${i.id}`);
      toast('Inspection undone. The goods are back in QC hold.');
      refresh();
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };
  return (
    <div>
      <PageHeader
        title="Quality Check"
        subtitle={<>Goods of items marked <b>Needs QC</b> wait in QC hold after the GRN. Accepted goods go to the store and can be dispatched; rejected goods wait to go back to the vendor (debit note or challan, taking them from rejected stock).</>}
      />
      <Tabs tabs={[['pending', 'Waiting for QC'], ['all', 'All inspections']] as const} value={tab} onChange={setTab} className="mb-4" />
      {!isLoading && !data.length && (
        <div className="rounded-xl border border-dashed border-slate-300 bg-white p-8 text-center text-sm text-slate-500">
          {tab === 'pending' ? <>Nothing is waiting for QC. To hold an item's inward goods for inspection, tick <b>Needs QC</b> on the item (Items page).</> : 'No inspections yet.'}
        </div>
      )}
      {data.length > 0 && (
        <Table>
          <thead><tr><th>Lot</th><th>Item</th><th>Vendor / series</th><th>Inward</th><th>Status</th><th className="!text-right">In QC</th><th className="!text-right">Accepted</th><th className="!text-right">Rejected</th><th>Inspections</th><th></th></tr></thead>
          <tbody>
            {data.map((r) => (
              <tr key={r.lot_id} className="align-top">
                <td className="font-mono text-xs"><Link className="text-brand-600 hover:underline" to={`/trace?lot=${encodeURIComponent(r.lot_no)}&item=${r.item_id}`}>{r.lot_no}</Link></td>
                <td>{r.item_name}<div className="text-xs text-slate-400">{r.item_code}</div></td>
                <td>{r.vendor_name}{r.vendor_series && <div className="text-xs text-slate-500">Series {r.vendor_series}</div>}</td>
                <td>{r.document_id && <Link className="text-brand-600" to={`/docs/${r.doc_type}/${r.document_id}`}>{r.doc_no}</Link>}<div className="text-xs text-slate-400">{fmtDate(r.first_in)}{r.party_ref ? ` · ${r.party_ref}` : ''}</div></td>
                <td><QcPill status={r.qc_status} /></td>
                <td className="num font-semibold">{r.in_qc ? qty(r.in_qc) : ''}</td>
                <td className="num">{r.accepted ? qty(r.accepted) : ''}</td>
                <td className="num">{r.rejected ? qty(r.rejected) : ''}</td>
                <td className="text-xs text-slate-600">
                  {r.inspections.map((i) => (
                    <div key={i.id} className="flex items-center gap-2">
                      <span>{fmtDate(i.insp_date)}: {qty(i.accepted)} ok{i.rejected ? `, ${qty(i.rejected)} rejected` : ''}{i.checked_by ? ` · ${i.checked_by}` : ''}{i.remarks ? ` · ${i.remarks}` : ''}</span>
                      <button className="text-slate-400 hover:text-red-600" title="Undo this inspection" onClick={() => void undo(i)}>undo</button>
                    </div>
                  ))}
                </td>
                <td>{r.in_qc > 0 && <Button size="sm" variant="primary" onClick={() => setOpen(r)}>Inspect</Button>}</td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
      {open && <InspectModal lot={open} onClose={() => setOpen(null)} onDone={() => { setOpen(null); refresh(); }} />}
    </div>
  );
}

function InspectModal({ lot, onClose, onDone }: { lot: QcLot; onClose: () => void; onDone: () => void }) {
  const [f, setF] = useState({ insp_date: today(), accepted: lot.in_qc, rejected: 0, sample_qty: 0, checked_by: '', remarks: '' });
  const [err, setErr] = useState('');
  const left = Math.round((lot.in_qc - f.accepted - f.rejected) * 1000) / 1000;
  const save = async () => {
    try {
      await api.post('/api/qc', { lot_id: lot.lot_id, ...f });
      toast(`QC saved for lot ${lot.lot_no}`);
      onDone();
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  return (
    <Modal open onClose={onClose} title={`QC inspection: lot ${lot.lot_no}`}>
      <div className="space-y-3">
        <div className="text-sm text-slate-600">{lot.item_name} from {lot.vendor_name}{lot.vendor_series ? `, series ${lot.vendor_series}` : ''}. <b>{qty(lot.in_qc)} {lot.uom}</b> waiting.</div>
        {err && <Alert>{err}</Alert>}
        <div className="grid grid-cols-2 gap-3">
          <Field label="Inspection date"><Input type="date" value={f.insp_date} onChange={(e) => setF({ ...f, insp_date: e.target.value })} /></Field>
          <Field label="Sample size (optional)"><Input type="number" step="any" value={f.sample_qty || ''} onChange={(e) => setF({ ...f, sample_qty: Number(e.target.value) })} /></Field>
          <Field label="Accepted qty"><Input type="number" step="any" value={f.accepted} onChange={(e) => setF({ ...f, accepted: Number(e.target.value) })} /></Field>
          <Field label="Rejected qty"><Input type="number" step="any" value={f.rejected} onChange={(e) => setF({ ...f, rejected: Number(e.target.value) })} /></Field>
          <Field label="Checked by"><Input value={f.checked_by} onChange={(e) => setF({ ...f, checked_by: e.target.value })} /></Field>
          <Field label="Remarks / readings"><Input value={f.remarks} onChange={(e) => setF({ ...f, remarks: e.target.value })} placeholder="e.g. OD 24.98–25.02, hardness ok" /></Field>
        </div>
        {left > 0 && <div className="text-xs text-amber-700">{qty(left)} stays in QC hold for a later inspection.</div>}
        {left < 0 && <div className="text-xs text-red-600">That is {qty(-left)} more than is waiting.</div>}
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={left < 0 || f.accepted + f.rejected <= 0} onClick={() => void save()}>Save inspection</Button>
        </div>
      </div>
    </Modal>
  );
}
