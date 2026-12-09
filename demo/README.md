# Practice app (browser demo)

The real screens (`web/`) and books engine (`server/src`) running entirely in the browser, with made-up sample data, so the app can be tried without installing it. Published as a claude.ai artifact for Akash to test day-to-day flows.

- `npm ci`, then `npm run build:practice` builds it into `demo/dist` (index.html + assets).
- `shim/` swaps Node-only pieces for browser ones: better-sqlite3 → sql.js (pure JS build, no WebAssembly), Fastify → a small in-process router, `node:*` → stubs.
- `boot.ts` opens the database, seeds `seed.ts` on first run, answers the app's `/api/*` fetches in-process and keeps the book in IndexedDB.
- `panel.ts` adds the Practice mode button (reset, load a December statement) and shows prints and CSVs in an overlay, because the chat frame blocks new windows and downloads.

Not available in the practice app: PDF statements, PDF saving, backups, the v16 workbook import, phone access.
