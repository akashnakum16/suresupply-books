/** GST and totals calculation. All money in integer paise. */

export interface LineInput {
  qty: number;
  rate: number; // paise per unit
  discount_pct?: number;
  gst_rate: number; // percent
}

export interface LineTotals {
  taxable: number;
  cgst: number;
  sgst: number;
  igst: number;
  total: number;
}

export type GstMode = 'gst' | 'non_gst' | 'rcm' | 'export' | 'exempt';

export function computeLine(l: LineInput, interstate: boolean, mode: GstMode): LineTotals {
  const gross = l.qty * l.rate;
  const taxable = Math.round(gross * (1 - (l.discount_pct ?? 0) / 100));
  let cgst = 0,
    sgst = 0,
    igst = 0;
  if (mode === 'gst' || mode === 'rcm') {
    const tax = Math.round((taxable * l.gst_rate) / 100);
    if (interstate) igst = tax;
    else {
      cgst = Math.round(tax / 2);
      sgst = tax - cgst;
    }
  }
  // Under reverse charge the supplier does not charge GST; we self-assess, so the bill total excludes it.
  const total = mode === 'rcm' ? taxable : taxable + cgst + sgst + igst;
  return { taxable, cgst, sgst, igst, total };
}

export interface DocTotals extends LineTotals {
  round_off: number;
}

/**
 * Document totals. Freight charged on the same document is part of the value of supply (CGST Act s.15),
 * so it is taxable at the rate of the principal supply (the line with the largest taxable value).
 * doc.taxable therefore includes freight.
 */
export function computeTotals(
  lines: (LineTotals & { gst_rate?: number })[],
  freight: number,
  roundToRupee: boolean,
  mode: GstMode,
  interstate = false,
): DocTotals {
  const sum = lines.reduce(
    (a, l) => ({
      taxable: a.taxable + l.taxable,
      cgst: a.cgst + l.cgst,
      sgst: a.sgst + l.sgst,
      igst: a.igst + l.igst,
      total: a.total + l.total,
    }),
    { taxable: 0, cgst: 0, sgst: 0, igst: 0, total: 0 },
  );
  if (freight) {
    const principal = [...lines].sort((a, b) => b.taxable - a.taxable)[0];
    const f = computeLine({ qty: 1, rate: freight, gst_rate: principal?.gst_rate ?? 0 }, interstate, mode);
    sum.taxable += f.taxable;
    sum.cgst += f.cgst;
    sum.sgst += f.sgst;
    sum.igst += f.igst;
    sum.total += f.total;
  }
  const pre = sum.total;
  const total = roundToRupee ? Math.round(pre / 100) * 100 : pre;
  return { ...sum, round_off: total - pre, total };
}

export function isInterstate(companyStateCode: string, placeOfSupply: string | null | undefined): boolean {
  if (!placeOfSupply) return false;
  return companyStateCode.padStart(2, '0') !== String(placeOfSupply).padStart(2, '0');
}

/** GSTIN format check (15 chars, state code + PAN + entity + Z + checksum). */
export function validGstin(g: string): boolean {
  if (!/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(g)) return false;
  const chars = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const v = chars.indexOf(g[i]);
    const p = v * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(p / 36) + (p % 36);
  }
  const check = (36 - (sum % 36)) % 36;
  return chars[check] === g[14];
}

export const STATES: Record<string, string> = {
  '01': 'Jammu & Kashmir', '02': 'Himachal Pradesh', '03': 'Punjab', '04': 'Chandigarh', '05': 'Uttarakhand',
  '06': 'Haryana', '07': 'Delhi', '08': 'Rajasthan', '09': 'Uttar Pradesh', '10': 'Bihar', '11': 'Sikkim',
  '12': 'Arunachal Pradesh', '13': 'Nagaland', '14': 'Manipur', '15': 'Mizoram', '16': 'Tripura', '17': 'Meghalaya',
  '18': 'Assam', '19': 'West Bengal', '20': 'Jharkhand', '21': 'Odisha', '22': 'Chhattisgarh', '23': 'Madhya Pradesh',
  '24': 'Gujarat', '26': 'Dadra & Nagar Haveli and Daman & Diu', '27': 'Maharashtra', '29': 'Karnataka', '30': 'Goa',
  '31': 'Lakshadweep', '32': 'Kerala', '33': 'Tamil Nadu', '34': 'Puducherry', '35': 'Andaman & Nicobar Islands',
  '36': 'Telangana', '37': 'Andhra Pradesh', '38': 'Ladakh', '97': 'Other Territory', '96': 'Other Country',
};

/** Amount in words, Indian system (lakh, crore). */
export function amountInWords(paise: number): string {
  const ones = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve',
    'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
  const tens = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];
  const two = (n: number) => (n < 20 ? ones[n] : tens[Math.floor(n / 10)] + (n % 10 ? ' ' + ones[n % 10] : ''));
  const three = (n: number) => {
    const h = Math.floor(n / 100), r = n % 100;
    return [h ? ones[h] + ' Hundred' : '', r ? two(r) : ''].filter(Boolean).join(' ');
  };
  const words = (n: number): string => {
    if (n === 0) return 'Zero';
    const parts: string[] = [];
    const crore = Math.floor(n / 1e7); n %= 1e7;
    const lakh = Math.floor(n / 1e5); n %= 1e5;
    const thousand = Math.floor(n / 1e3); n %= 1e3;
    if (crore) parts.push(words(crore) + ' Crore');
    if (lakh) parts.push(two(lakh) + ' Lakh');
    if (thousand) parts.push(two(thousand) + ' Thousand');
    if (n) parts.push(three(n));
    return parts.join(' ');
  };
  const neg = paise < 0;
  const abs = Math.abs(Math.round(paise));
  const rupees = Math.floor(abs / 100), p = abs % 100;
  let s = 'Rupees ' + words(rupees);
  if (p) s += ' and ' + two(p) + ' Paise';
  return (neg ? 'Minus ' : '') + s + ' Only';
}
