/**
 * Guided tours. Each step points at an element marked with data-tour="…".
 * A step with `route` navigates there first. A missing target shows the step centred.
 */
export interface TourStep {
  target?: string;
  title: string;
  body: string;
  route?: string;
}

export interface Tour {
  id: string;
  title: string;
  /** One line for the Tours page. */
  summary: string;
  /** Group on the Tours page. */
  group: 'Getting started' | 'Selling' | 'Buying' | 'Goods and stock' | 'Money' | 'Setup';
  /** The screen this tour explains; the top bar offers it there. */
  page: string;
  steps: TourStep[];
}

export const TOURS: Tour[] = [
  {
    id: 'welcome',
    title: 'Find your way around',
    summary: 'The menu, the Home tiles, search, + New, checks and help.',
    group: 'Getting started',
    page: '/',
    steps: [
      { route: '/', title: 'Welcome to SureSupply Books', body: 'A one-minute tour of where things are. Use Next, or press Esc to stop at any time.' },
      { target: 'nav', title: 'Everything is in the left menu', body: 'One entry per area: Sales, Purchases, Goods in and out, Stock, Money, GST, Reports, Masters and Settings. Click an area to open it; its screens are listed under it.' },
      { target: 'tiles', title: 'Or start from a tile', body: 'The Home page has a tile for every area. Click a tile to open it, or use its buttons to jump straight to a screen or start a new invoice, bill, challan or receipt.' },
      { target: 'search', title: 'Find anything', body: 'Type a document number, party, item or reference and press Enter. Shortcut: Ctrl+K.' },
      { target: 'new', title: 'Start any document', body: 'Quotations, invoices, POs, GRNs, bills, challans and adjustments, plus Import from Excel. Shortcut: Alt+N.' },
      { target: 'checks', title: 'Are the books clean?', body: 'Red means something must be fixed before you issue documents or file GST. Amber means something to review. Click it for details.' },
      { target: 'kpis', title: 'Your numbers at a glance', body: 'Sales, purchases, receivables, payables, stock value and GST for this month and this year.' },
      { target: 'help', title: 'Help is always here', body: 'The ? button (or F1) shows how-to steps for the screen you are on, and the full manual.' },
    ],
  },
  {
    id: 'invoice',
    title: 'Make a tax invoice',
    summary: 'Customer, GST type, items, totals and posting.',
    group: 'Selling',
    page: '/docs/SALES_INVOICE/new',
    steps: [
      { route: '/docs/SALES_INVOICE/new', target: 'doc-party', title: 'Pick the customer', body: 'Type a name, code or GSTIN. Place of supply fills in, and decides CGST + SGST or IGST.' },
      { target: 'doc-gst', title: 'GST type', body: 'Shows whether this is an intra-state (CGST + SGST) or inter-state (IGST) sale. Change it only for exports or exempt supplies.' },
      { target: 'doc-lines', title: 'Add the items', body: 'Search each item by code or name, then enter quantity and rate. HSN, unit and GST % come from the item. Press Add line for more.' },
      { target: 'doc-stock', title: 'Already sent on a challan?', body: 'Tick this if the goods left on a delivery challan, so stock is not reduced twice. Better still: open the challan and use Create next document.' },
      { target: 'doc-totals', title: 'Totals update as you type', body: 'Freight is taxed at the main line’s GST rate. The total is rounded to the rupee if your settings say so.' },
      { target: 'doc-post', title: 'Save & post', body: 'Ctrl+Enter posts the invoice to your accounts and stock. Ctrl+S saves a draft instead. After posting, Print / PDF appears.' },
    ],
  },
  {
    id: 'bill',
    title: 'Record a purchase bill',
    summary: 'GST, non-GST and reverse-charge bills, matched to the vendor’s total.',
    group: 'Buying',
    page: '/docs/PURCHASE_BILL/new',
    steps: [
      { route: '/docs/PURCHASE_BILL/new', target: 'doc-party', title: 'Pick the vendor', body: 'Type a name, code or GSTIN. Then enter the vendor’s own bill number and bill date.' },
      { target: 'doc-gst', title: 'GST, non-GST or reverse charge', body: 'GST bill for registered vendors, Non-GST for unregistered vendors or cash memos, Reverse charge when you pay the GST, Exempt for exempt goods.' },
      { target: 'doc-stock', title: 'Came in on a GRN?', body: 'Tick this if the goods were already received on a Material Inward (GRN), so stock is not added twice.' },
      { target: 'doc-lines', title: 'Items or expense heads', body: 'Pick a stock item, or leave the item empty and pick an expense ledger head for freight, testing, equipment and other things you do not sell.' },
      { target: 'doc-totals', title: 'Match the vendor’s total', body: 'Enter freight and the vendor’s round-off (max ±₹5) so your total equals the bill exactly.' },
      { target: 'doc-post', title: 'Post it', body: 'Ctrl+Enter posts the bill: what you owe the vendor, input tax credit and stock all update.' },
    ],
  },
{
    id: 'challan',
    title: 'Send samples or goods on approval',
    summary: 'An outward challan for samples, approval or local use, without an invoice.',
    group: 'Goods and stock',
    page: '/docs/OUTWARD_CHALLAN/new',
    steps: [
      { route: '/docs/OUTWARD_CHALLAN/new', target: 'doc-party', title: 'Who is it going to?', body: 'Pick the customer or vendor, and the purpose: on approval, returnable sample, free sample or local use. The purpose decides whether the goods are expected back.' },
      { target: 'doc-lines', title: 'What is going out', body: 'Add the items and quantities. Stock leaves your godown when the challan is posted.' },
      { target: 'doc-post', title: 'Post and print', body: 'Post the challan, then Print / PDF. Returnable goods show on Pending Returnables until they come back.' },
      { route: '/returnables', target: 'returnables-stats', title: 'Track what is out', body: 'Pending Returnables lists every returnable challan, with overdue ones in red.' },
      { target: 'returnables-actions', title: 'When it comes back, or is approved', body: 'Use Receive back on a challan when goods return. If the customer keeps them, open the challan and use Create next document to make the invoice.' },
    ],
  },
  {
    id: 'receipt',
    title: 'Record money received',
    summary: 'A receipt against a customer’s invoices, by bank or cash.',
    group: 'Money',
    page: '/docs/RECEIPT/new',
    steps: [
      { route: '/docs/RECEIPT/new', title: 'Receipts', body: 'Use a receipt whenever a customer pays you. Payments to vendors work the same way from Money › Payments.' },
      { title: 'Customer, amount and account', body: 'Pick the customer, enter the amount and choose the bank or cash account it came into, with the UTR or cheque number as reference.' },
      { title: 'Settle the invoices', body: 'The open invoices are listed. Tick the ones this money pays, or let the app settle the oldest first. What is left stays as an advance.' },
      { title: 'Post it', body: 'Ctrl+Enter posts the receipt. The customer’s balance and your bank book update at once. Usually it is quicker to post receipts from the bank statement: see the Banking tour.' },
    ],
  },
  {
    id: 'bank',
    title: 'Import and match the bank statement',
    summary: 'Bring in the Kotak statement, post each line and reconcile.',
    group: 'Money',
    page: '/banking',
    steps: [
      { route: '/banking', target: 'bank-accounts', title: 'Your bank and cash accounts', body: 'Each card shows the balance in your books and the last statement imported. Click a bank to work on it.' },
      { target: 'bank-tabs', title: 'Work through the tabs', body: 'To do lists statement lines not yet in the books. Import statement brings in a new one. Rules teach the app recurring lines. Reconciliation gives the BRS.' },
      { title: 'One click per line', body: 'On To do, each line suggests a party or ledger. Post makes the receipt, payment or expense; the link button joins it to an entry you already made. Sure matches can all be posted at once.' },
    ],
  },
  {
    id: 'returnables',
    title: 'Goods at vendors and on approval',
    summary: 'See what is out on returnable challans and bring it back.',
    group: 'Goods and stock',
    page: '/returnables',
    steps: [
      { route: '/returnables', target: 'returnables-stats', title: 'What is out', body: 'Open challans, overdue ones and those due soon, at a glance.' },
      { target: 'returnables-actions', title: 'Send more out', body: 'Make a returnable challan for job-work or repair, or a delivery challan for a customer.' },
      { target: 'returnables-board', title: 'Bring it back', body: 'Each open challan is listed with what is still out. Receive back makes the Material Back entry for you.' },
    ],
  },
  {
    id: 'reports',
    title: 'Read your reports',
    summary: 'Pick a period, then P&L, balance sheet, ledgers and ageing.',
    group: 'Money',
    page: '/reports',
    steps: [
      { route: '/reports', target: 'report-dates', title: 'Pick the period', body: 'From and to dates apply to every report. The start defaults to your financial year.' },
      { target: 'report-tabs', title: 'Choose a report', body: 'Profit and loss, balance sheet, cash flow, receivable and payable ageing, trial balance, party balances and party ledgers.' },
    ],
  },
  {
    id: 'logo',
    title: 'Put your logo on invoices',
    summary: 'Logo, stamp and signature on every printed document.',
    group: 'Setup',
    page: '/settings',
    steps: [
      { route: '/settings', target: 'branding', title: 'Branding on printed documents', body: 'The logo prints at the top of every invoice, challan, PO and note. The stamp and signature print on posted documents.' },
      { target: 'branding-excel', title: 'Take them from Excel', body: 'Click Take from my Excel workbook and pick your v16 file. The logo, stamp and signature from your Excel invoice are saved at once.' },
      { target: 'branding', title: 'Or upload your own', body: 'Use Upload (or Replace) under each box for a PNG or JPG. Then click Save settings at the top, open any invoice and click Print / PDF to check.' },
    ],
  },
];

export const tourById = (id: string) => TOURS.find((t) => t.id === id);

/** The tour for the screen at `path`, if there is one. */
export const tourForPage = (path: string) => TOURS.find((t) => t.page === path);
