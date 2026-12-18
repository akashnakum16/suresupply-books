import { describe, it, expect, beforeEach } from 'vitest';
import type Anthropic from '@anthropic-ai/sdk';
import { openDb, type DB } from '../src/db/index.js';
import { buildApp } from '../src/app.js';
import { memoryKeyStore } from '../src/ai/keystore.js';
import type { ClaudeClient } from '../src/ai/claude.js';
import { hsnFromOwnItems, searchHsn, words } from '../src/engine/hsn.js';

let db: DB;
beforeEach(() => {
  db = openDb(':memory:');
});

describe('HSN finder', () => {
  it('reads words out of drawing-style names', () => {
    expect(words('drw_a_20l_acid_fil_tank_103_r01')).toEqual(['acid', 'fil', 'tank']);
  });

  it('finds codes by words and by code, with leading zeros kept', async () => {
    expect((await searchHsn(db, 'ball bearing', 5)).map((h) => h.code.slice(0, 4))).toContain('8482');
    expect((await searchHsn(db, 'gasket rubber', 3))[0].code.slice(0, 6)).toBe('401693');
    expect((await searchHsn(db, 'hdpe sheet', 3))[0].code.slice(0, 4)).toBe('3920');
    const byCode = await searchHsn(db, '0101', 3);
    expect(byCode[0].code).toMatch(/^0101\d{4}$/);
    expect((await searchHsn(db, '998898', 1))[0].kind).toBe('service');
  });

  it('puts codes used on similar items of the books first', async () => {
    db.prepare("INSERT INTO items(code,name,hsn) VALUES ('T1','HDPE acid tank 50 L','39251000'), ('T2','Acid dosing tank','39251000'), ('B1','Bracket','73269099')").run();
    expect(hsnFromOwnItems(db, 'drw_acid_tank_r02')).toEqual([{ hsn: '39251000', score: 4, items: [{ code: 'T1', name: 'HDPE acid tank 50 L' }, { code: 'T2', name: 'Acid dosing tank' }] }]);
    const r = await searchHsn(db, 'tank', 5);
    expect(r[0]).toMatchObject({ code: '39251000', used_by: [{ code: 'T1' }, { code: 'T2' }] });
  });

  it('Ask Claude: shows only codes that are in the official list', async () => {
    const sent: Anthropic.Beta.MessageCreateParamsNonStreaming[] = [];
    const client = (): ClaudeClient => ({
      beta: { messages: { async create(p) {
        sent.push(p);
        const answer = { suggestions: [{ code: '3925 10 00', why: 'Plastic tank over 300 L', gst_rate: 18 }, { code: '12345678', why: 'made up', gst_rate: null }], question: 'What is the tank made of?' };
        return { id: 'm', type: 'message', role: 'assistant', model: p.model, stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(answer), citations: null }], usage: { input_tokens: 1, output_tokens: 1 } } as unknown as Anthropic.Beta.BetaMessage;
      } } },
    });
    const app = await buildApp({ db, ai: { keys: memoryKeyStore('sk-ant-api03-test-key-000000000000000000000000-abcd'), client } });
    const res = await app.inject({ method: 'POST', url: '/api/ai/hsn', payload: { name: 'drw_a_20l_acid_fil_tank_103_r01' } });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.suggestions.map((s: { code: string }) => s.code)).toEqual(['39251000']);
    expect(body.question).toMatch(/made of/);
    expect(JSON.stringify(sent[0].messages)).toContain('drw_a_20l_acid_fil_tank_103_r01');
    const s = await app.inject({ method: 'GET', url: '/api/hsn/search?q=tank&name=acid%20tank' });
    expect(s.json().results.length).toBeGreaterThan(0);
  });
});
