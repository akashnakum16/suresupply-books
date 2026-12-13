import { describe, it, expect } from 'vitest';
import { openDb } from '../src/db/index.js';
import { buildApp } from '../src/app.js';

describe('bill copies on documents', () => {
  it('attaches, lists, opens and removes a scanned bill; removed with the document', async () => {
    const db = openDb(':memory:');
    const doc = Number(db.prepare("INSERT INTO documents(doc_type,doc_no,doc_date) VALUES ('EXPENSE','EV/1','2026-12-01')").run().lastInsertRowid);
    const app = await buildApp({ db });
    const pdf = Buffer.from('%PDF-1.4 test bill');
    const body = Buffer.concat([
      Buffer.from('--x\r\nContent-Disposition: form-data; name="file"; filename="bill 88.pdf"\r\nContent-Type: application/pdf\r\n\r\n'),
      pdf,
      Buffer.from('\r\n--x--\r\n'),
    ]);
    const up = await app.inject({ method: 'POST', url: `/api/documents/${doc}/files`, payload: body, headers: { 'content-type': 'multipart/form-data; boundary=x' } });
    expect(up.statusCode).toBe(200);
    const list = JSON.parse((await app.inject({ method: 'GET', url: `/api/documents/${doc}/files` })).body);
    expect(list).toMatchObject([{ name: 'bill 88.pdf', mime: 'application/pdf', size: pdf.length }]);
    const get = await app.inject({ method: 'GET', url: `/api/attachments/${list[0].id}` });
    expect(get.headers['content-type']).toBe('application/pdf');
    expect(get.rawPayload.equals(pdf)).toBe(true);
    await app.inject({ method: 'DELETE', url: `/api/attachments/${list[0].id}` });
    expect(JSON.parse((await app.inject({ method: 'GET', url: `/api/documents/${doc}/files` })).body)).toEqual([]);
    expect((await app.inject({ method: 'POST', url: '/api/documents/999/files', payload: body, headers: { 'content-type': 'multipart/form-data; boundary=x' } })).statusCode).toBe(400);
  });
});
