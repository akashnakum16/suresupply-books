// Enter a vendor bill for goods already received on a Material Inward (GRN): bill number and
// amounts only. Quantities come from the GRN (stock is already in), so no line items to type.
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, qty as fmtQty, today } from '../api';
import { Alert, Button, Field, Input, Modal, Select } from './ui';
import { toast } from './Feedback';

export function QuickBillButton({ grnId, grnNo: oneNo, withIds = [], withNos = [] }: { grnId: number; grnNo: string; withIds?: number[]; withNos?: string[] }) {
  // Part deliveries: other GRNs ticked on the GRN page go on the same vendor bill.
  const grnNo = [oneNo, ...withNos].join(', ');
  const [open, setOpen] = useState(false);
  const [billNo, setBillNo] = useState('');
  const [date, setDate] = useState(today());
  const [taxable, setTaxable] = useState('');
  const [total, setTotal] = useState('');
  const [mode, setMode] = useState('gst');
  const [itc, setItc] = useState(true);
  // Goods QC sent back before the bill came: ask whether the vendor billed them too.
  const ids = [grnId, ...withIds];
  const info = useQuery({ queryKey: ['quick-bill-info', ids.join(',')], queryFn: () => api.get<{ kept: number; returned: number }>(`/api/purchases/quick-bill/info?ids=${ids.join(',')}`), enabled: open });
  const returned = info.data?.returned ?? 0;
  const [full, setFull] = useState<boolean | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const nav = useNavigate();
  const qc = useQueryClient();
  const p = (v: string) => Math.round(Number(String(v).replace(/,/g, '')) * 100);
  const submit = async () => {
    setErr('');
    if (returned > 0 && full === null) return setErr('Choose the quantity the vendor billed.');
    setBusy(true);
    try {
      const r = await api.post<{ id: number; doc_no: string; round_off: number }>('/api/purchases/quick-bill', {
        grn_ids: ids, include_returned: returned > 0 && full === true, bill_no: billNo, bill_date: date, taxable: p(taxable), total: mode === 'gst' ? p(total) : p(taxable), gst_mode: mode, itc,
      });
      await qc.invalidateQueries();
      toast(`Bill ${billNo} posted as ${r.doc_no}${r.round_off ? ` (round-off ₹${(r.round_off / 100).toFixed(2)})` : ''}. ${grnNo} now billed.`);
      if (returned > 0 && full) toast(`This bill includes ${fmtQty(returned)} already sent back. Click Debit Note to Vendor on the bill so you don't pay for them or claim their GST.`, 'warn', 8000);
      setOpen(false);
      nav(`/docs/PURCHASE_BILL/${r.id}`);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <Button size="sm" variant="primary" onClick={() => setOpen(true)}>Vendor bill: just bill no and amount</Button>
      <Modal open={open} onClose={() => setOpen(false)} title={`Vendor bill for goods received on ${grnNo}`}>
        <p className="mb-3 text-sm text-slate-600">The goods are already in stock from {grnNo}, so you can invoice them now. Here you only book the vendor's bill: type its number and amounts. The amount is spread over the items received{withNos.length ? ' on all these GRNs' : ''} (by GRN rate, or by quantity when the GRN has no rate) for costing, and any difference of up to ₹5 goes to round-off.</p>
        {err && <div className="mb-3"><Alert>{err}</Alert></div>}
        {returned > 0 && (
          <div className="mb-3 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm">
            <div className="mb-1 font-medium">{fmtQty(returned)} went back to the vendor. What quantity is on the vendor's bill?</div>
            <label className="flex items-center gap-2 py-0.5"><input type="radio" name="billed-qty" checked={full === true} onChange={() => { setFull(true); setErr(''); }} /> Full quantity received: {fmtQty((info.data?.kept ?? 0) + returned)} (then make a debit note for {fmtQty(returned)})</label>
            <label className="flex items-center gap-2 py-0.5"><input type="radio" name="billed-qty" checked={full === false} onChange={() => { setFull(false); setErr(''); }} /> Only what you kept: {fmtQty(info.data?.kept ?? 0)}</label>
          </div>
        )}
        <div className="grid grid-cols-2 gap-3">
          <Field label="Vendor bill no"><Input value={billNo} onChange={(e) => setBillNo(e.target.value)} autoFocus /></Field>
          <Field label="Bill date"><Input type="date" value={date} onChange={(e) => setDate(e.target.value)} /></Field>
          <Field label="GST on the bill">
            <Select value={mode} onChange={(e) => setMode(e.target.value)}>
              <option value="gst">GST bill</option>
              <option value="non_gst">No GST</option>
              <option value="rcm">Reverse charge (RCM)</option>
            </Select>
          </Field>
          <Field label="Input tax credit">
            <label className="flex items-center gap-1.5 py-1.5 text-sm"><input type="checkbox" checked={itc} disabled={mode === 'non_gst'} onChange={(e) => setItc(e.target.checked)} /> Claim ITC on this bill</label>
          </Field>
          <Field label="Amount before GST ₹"><Input inputMode="decimal" value={taxable} onChange={(e) => setTaxable(e.target.value)} /></Field>
          {mode === 'gst' && <Field label="Bill total ₹ (as printed)"><Input inputMode="decimal" value={total} onChange={(e) => setTotal(e.target.value)} /></Field>}
        </div>
        <div className="mt-4 flex justify-end gap-2">
          <Button onClick={() => setOpen(false)}>Cancel</Button>
          <Button variant="primary" disabled={busy} onClick={() => void submit()}>{busy ? 'Posting…' : 'Post bill'}</Button>
        </div>
      </Modal>
    </>
  );
}
