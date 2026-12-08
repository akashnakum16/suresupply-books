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
  steps: TourStep[];
}

export const TOURS: Tour[] = [
  {
    id: 'welcome',
    title: 'Find your way around',
    steps: [
      { route: '/', title: 'Welcome to SureSupply Books', body: 'A one-minute tour of where things are. Use Next, or press Esc to stop at any time.' },
      { target: 'nav', title: 'Everything is in the left menu', body: 'One entry per area: Sales, Purchases, Goods in and out, Stock, Money, GST, Reports, Masters and Settings. Click an area to open it; its screens are listed under it.' },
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
    steps: [
      { route: '/docs/PURCHASE_BILL/new', target: 'doc-party', title: 'Pick the vendor', body: 'Type a name, code or GSTIN. Then enter the vendor’s own bill number and bill date.' },
      { target: 'doc-gst', title: 'GST, non-GST or reverse charge', body: 'GST bill for registered vendors, Non-GST for unregistered vendors or cash memos, Reverse charge when you pay the GST, Exempt for exempt goods.' },
      { target: 'doc-stock', title: 'Came in on a GRN?', body: 'Tick this if the goods were already received on a Material Inward (GRN), so stock is not added twice.' },
      { target: 'doc-lines', title: 'Items or expense heads', body: 'Pick a stock item, or leave the item empty and pick an expense ledger head for freight, testing, equipment and other things you do not sell.' },
      { target: 'doc-totals', title: 'Match the vendor’s total', body: 'Enter freight and the vendor’s round-off (max ±₹5) so your total equals the bill exactly.' },
      { target: 'doc-post', title: 'Post it', body: 'Ctrl+Enter posts the bill: what you owe the vendor, input tax credit and stock all update.' },
    ],
  },
];

export const tourById = (id: string) => TOURS.find((t) => t.id === id);
