// Usage: npx tsx scripts/import-v16.ts <workbook.xlsm> <books.db>
import { readFileSync } from 'node:fs';
import { openDb } from '../server/src/db/index.js';
import { importV16 } from '../server/src/importer/v16.js';

const [, , xlsm, dbFile] = process.argv;
const db = openDb(dbFile ?? ':memory:');
const t = Date.now();
const r = await importV16(db, readFileSync(xlsm));
console.log(JSON.stringify(r, null, 2));
console.error(`done in ${Date.now() - t} ms`);
