import ExcelJS from 'exceljs';
import type { DB } from '../db/index.js';
import { audit, getSettings } from '../db/index.js';

/**
 * Logo, stamp and signature from the v16 workbook's print templates.
 *
 * The workbook embeds three pictures in its invoice / challan / PO sheets: the company
 * logo (wide, usually PNG), the round company seal (about square) and the signature
 * (wide, smaller). They carry no useful names, so they are told apart by shape:
 * the most square one is the stamp, the widest of the rest is the logo, the other
 * is the signature. Settings › Branding shows all three, so a wrong guess is easy to fix.
 */
export interface Branding {
  logo?: string;
  stamp?: string;
  signature?: string;
}

function imageSize(buf: Buffer, ext: string): { w: number; h: number } | null {
  if (ext === 'png' && buf.length > 24 && buf.toString('ascii', 12, 16) === 'IHDR') return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
  if (ext === 'jpeg' || ext === 'jpg') {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) return null;
      const marker = buf[i + 1];
      const len = buf.readUInt16BE(i + 2);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7) };
      i += 2 + len;
    }
  }
  return null;
}

const MIME: Record<string, string> = { png: 'png', jpeg: 'jpeg', jpg: 'jpeg', gif: 'gif' };

export function brandingFromWorkbook(wb: ExcelJS.Workbook): Branding {
  const media = ((wb as unknown as { model: { media?: { type: string; extension: string; buffer?: Buffer }[] } }).model.media ?? [])
    .filter((m) => m.type === 'image' && m.buffer && MIME[m.extension?.toLowerCase()])
    .map((m) => {
      const ext = m.extension.toLowerCase();
      const size = imageSize(m.buffer!, ext);
      return { ext, buf: m.buffer!, aspect: size && size.h ? size.w / size.h : 0, area: size ? size.w * size.h : 0 };
    })
    .filter((m) => m.aspect > 0 && m.buf.length < 2_000_000);
  if (!media.length) return {};
  const url = (m: (typeof media)[number]) => `data:image/${MIME[m.ext]};base64,${m.buf.toString('base64')}`;
  const out: Branding = {};
  const square = media.filter((m) => m.aspect > 0.75 && m.aspect < 1.33).sort((a, b) => b.area - a.area)[0];
  if (square) out.stamp = url(square);
  const wide = media.filter((m) => m !== square && m.aspect >= 1.5).sort((a, b) => b.aspect - a.aspect);
  if (wide[0]) out.logo = url(wide[0]);
  if (wide[1]) out.signature = url(wide[1]);
  return out;
}

/** Save found images into settings. Existing images are kept unless `overwrite`. */
export function saveBranding(db: DB, b: Branding, overwrite: boolean): string[] {
  const s = getSettings(db);
  const up = db.prepare('INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  const saved: string[] = [];
  for (const [k, v] of [['logo_data', b.logo], ['stamp_data', b.stamp], ['signature_data', b.signature]] as const) {
    if (v && (overwrite || !s[k])) {
      up.run(k, v);
      saved.push(k.replace('_data', ''));
    }
  }
  if (saved.length) audit(db, 'update', 'settings', null, { branding_from_workbook: saved });
  return saved;
}

export async function importBranding(db: DB, buf: Buffer | ArrayBuffer): Promise<{ saved: string[] }> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as ArrayBuffer);
  return { saved: saveBranding(db, brandingFromWorkbook(wb), true) };
}
