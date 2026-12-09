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
  const pr = (t.pradr as { addr?: Addr } | undefined)?.addr;
  const extra = ((t.adadr as { addr?: Addr }[] | undefined) ?? []).map((x, i) => mapAddr(x.addr, `Branch ${i + 1}`, info.state_code));
  const addresses = [mapAddr(pr, 'Registered office', info.state_code), ...extra].filter((x): x is GstinAddress => !!x);
  const trade = String(t.tradeNam ?? '').trim();
  const legal = String(t.lgnm ?? '').trim();
  return {
    ...info,
    online: true,
    name: trade || legal,
    trade_name: trade,
    legal_name: legal,
    status: String(t.sts ?? ''),
    registered_on: String(t.rgdt ?? ''),
    constitution: String(t.ctb ?? ''),
    addresses,
  };
}
