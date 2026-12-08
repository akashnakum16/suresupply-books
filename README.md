# SureSupply Books

A local GST accounting and inventory app for SureSupply. It replaces the Excel workbook (v16) and runs fully offline on one Windows PC. Your data stays in a single SQLite file on that PC.

## What phase 1 covers

- **Masters:** customers and vendors (GSTIN checked, state and PAN filled in from it), items and services (HSN/SAC, GST rate, unit), chart of accounts.
- **Sales:** quotation, proforma invoice, customer PO, delivery challan, tax invoice, credit note, customer return.
- **Purchases:** purchase order, material inward (GRN), purchase bill (GST, non-GST, RCM, non-ITC), vendor debit note.
- **Stock:** returnable material out and back in from vendors, stock adjustments, live stock with weighted average cost, lots, a ledger per item, challans not yet invoiced, inward not yet billed, open orders.
- **Every document** goes from draft to posted (writing double-entry accounting and stock entries), and can be cancelled (with reversing entries) or amended (back to draft, with an audit trail). "Create next document" converts a quotation into a PI or order, an order into a challan or invoice, a PO into a GRN, and a GRN into a bill. Pending quantities carry forward.
- **Printing:** A4 or letterhead layouts with an HSN tax summary, amount in words and bank details. In the desktop app, "Save PDF to archive" files each PDF as `Archive root\Party\YYYY\MM-Month\Document type\DocNo.pdf`, the same as the Excel macros.
- **Reports:** dashboard, P&L, trial balance, party balances, party ledger, data checks.
- **Guard rails:** books lock date, no negative stock (on the posting date or any later date), a duplicate vendor bill number is refused, and sales totals round to the rupee.
- **Importer:** loads your v16 workbook (masters, documents, settings) and prints a tie-out against Excel's own totals.

Banking (statement import, receipts and payments, reconciliation), expenses and GST return reports come in phase 2. Until then, receivables and payables show billed amounts only.

## Install (Windows)

1. Open the repository on GitHub and go to **Actions → Windows installer**. Open the latest successful run and download **SureSupply-Books-Setup**.
2. Unzip it and run `SureSupply Books Setup x.y.z.exe`. The installer is not code-signed, so Windows SmartScreen may warn you. Click **More info → Run anyway**.
3. Start **SureSupply Books** from the desktop shortcut.

The data lives in `Documents\SureSupplyBooks\books.db`. Settings → **Your data and backups** shows the folder, the backups, and the database health.

- **Backups** go to `Documents\SureSupplyBooks\backups\`: one when the app first opens each day, one every time it closes, and safety copies before every restore and Excel import. Daily and closing copies are kept for 30 days. **Back up now** makes a manual copy.
- **Extra copy:** set a second folder (the Z:\ share, a USB drive, or a Google Drive / OneDrive folder) and every backup is copied there too.
- **Restore:** pick a backup in Settings (or any `.db` backup file). The app keeps a safety copy of the current books, restarts, and swaps the file in.
- **Closing:** if a form has unsaved changes the app asks first. Closing then shows "Saving and backing up…", takes the closing backup and closes the database cleanly.
- **Unsaved forms** are kept as a recovery copy while you type. After a crash or an accidental close, opening that form again offers "Restore them".
- **Updates:** a new installer always installs over the old one; never uninstall first (uninstalling doesn't delete your data either, it lives in Documents). The installed app checks for updates on start and every 6 hours, downloads in the background, and shows "Version X is ready: Restart and update". It backs up first, installs silently, and reopens. Settings → Your data and backups has "Check for updates". Releases are published by pushing a `v*` tag (see `.github/workflows/windows-installer.yml`) to the `akashnakum16/suresupply-books-releases` repo, which needs the `RELEASES_TOKEN` secret.
- **Errors** are written to `Documents\SureSupplyBooks\logs\` (30 days kept). Only one copy of the app runs at a time, and it reopens at its last size and position.

## First run: import from Excel

1. Open **Import from Excel** in the sidebar and choose `SureSupply_Accounting_System_v16.xlsm`.
2. Click Import. Documents are imported and posted in date order.
3. Read the tie-out report. Sales, purchase and stock totals should match Excel. Any lines listed under "Issues" are data problems found in the workbook (for example a duplicate party code, or a vendor that carries your own GSTIN). Fix them in the app.
4. Check **Settings** (company details, bank, numbering, books lock date, archive root folder).

Run the importer once, into an empty database. To start again, close the app, delete `books.db`, and import again.

## Developing

You need Node 22.

```bash
npm install
npm run dev:server      # API on http://127.0.0.1:4180 (data in ~/SureSupplyBooks)
npm run dev:web         # UI on http://localhost:5173, proxies /api
npm test                # engine and API tests
npm run typecheck
npm run build           # server/dist and web/dist
npm start               # serves the built app on http://127.0.0.1:4180
```

To test the importer against your workbook, run `V16_XLSM=/path/to/workbook.xlsm npm test`. Set `BOOKS_DATA_DIR` to keep test data away from your real books.

`npm run dist:win` builds the installer on Windows. better-sqlite3 is a native module and can't be cross-compiled from Linux or macOS, which is why the installer is built by the GitHub Actions workflow on a Windows runner.

## Layout

```
electron/        desktop shell (starts the server, opens the window, saves PDFs)
server/src/
  db/            schema.sql, migrations, seed accounts and settings
  engine/        documents (post, cancel, amend, convert), tax, numbering, stock, reports
  importer/      Excel v16 importer
  print/         HTML print templates
  app.ts         Fastify REST API
web/src/         React UI (pages, components)
```

Money is stored as integer paise. Never commit a workbook or a `.db` file: they hold customer data, and `.gitignore` excludes them.
