-- SureSupply Books schema v1
-- Money columns are INTEGER paise. Quantities are REAL (3 decimals used in UI).

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT
);

-- Chart of accounts. kind drives where a ledger lands in the statements.
--   asset | liability | equity | income | expense
-- l1/l2 mirror the Excel P&L Group (L1) and Cost Head (L2); name is the L3 ledger head.
CREATE TABLE IF NOT EXISTS accounts (
  id          INTEGER PRIMARY KEY,
  code        TEXT UNIQUE,
  name        TEXT NOT NULL UNIQUE,
  kind        TEXT NOT NULL CHECK (kind IN ('asset','liability','equity','income','expense')),
  l1          TEXT,              -- e.g. Direct Costs, Admin & General, Current Assets
  l2          TEXT,              -- e.g. Job-work / Sub-contract
  nature      TEXT,              -- Fixed | Variable | Capital
  in_pnl      INTEGER NOT NULL DEFAULT 1,
  default_gst REAL,
  default_itc INTEGER NOT NULL DEFAULT 0,
  system_tag  TEXT UNIQUE,       -- fixed accounts the engine posts to (DEBTORS, OUTPUT_CGST ...)
  notes       TEXT,
  active      INTEGER NOT NULL DEFAULT 1
);

-- One table for customers and vendors; a firm can be both.
CREATE TABLE IF NOT EXISTS parties (
  id             INTEGER PRIMARY KEY,
  code           TEXT NOT NULL UNIQUE,     -- 3-digit code as in Excel (018)
  name           TEXT NOT NULL,
  is_customer    INTEGER NOT NULL DEFAULT 0,
  is_vendor      INTEGER NOT NULL DEFAULT 0,
  gstin          TEXT,
  pan            TEXT,
  state          TEXT,
  state_code     TEXT,
  address        TEXT,
  ship_to        TEXT,
  contact_person TEXT,
  mobile         TEXT,
  email          TEXT,
  payment_terms  TEXT,
  opening_balance INTEGER NOT NULL DEFAULT 0, -- paise, +ve = they owe us
  notes          TEXT,
  active         INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS items (
  id            INTEGER PRIMARY KEY,
  code          TEXT NOT NULL UNIQUE,
  name          TEXT NOT NULL,
  category      TEXT,
  hsn           TEXT,
  uom           TEXT NOT NULL DEFAULT 'Nos',
  gst_rate      REAL NOT NULL DEFAULT 18,   -- percent
  -- stock = goods we buy/make and sell (inventory); service = sold or bought service;
  -- non_stock = everyday purchases we keep but don't sell (printer, QC tools, consumables): never in stock or COGS.
  type          TEXT NOT NULL DEFAULT 'stock' CHECK (type IN ('stock','service','non_stock')),
  reorder_level REAL NOT NULL DEFAULT 0,
  purchase_account_id INTEGER REFERENCES accounts(id),
  sales_account_id    INTEGER REFERENCES accounts(id),
  notes         TEXT,
  active        INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS locations (
  id   INTEGER PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'own' CHECK (kind IN ('own','at_vendor','at_customer'))
);

CREATE TABLE IF NOT EXISTS number_series (
  doc_type TEXT PRIMARY KEY,
  prefix   TEXT NOT NULL,
  pattern  TEXT NOT NULL,     -- tokens: {P} prefix {DD}{MM}{YY}{YYYY} {FY} {PARTY} {SEQ:n}
  next_seq INTEGER NOT NULL DEFAULT 1,
  per_party INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS party_seq (
  doc_type TEXT NOT NULL,
  party_id INTEGER NOT NULL,
  next_seq INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (doc_type, party_id)
);

-- Every business document: quotation, PO, GRN, bill, invoice, challan, notes, adjustments.
CREATE TABLE IF NOT EXISTS documents (
  id            INTEGER PRIMARY KEY,
  doc_type      TEXT NOT NULL,
  doc_no        TEXT NOT NULL,
  doc_date      TEXT NOT NULL,              -- YYYY-MM-DD
  party_id      INTEGER REFERENCES parties(id),
  status        TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','posted','cancelled')),
  party_ref     TEXT,                       -- vendor bill no, customer PO no, challan no
  party_ref_date TEXT,
  against_id    INTEGER REFERENCES documents(id), -- source doc (PO for GRN, SO for challan ...)
  place_of_supply TEXT,                     -- state code
  is_interstate INTEGER NOT NULL DEFAULT 0,
  gst_mode      TEXT NOT NULL DEFAULT 'gst' CHECK (gst_mode IN ('gst','non_gst','rcm','export','exempt')),
  itc_eligible  INTEGER NOT NULL DEFAULT 1,
  reason        TEXT,                       -- DN/CN reason, movement type, adjustment reason
  return_expected INTEGER NOT NULL DEFAULT 0,
  affects_stock INTEGER,                    -- NULL = default for the doc type
  return_due    TEXT,
  ship_to       TEXT,
  terms         TEXT,
  validity      TEXT,
  transporter   TEXT,
  vehicle_no    TEXT,
  lr_no         TEXT,
  eway_no       TEXT,
  freight       INTEGER NOT NULL DEFAULT 0,
  round_off     INTEGER NOT NULL DEFAULT 0,
  taxable       INTEGER NOT NULL DEFAULT 0,
  cgst          INTEGER NOT NULL DEFAULT 0,
  sgst          INTEGER NOT NULL DEFAULT 0,
  igst          INTEGER NOT NULL DEFAULT 0,
  total         INTEGER NOT NULL DEFAULT 0,
  notes         TEXT,
  attachment    TEXT,                       -- path to scanned bill / PO file
  extra         TEXT,                       -- JSON for rarely used fields
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at    TEXT NOT NULL DEFAULT (datetime('now')),
  posted_at     TEXT,
  UNIQUE (doc_type, doc_no)
);
CREATE INDEX IF NOT EXISTS ix_documents_type_date ON documents(doc_type, doc_date);
CREATE INDEX IF NOT EXISTS ix_documents_party ON documents(party_id);
CREATE INDEX IF NOT EXISTS ix_documents_against ON documents(against_id);

CREATE TABLE IF NOT EXISTS document_lines (
  id          INTEGER PRIMARY KEY,
  document_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  line_no     INTEGER NOT NULL,
  item_id     INTEGER REFERENCES items(id),
  account_id  INTEGER REFERENCES accounts(id),  -- for non-item lines (expense bills)
  description TEXT,
  hsn         TEXT,
  uom         TEXT,
  qty         REAL NOT NULL DEFAULT 0,
  rate        REAL NOT NULL DEFAULT 0,          -- paise per unit (fractional allowed)
  discount_pct REAL NOT NULL DEFAULT 0,
  taxable     INTEGER NOT NULL DEFAULT 0,
  gst_rate    REAL NOT NULL DEFAULT 0,
  cgst        INTEGER NOT NULL DEFAULT 0,
  sgst        INTEGER NOT NULL DEFAULT 0,
  igst        INTEGER NOT NULL DEFAULT 0,
  total       INTEGER NOT NULL DEFAULT 0,
  lot_no      TEXT,
  direction   INTEGER NOT NULL DEFAULT 0,       -- stock adjustment: +1 in, -1 out
  skip_stock  INTEGER NOT NULL DEFAULT 0,       -- 1 = goods already moved by a GRN / challan
  against_line_id INTEGER REFERENCES document_lines(id)
);
CREATE INDEX IF NOT EXISTS ix_lines_doc ON document_lines(document_id);
CREATE INDEX IF NOT EXISTS ix_lines_item ON document_lines(item_id);
CREATE INDEX IF NOT EXISTS ix_lines_against ON document_lines(against_line_id);

-- General ledger. One row per debit or credit. debit/credit are paise.
CREATE TABLE IF NOT EXISTS gl_entries (
  id          INTEGER PRIMARY KEY,
  document_id INTEGER REFERENCES documents(id),
  entry_date  TEXT NOT NULL,
  account_id  INTEGER NOT NULL REFERENCES accounts(id),
  party_id    INTEGER REFERENCES parties(id),
  debit       INTEGER NOT NULL DEFAULT 0,
  credit      INTEGER NOT NULL DEFAULT 0,
  narration   TEXT,
  is_reversal INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS ix_gl_account_date ON gl_entries(account_id, entry_date);
CREATE INDEX IF NOT EXISTS ix_gl_party ON gl_entries(party_id);
CREATE INDEX IF NOT EXISTS ix_gl_doc ON gl_entries(document_id);

-- Stock ledger. qty is signed (+in / -out). value is paise at movement cost.
CREATE TABLE IF NOT EXISTS stock_entries (
  id          INTEGER PRIMARY KEY,
  document_id INTEGER REFERENCES documents(id),
  line_id     INTEGER REFERENCES document_lines(id),
  entry_date  TEXT NOT NULL,
  item_id     INTEGER NOT NULL REFERENCES items(id),
  location_id INTEGER NOT NULL REFERENCES locations(id),
  lot_no      TEXT,
  qty         REAL NOT NULL,
  rate        REAL NOT NULL DEFAULT 0,
  party_id    INTEGER REFERENCES parties(id),
  is_reversal INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS ix_stock_item_date ON stock_entries(item_id, entry_date);
CREATE INDEX IF NOT EXISTS ix_stock_lot ON stock_entries(lot_no);
CREATE INDEX IF NOT EXISTS ix_stock_doc ON stock_entries(document_id);

CREATE TABLE IF NOT EXISTS audit_log (
  id        INTEGER PRIMARY KEY,
  at        TEXT NOT NULL DEFAULT (datetime('now')),
  action    TEXT NOT NULL,
  entity    TEXT NOT NULL,
  entity_id INTEGER,
  detail    TEXT
);
