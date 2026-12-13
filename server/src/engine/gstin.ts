// GSTIN look-up: an offline decode that always works (state, PAN, kind of business) and,
// when a look-up key is saved in Settings, the registered name, status and addresses from the GST portal
// through a paid look-up service (Appyflow). Nothing is sent anywhere without a key.
import type { DB } from '../db/index.js';
import { getSettings } from '../db/index.js';
import { STATES, validGstin } from './tax.js';
import { UserError } from './documents.js';

const PAN_KIND: Record<string, string> = {
  P: 'Individual / proprietor', C: 'Company', H: 'HUF', F: 'Firm / LLP', A: 'Association of persons', T: 'Trust',
  B: 'Body of individuals', L: 'Local authority', J: 'Artificial juridical person', G: 'Government',
};

export interface GstinAddress { label: string; line1: string; line2: string; city: string; pincode: string; state_code: string }
export interface GstinInfo {
  gstin: string;
  valid: boolean;
  state_code: string;
  state: string;
  pan: string;
  entity: string;
  online: boolean;
  name?: string;
  legal_name?: string;
  trade_name?: string;
  status?: string;
  registered_on?: string;
  constitution?: string;
  addresses?: GstinAddress[];
  note?: string;
}

export function decodeGstin(raw: string): GstinInfo {
  const g = String(raw ?? '').replace(/[\s-]/g, '').toUpperCase();
  const valid = validGstin(g);
  const state_code = g.slice(0, 2);
  const pan = g.slice(2, 12);
  return { gstin: g, valid, state_code, state: STATES[state_code] ?? '', pan, entity: PAN_KIND[pan[3]] ?? '', online: false };
}

type Addr = { bnm?: string; bno?: string; flno?: string; st?: string; loc?: string; city?: string; dst?: string; stcd?: string; pncd?: string };
const STATE_BY_NAME = Object.fromEntries(Object.entries(STATES).map(([c, n]) => [n.toLowerCase(), c]));
function mapAddr(a: Addr | undefined, label: string, fallbackState: string): GstinAddress | null {
  if (!a) return null;
  const line1 = [a.flno, a.bno, a.bnm].filter(Boolean).join(', ');
  const line2 = [a.st, a.loc].filter(Boolean).join(', ');
  const city = a.city || a.dst || '';
  const state_code = STATE_BY_NAME[String(a.stcd ?? '').toLowerCase()] ?? fallbackState;
  if (!line1 && !line2 && !city) return null;
  return { label, line1, line2, city, pincode: String(a.pncd ?? ''), state_code };
}

/** Full look-up. Uses the online service only when Settings has a key; otherwise the offline decode. */
export async function lookupGstin(db: DB, raw: string, fetcher: typeof fetch = fetch): Promise<GstinInfo> {
  const info = decodeGstin(raw);
  if (!info.valid) throw new UserError(`${info.gstin || 'That'} is not a valid GSTIN. Check the 15 characters; the last one is a check digit.`);
  const key = String(getSettings(db).gst_lookup_key ?? '').trim();
  if (!key) return { ...info, note: 'State, PAN and business type filled in from the number. Add a GST look-up key in Settings to fetch the registered name and address too.' };
  let body: Record<string, unknown>;
  try {
    const res = await fetcher(`https://appyflow.in/api/verifyGST?gstNo=${encodeURIComponent(info.gstin)}&key_secret=${encodeURIComponent(key)}`, { signal: AbortSignal.timeout(15000) });
    body = (await res.json()) as Record<string, unknown>;
  } catch {
    return { ...info, note: "Couldn't reach the GST look-up service (no internet?). State and PAN were filled in from the number." };
  }
  const t = body.taxpayerInfo as Record<string, unknown> | undefined;
  if (body.error || !t) {
    return { ...info, note: `The GST look-up service said: ${String(body.message ?? 'no details found')}. State and PAN were filled in from the number.` };
  }
  return fromTaxpayer(info, t);
}

type AddrBlock = { addr?: Addr; adr?: string } | undefined;
function blockAddr(b: AddrBlock, label: string, fallbackState: string): GstinAddress | null {
  if (!b) return null;
  if (b.addr) return mapAddr(b.addr, label, fallbackState);
  if (b.adr) {
    // Public search gives one line: "…, Jamnagar, Gujarat, 361004".
    const text = String(b.adr).trim();
    const pin = text.match(/(\d{6})\s*$/)?.[1] ?? '';
    const parts = text.replace(/,?\s*\d{6}\s*$/, '').split(',').map((x) => x.trim()).filter(Boolean);
    const stateIdx = parts.findIndex((x) => STATE_BY_NAME[x.toLowerCase()]);
    const state_code = stateIdx >= 0 ? STATE_BY_NAME[parts[stateIdx].toLowerCase()] : fallbackState;
    if (stateIdx >= 0) parts.splice(stateIdx, 1);
    const city = parts.length > 1 ? parts.pop()! : '';
    const half = Math.ceil(parts.length / 2);
    return { label, line1: parts.slice(0, half).join(', '), line2: parts.slice(half).join(', '), city, pincode: pin, state_code };
  }
  return null;
}

/** Map a taxpayer record (look-up service or the GST portal's own search) onto the form. */
export function fromTaxpayer(info: GstinInfo, t: Record<string, unknown>): GstinInfo {
  const extra = ((t.adadr as AddrBlock[] | undefined) ?? []).map((x, i) => blockAddr(x, `Branch ${i + 1}`, info.state_code));
  const addresses = [blockAddr(t.pradr as AddrBlock, 'Registered office', info.state_code), ...extra].filter((x): x is GstinAddress => !!x);
  const trade = String(t.tradeNam ?? '').trim();
  const legal = String(t.lgnm ?? '').trim();
  return {
    ...info,
    online: true,
    note: undefined,
    name: trade || legal,
    trade_name: trade,
    legal_name: legal,
    status: String(t.sts ?? ''),
    registered_on: String(t.rgdt ?? ''),
    constitution: String(t.ctb ?? ''),
    addresses,
  };
}
