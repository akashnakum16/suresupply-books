import { describe, it, expect } from 'vitest';
import ExcelJS from 'exceljs';
import { openDb, migrate, getSettings } from '../src/db/index.js';
import { brandingFromWorkbook, saveBranding } from '../src/importer/branding.js';

/** Just enough of a PNG for the size reader: signature + IHDR with width and height. */
const png = (w: number, h: number) => {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'ascii');
  b.writeUInt32BE(w, 16);
  b.writeUInt32BE(h, 20);
  return b;
};

describe('logo, stamp and signature from the v16 workbook', () => {
  const wb = new ExcelJS.Workbook();
  const sig = png(350, 100);
  const stamp = png(120, 118);
  const logo = png(268, 36);
  for (const buffer of [sig, stamp, logo]) wb.addImage({ buffer: buffer as unknown as ExcelJS.Buffer, extension: 'png' });

  it('tells them apart by shape', () => {
    const b = brandingFromWorkbook(wb);
    expect(b.stamp).toBe(`data:image/png;base64,${stamp.toString('base64')}`);
    expect(b.logo).toBe(`data:image/png;base64,${logo.toString('base64')}`);
    expect(b.signature).toBe(`data:image/png;base64,${sig.toString('base64')}`);
  });

  it('keeps images already set unless asked to replace them', () => {
    const db = openDb(':memory:');
    migrate(db);
    db.prepare("INSERT INTO settings(key,value) VALUES ('logo_data','data:image/png;base64,MINE') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run();
    expect(saveBranding(db, brandingFromWorkbook(wb), false)).toEqual(['stamp', 'signature']);
    expect(getSettings(db).logo_data).toBe('data:image/png;base64,MINE');
    expect(saveBranding(db, brandingFromWorkbook(wb), true)).toEqual(['logo', 'stamp', 'signature']);
    expect(getSettings(db).logo_data).toContain(logo.toString('base64'));
  });
});
