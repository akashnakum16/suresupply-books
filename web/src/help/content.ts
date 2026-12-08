/**
 * The in-app manual. One article per task, written for the person doing the books.
 *
 * Adding a feature? Add or update its article here, list the screen's route in `routes`
 * so the "?" button finds it, and (optionally) add a guided tour in tours.ts.
 *
 * Text supports **bold** and links written as [label](/route) to screens in the app,
 * or [label](help:article-id) to other articles.
 */

import { COSTING_ARTICLES } from './costing';

export type Block =
  | { p: string }
  | { h: string }
  | { steps: string[] }
  | { list: string[] }
  | { tip: string }
  | { warn: string };

export interface Article {
  id: string;
  title: string;
  category: Category;
  summary: string;
  /** Route prefixes this article belongs to, for the "?" help on each screen. */
  routes?: string[];
  /** Guided tour that shows this task on screen. */
  tour?: string;
  body: Block[];
}

export const CATEGORIES = [
  'Getting started',
  'Masters',
  'Sales',
  'Purchases',
  'Goods and stock',
  'Money and banking',
  'Everyday work',
  'Reports and printing',
  'Costing and profit',
  'Coming soon',
] as const;
export type Category = (typeof CATEGORIES)[number];

export const ARTICLES: Article[] = [
  // ───────────── Getting started ─────────────
  {
    id: 'welcome',
    title: 'Find your way around',
    category: 'Getting started',
    summary: 'The menu, search, the New button, checks and where help lives.',
    routes: ['/'],
    tour: 'welcome',
    body: [
      { p: 'SureSupply Books keeps your sales, purchases and stock in one place. Everything you enter is a **document** (quotation, invoice, GRN, bill and so on), and posting a document updates your accounts and stock automatically.' },
      { h: 'The screen' },
      { list: [
        '**Left menu:** one entry per area (Sales, Purchases, Goods in and out, Stock, Money, GST, Reports, Masters, Settings). Click an area to open it; its screens are listed under it.',
        '**Search (Ctrl+K):** type a document number, party, item or reference and press Enter.',
        '**+ New (Alt+N):** start any document from one menu.',
        '**Checks button:** red means something must be fixed, amber means something to review, green means the books are clean.',
        '**Home tiles:** the Home page has a tile for every area, with buttons for its main screens and for the most common new document.',
        '**Tour button:** on screens that have a guided tour, the Tour button at the top right walks you through it.',
        '**? button (F1):** help for the screen you are on.',
      ] },
      { tip: 'Press **Ctrl+/** at any time to see every keyboard shortcut.' },
    ],
  },
  {
    id: 'tours',
    title: 'Guided tours',
    category: 'Getting started',
    summary: 'Short walkthroughs on the real screens, for anyone using the app.',
    routes: ['/tours'],
    body: [
      { p: 'Every tour is built into the app. Nothing needs to be installed or switched on, and a tour never saves anything.' },
      { steps: [
        'Open **Settings › Guided Tours** (or Help & Tutorials › See all tours).',
        'Click a tour. It opens the screen it explains and points at each part in turn.',
        'Use **Next** and **Back**, or press **Esc** to stop at any time.',
      ] },
      { tip: 'On a screen that has a tour (Home, new invoice, new bill, new challan, new receipt, Banking, Pending Returnables, Reports, Settings), the **Tour** button at the top right starts it directly. Finished tours are ticked on the Tours page.' },
    ],
  },
  {
    id: 'logo-on-prints',
    title: 'Logo, stamp and signature on printed documents',
    category: 'Reports and printing',
    summary: 'Put your company logo on every invoice, challan, PO and note.',
    routes: ['/settings'],
    tour: 'logo',
    body: [
      { p: 'Printed documents show the logo, stamp and signature saved in **Settings › Branding on printed documents**. If those boxes are empty, nothing prints there.' },
      { steps: [
        'Open **Settings** and scroll to **Branding on printed documents**.',
        'Click **Take from my Excel workbook** and pick your v16 file. The logo, stamp and signature from your Excel invoice are saved at once.',
        'Or click **Upload** (or **Replace**) under a box to upload your own PNG or JPG, then click **Save settings** at the top.',
        'Open any invoice and click **Print / PDF** to check.',
      ] },
      { tip: 'Importing the v16 workbook now brings these pictures in automatically, unless you have already set your own.' },
    ],
  },
  {
    id: 'purchase-registers',
    title: 'Purchase registers: stock, non-stock and fixed assets',
    category: 'Purchases',
    summary: 'See goods you sell apart from everyday purchases and equipment.',
    routes: ['/registers'],
    body: [
      { p: 'Purchases › **Purchase Registers** has three tabs. Only stock purchases change stock and cost of goods sold.' },
      { list: [
        '**Stock purchases:** bill lines for items you sell.',
        '**Non-stock purchases & expenses:** printer, QC tools, consumables, repairs and other everyday buys, with the ledger head each went to.',
        '**Fixed asset register:** equipment booked to Fixed Assets, for every date.',
      ] },
      { steps: [
        'Pick the period with the from and to dates at the top (the fixed asset register ignores them).',
        'Click a tab to switch register. Totals for taxable value, GST and total are at the bottom.',
      ] },
      { tip: 'An item set as **non-stock** in Items & Services always lands in the non-stock register, so it never mixes with saleable stock.' },
    ],
  },
  {
    id: 'import-excel',
    title: 'Bring in your Excel data (v16)',
    category: 'Getting started',
    summary: 'Load your whole SureSupply v16 workbook in one go instead of typing it.',
    routes: ['/import'],
    body: [
      { p: 'You do not need to type your old data. The importer reads **SureSupply_Accounting_System_v16.xlsm** and loads customers, vendors, items, chart of accounts, settings and every document with its lines.' },
      { steps: [
        'Open [Import from Excel](/import) (in the + New menu, or under Books in the left menu).',
        'Choose your v16 workbook file.',
        'Click **Import**. Documents are imported and posted in date order. It takes about a minute.',
        'Read the **tie-out report**. Sales, purchase and stock totals should match Excel.',
        'Fix anything listed under **Issues**, for example a duplicate party code or a vendor carrying your own GSTIN. Open the party or document and correct it.',
        'Check [Settings](/settings): company details, bank, numbering and the books lock date.',
      ] },
      { warn: 'Run the importer once, into empty books. To start again, close the app, delete **books.db** from Documents\\SureSupplyBooks, and import again.' },
      { tip: 'Bank statement lines, receipts, vendor payments, expenses and capital come in too. Each bank line becomes a voucher linked to the statement.' },
    ],
  },
  {
    id: 'company-settings',
    title: 'Set up your company',
    category: 'Getting started',
    summary: 'Company details, bank, numbering, print mode, archive folder and books lock.',
    routes: ['/settings'],
    body: [
      { p: 'Settings decide what prints on every document and how numbers are given.' },
      { steps: [
        'Open [Settings](/settings).',
        'Fill company name, address, GSTIN and state. The state decides CGST and SGST or IGST on every document.',
        'Add bank details. They print on invoices.',
        'Check the number series for each document type.',
        'Choose **A4** or **On Letterhead** print mode.',
        'Set the **archive root folder** (your Z:\\ path). PDFs are saved there as Party\\Year\\Month\\Document type.',
        'Click **Save settings**.',
      ] },
      { tip: 'After you file GST for a month, set **Books locked up to** to the last day of that month. Nothing dated on or before it can be changed.' },
    ],
  },
  {
    id: 'backup',
    title: 'Backups and where your data lives',
    category: 'Getting started',
    summary: 'Your data is one file on this PC, copied every day.',
    body: [
      { p: 'All your data lives in **Documents\\SureSupplyBooks\\books.db** on this PC. The app works without internet.' },
      { list: [
        'A copy is saved to **Documents\\SureSupplyBooks\\backups** once a day. The newest 30 are kept.',
        'For an extra copy, copy **books.db** to your shared drive or a pen drive while the app is closed.',
        'To restore, close the app, replace books.db with a backup copy, and open the app again.',
      ] },
    ],
  },
  {
    id: 'phone-access',
    title: 'Open the books on your phone',
    category: 'Getting started',
    summary: 'View (or edit) the books from a phone on the same Wi-Fi, protected by a PIN.',
    routes: ['/settings'],
    body: [
      { steps: [
        'In [Settings](/settings), find the **Phone access** card. Set a PIN of 4 to 12 digits.',
        'Tick **Turn on phone access**, then close and reopen the app.',
        'Windows asks once whether to allow the app on the network. Tick **Private networks**.',
        'On a phone on the same Wi-Fi, scan the QR code or type the address shown, then enter the PIN.',
      ] },
      { list: [
        'Phones can only view, unless you tick **Allow changes from phones**.',
        'Changing the PIN signs out every phone.',
        'Five wrong PINs lock that phone out for 5 minutes.',
      ] },
      { warn: 'Only turn this on at the office or home Wi-Fi, never on public Wi-Fi.' },
    ],
  },
  {
    id: 'windows-warning',
    title: 'Why Windows says the installer is not safe',
    category: 'Getting started',
    summary: 'The SmartScreen warning, and how to install anyway.',
    body: [
      { p: 'Windows SmartScreen warns about any installer that is not **code-signed**. Signing needs a paid certificate from a certificate authority; the app is safe, it simply has no signature yet.' },
      { steps: [
        'When Windows shows **Windows protected your PC**, click **More info**.',
        'Click **Run anyway**.',
        'Finish the installer. The warning appears only for new versions.',
      ] },
      { tip: 'Only run installers you downloaded from your own GitHub repository (Actions, Windows installer).' },
    ],
  },
  {
    id: 'shortcuts',
    title: 'Keyboard shortcuts',
    category: 'Getting started',
    summary: 'Work without the mouse.',
    body: [
      { list: [
        '**Ctrl+K**: search',
        '**Alt+N**: New document menu',
        '**Alt+S**: new tax invoice · **Alt+P**: new purchase bill · **Alt+G**: new material inward (GRN)',
        '**Ctrl+S**: save draft · **Ctrl+Enter**: save and post',
        '**F1**: help for this screen · **Ctrl+/**: all shortcuts',
        '**Esc**: close a menu, dialog or tour',
      ] },
    ],
  },

  // ───────────── Masters ─────────────
  {
    id: 'parties',
    title: 'Customers and vendors',
    category: 'Masters',
    summary: 'Add a party once; it fills every document.',
    routes: ['/parties'],
    body: [
      { p: 'One list holds both customers and vendors. A firm you both buy from and sell to is one party with both roles ticked.' },
      { steps: [
        'Open [Customers & Vendors](/parties) and click **New**.',
        'Enter name and **GSTIN**. The app checks the GSTIN and fills state and PAN from it.',
        'Tick **Customer**, **Vendor** or both.',
        'Add billing address, default ship-to address, contact, mobile, email and payment terms.',
        'Opening balance: **+** when they owe you, **−** when you owe them, as on the first day of the year.',
        'Save.',
      ] },
      { tip: 'Unregistered parties: leave GSTIN empty and pick the state by hand. Place of supply depends on it.' },
    ],
  },
  {
    id: 'items',
    title: 'Items and services',
    category: 'Masters',
    summary: 'Stock items are counted in inventory; services are not.',
    routes: ['/items'],
    body: [
      { steps: [
        'Open [Items & Services](/items) and click **New**.',
        'Choose **Stock** (tracked in inventory) or **Service** (not tracked).',
        'Enter item code, name, HSN or SAC, UOM (Nos, Kg…) and GST %.',
        'Set a **reorder level** to see the item on the dashboard when it runs low.',
        'Pick the purchase ledger head (for example RM Purchases). It decides where the cost goes in the P&L.',
        'Enter opening stock if you have any on the first day of the year.',
      ] },
      { tip: 'Keep your v16 code pattern (R + party code + sequence) so old and new records line up.' },
    ],
  },
  {
    id: 'accounts',
    title: 'Chart of accounts',
    category: 'Masters',
    summary: 'Ledger heads for expenses, assets, income and more.',
    routes: ['/accounts'],
    body: [
      { p: 'The chart of accounts holds your ledger heads in three levels (ledger head, cost head, P&L group), the same as the v16 Chart_of_Accounts sheet. The app writes the entries for you when you post documents, so most days you never open it.' },
      { list: [
        'Add a head when you need a new kind of expense or asset, for example **QC Equipment**.',
        'Purchase bills can be booked straight to an expense or asset head (see [Buying equipment or consumables](help:non-stock-purchase)).',
      ] },
    ],
  },

  // ───────────── Sales ─────────────
  {
    id: 'sales-flow',
    title: 'The sales flow: quotation to payment',
    category: 'Sales',
    summary: 'Quotation → Proforma → Customer PO → Delivery Challan → Tax Invoice.',
    routes: ['/docs/QUOTATION', '/docs/PROFORMA', '/docs/SALES_ORDER'],
    body: [
      { p: 'Each step is created from the one before it, so you never retype lines. Pending quantities carry forward until everything is delivered and billed.' },
      { steps: [
        '**Quotation:** + New › Quotation. Pick the customer and items, Save & post, then Print / PDF to send.',
        '**Proforma Invoice** (when the customer wants one, for an advance): open the posted quotation and click **Create next document › Proforma Invoice**.',
        "**Customer PO:** when the order arrives, create it from the quotation or PI and type the customer's PO number. Attach their PO later in Documents.",
        '**Delivery Challan:** open the Customer PO and click **Create next document › Delivery Challan**. Change quantities to what goes out now. Stock goes down when you post.',
        '**Tax Invoice:** open the challan and click **Create next document › Tax Invoice**. Stock does not go down twice.',
      ] },
      { tip: 'Open Stock › **Open customer POs** to see what is still to dispatch or invoice on each order.' },
    ],
  },
  {
    id: 'tax-invoice',
    title: 'Make a tax invoice',
    category: 'Sales',
    summary: 'Customer, lines, GST and totals, then post and print.',
    routes: ['/docs/SALES_INVOICE'],
    tour: 'invoice',
    body: [
      { steps: [
        'Press **Alt+S**, or + New › Tax Invoice. To bill a challan or PO, open it and use **Create next document** instead.',
        'Type the customer name, code or GSTIN and pick it. Place of supply fills in, and GST type shows CGST + SGST (same state) or IGST (other state).',
        'Leave the invoice number blank to number it automatically.',
        'Add lines: search the item by code or name, enter quantity and rate. HSN, UOM and GST % come from the item.',
        'If the goods already left on a delivery challan, tick **Goods already sent on a Delivery Challan** so stock is not reduced twice.',
        'Enter freight in Totals if you charge it. It is taxed at the GST rate of the main line.',
        'Press **Ctrl+Enter** (Save & post). Then **Print / PDF**.',
      ] },
      { warn: 'You cannot sell more than you have in stock on the invoice date. If posting is refused for stock, record the purchase or GRN first, or check the date.' },
    ],
  },
  {
    id: 'delivery-challan',
    title: 'Delivery challans: goods sent before billing',
    category: 'Sales',
    summary: 'Send goods against a customer PO first, invoice later.',
    routes: ['/docs/DELIVERY_CHALLAN'],
    body: [
      { p: 'A delivery challan moves goods out of stock without billing. Use it whenever goods leave before the invoice.' },
      { h: 'Against a customer PO' },
      { steps: [
        'Open the Customer PO and click **Create next document › Delivery Challan**.',
        'Set the quantity going out now, add transporter, vehicle and LR number.',
        'Save & post, then Print / PDF to send with the goods.',
      ] },
      { tip: 'Sending samples, goods on approval, or something for repair or local use, not against an order? Use an [Outward Challan](help:outward-challan) instead.' },
      { tip: 'Stock › **Challans not invoiced** lists everything sent and not yet billed.' },
    ],
  },
  {
    id: 'eway-bill',
    title: 'Make e-way bills',
    category: 'Sales',
    summary: 'Build the bulk JSON from posted invoices or challans and upload it to the portal.',
    routes: ['/eway'],
    body: [
      { steps: [
        'Once only: set **City** and **PIN code** in [Settings › Company](/settings).',
        'Open Sales › [E-way bills](/eway). Tick the posted invoices or challans. By default only those of ₹50,000 or more are listed.',
        "Enter the vehicle number and mode. Leave distance blank to work it out automatically, and enter the party's PIN if their address has none.",
        'Click **Check**, then **Download JSON**.',
        'On ewaybillgst.gov.in go to **e-Waybill › Generate Bulk** and upload the file.',
        'Paste each 12-digit EWB number into its row and **Save**. It prints on the invoice.',
      ] },
      { tip: 'PIN and distance are remembered for each party, so next time is quicker.' },
    ],
  },
  {
    id: 'returns-credit-notes',
    title: 'Customer returns and credit notes',
    category: 'Sales',
    summary: 'Goods back from a customer, and reducing what they owe.',
    routes: ['/docs/CUSTOMER_RETURN', '/docs/CREDIT_NOTE'],
    body: [
      { steps: [
        'Open the invoice or challan and click **Create next document › Goods Return from Customer**.',
        'Enter the quantity returned and the reason (rejection, rework). Posting adds the stock back.',
        'To reduce what the customer owes, open the return or invoice and **Create next document › Credit Note**.',
        "Enter the customer's debit note number if they sent one. The credit note reduces sales and output GST.",
      ] },
    ],
  },

  // ───────────── Purchases ─────────────
  {
    id: 'purchase-flow',
    title: 'The purchase flow: PO to bill',
    category: 'Purchases',
    summary: 'Purchase Order → Material Inward (GRN) → Purchase Bill.',
    routes: ['/docs/PURCHASE_ORDER', '/docs/GRN'],
    body: [
      { steps: [
        '**Purchase Order:** + New › Purchase Order. Vendor, items, rates. Post and Print / PDF to send.',
        "**Material Inward (GRN):** when goods arrive, open the PO and **Create next document › Material Inward (GRN)**. Enter the quantity received, the vendor's challan number and a lot number. Stock goes up now.",
        "**Purchase Bill:** when the vendor's bill arrives, open the GRN and **Create next document › Purchase Bill**. Enter the vendor's bill number and date.",
      ] },
      { tip: 'Several GRNs on one bill: create the bill from the first GRN and add the other lines.' },
      { tip: 'Stock › **Inward not billed** lists goods received without a bill yet.' },
    ],
  },
  {
    id: 'purchase-bill',
    title: 'Record a purchase bill (GST, non-GST, RCM)',
    category: 'Purchases',
    summary: 'Every kind of inward bill on one screen.',
    routes: ['/docs/PURCHASE_BILL'],
    tour: 'bill',
    body: [
      { steps: [
        'Press **Alt+P**, or create the bill from the GRN or PO.',
        "Pick the vendor and type the vendor's bill number (Vendor Bill No) and bill date.",
        'Choose **GST type**:',
        '  **GST bill**: a registered vendor charging GST.',
        '  **Non-GST bill**: an unregistered vendor or a cash memo. No tax, no ITC.',
        '  **Reverse charge (RCM)**: you pay the GST, not the vendor (for example GTA freight).',
        '  **Exempt / Nil rated**: exempt goods.',
        'Tick **Claim ITC on this bill** unless the GST cannot be claimed. Unclaimable GST is added to cost.',
        'If the goods came in on a GRN already, tick **Goods already received on a Material Inward (GRN)**.',
        'Add lines. For things that are not stock (freight, testing, equipment), pick an expense ledger head instead of an item.',
        "Enter freight and the vendor's **round-off** (max ±₹5) so the total matches the bill exactly.",
        'Ctrl+Enter to post.',
      ] },
      { warn: 'The same vendor bill number cannot be entered twice for one vendor.' },
    ],
  },
  {
    id: 'non-stock-purchase',
    title: 'Non-stock inward: QC equipment, tools, consumables',
    category: 'Purchases',
    summary: 'Receive things you use, not sell, on an Inward Note, kept apart from item GRNs.',
    routes: ['/docs/MISC_INWARD'],
    body: [
      { p: 'Material Inward (GRN) is only for stock items you sell or make. Anything else, such as QC instruments, gauges, tools, spares, consumables, stationery or office assets, comes in on an **Inward Note (Non-stock)**. It records what arrived and from whom, but does not touch stock.' },
      { steps: [
        'Sidebar › Purchases › **Inward Notes (Non-stock)** › New.',
        'Pick the vendor and a **Category** (for example QC equipment or Consumables). The hint under it explains each one.',
        'Add lines. Pick a service or non-stock item, or just type a description.',
        'Save & post. Nothing changes in stock or the books yet.',
        'When the vendor bill comes, open the note and click **Enter vendor bill**. The purchase bill opens with the lines copied in.',
        'On each bill line choose the **expense ledger head** (Consumables, Repairs, QC Equipment and so on), check GST, and post.',
      ] },
      { h: 'Bill with no inward note' },
      { p: 'For a small cash buy you can skip the note: + New › Purchase Bill, leave the item empty and choose **or pick an expense ledger head…** on the line.' },
      { tip: 'Need a head that is not there, for example QC Equipment? Add it in [Chart of Accounts](/accounts) first.' },
      { tip: 'Stock › **Non-stock inward not billed** lists notes still waiting for a vendor bill.' },
      { warn: 'A stock item cannot go on an inward note. Use [Material Inward (GRN)](/docs/GRN) for those.' },
    ],
  },
  {
    id: 'gstr-2b',
    title: 'Match GSTR-2B with your purchase bills',
    category: 'Purchases',
    summary: 'Upload the month\'s 2B JSON and see which ITC is safe to claim.',
    routes: ['/gst/2b'],
    body: [
      { steps: [
        'On gst.gov.in open **Returns Dashboard**, pick the month, open **GSTR-2B** and click **Download JSON**. Unzip it if needed.',
        'In the app open Purchases › [GSTR-2B matching](/gst/2b) and click **Upload 2B JSON**.',
        'Read the tiles (ITC in 2B against ITC in your books), then work through the **To look at** list.',
      ] },
      { h: 'What to do with each row' },
      { list: [
        '**Amounts differ:** ask the vendor to amend their GSTR-1, or fix your bill.',
        '**Probable match:** check the bill, then click **Confirm**.',
        '**In 2B, not in books:** enter the bill, **Link** it to an existing one, or **Ignore** it.',
        '**In books, not in 2B:** do not claim the ITC yet. Chase the vendor to file.',
      ] },
      { tip: 'Uploading the same month again keeps your Links and Ignores.' },
    ],
  },
  {
    id: 'vendor-debit-note',
    title: 'Debit note to a vendor',
    category: 'Purchases',
    summary: 'Short supply, rejection or a rate difference on a bill.',
    routes: ['/docs/VENDOR_DEBIT_NOTE'],
    body: [
      { steps: [
        'Open the purchase bill and click **Create next document › Debit Note to Vendor**.',
        'Pick the reason and enter the quantity or amount being debited.',
        'Enter round-off if the vendor will show one.',
        'Post. What you owe the vendor and your input tax credit both go down.',
        'Print / PDF and send it to the vendor.',
      ] },
    ],
  },

  // ───────────── Goods and stock ─────────────
  {
    id: 'returnables',
    title: 'Job-work and returnable material to vendors',
    category: 'Goods and stock',
    summary: 'Send material out for machining, rework or repair, and receive it back.',
    routes: ['/docs/MATERIAL_OUT', '/docs/MATERIAL_IN', '/returnables'],
    body: [
      { steps: [
        'Goods in and out › **Pending Returnables** › **Returnable challan** (or + New › Returnable Material Out). Pick the vendor and the **movement type** (job-work, rework, repair, sample…). Each type says whether it is expected back.',
        'Add items and quantities and set **Expected back by**.',
        'Post and print the challan to send with the material.',
        'When it returns, click **Receive back** on its card in Pending Returnables (or open the challan › **Create next document › Material Back**). Enter what actually came back.',
        "If some will never come back (scrapped or lost), record a **Stock Adjustment** for the shortfall with the reason and the challan number.",
      ] },
      { tip: '**Goods in and out › Pending Returnables** shows everything still out as a board: overdue, due soon, and out. Overdue items also appear in the checks.' },
    ],
  },
  {
    id: 'outward-challan',
    title: 'Outward challans: samples, on approval, local use',
    category: 'Goods and stock',
    summary: 'Send goods to any customer or vendor without a sale, and track what comes back.',
    routes: ['/docs/OUTWARD_CHALLAN'],
    body: [
      { p: 'An **Outward Challan** sends goods out without selling them: samples, goods on approval, demo, repair or calibration, or local use. It goes to any party, customer or vendor.' },
      { steps: [
        'Sidebar › Goods in and out › **Outward Challans** › New.',
        'Pick the party and the **Purpose**. The purpose decides whether the goods are returnable, and sets a due date (6 months for goods on approval).',
        'Add lines. Pick stock items, or type a description for anything else.',
        'Add transporter and vehicle if needed. Save & post, then Print / PDF to send with the goods.',
      ] },
      { h: 'Afterwards' },
      { list: [
        '**Customer approved:** open the challan and click **Approved: make Tax Invoice**. The goods are billed and leave your stock.',
        '**Goods came back:** open the challan and click **Goods came back**. Enter what actually returned.',
        '**Will never come back** (used up, lost): record a [Stock Adjustment](help:stock-adjustment) with the challan number.',
      ] },
      { p: 'Returnable goods stay in your stock value as "with others" until they come back or are invoiced.' },
      { tip: '**Goods in and out › Pending Returnables** shows every open challan with due dates. Overdue ones appear in the checks.' },
      { warn: 'Goods sold against a customer PO go on a [Delivery Challan](help:delivery-challan). Job-work at a vendor goes on [Material Out](help:returnables).' },
    ],
  },
  {
    id: 'reorder',
    title: 'Reorder suggestions and draft POs',
    category: 'Goods and stock',
    summary: 'See what to buy based on recent usage, and make draft POs in one click.',
    routes: ['/reorder'],
    body: [
      { p: '[Reorder suggestions](/reorder) uses the last 90 days of sales and non-returnable material out, a 15-day lead time and 30 days of cover. You can change all three at the top.' },
      { steps: [
        'Open Stock › **Reorder suggestions** and check the settings at the top.',
        'Adjust the suggested quantities and vendors.',
        'Click **Draft POs**. You get one draft purchase order per vendor.',
        'Open each draft, check the rates, then post.',
      ] },
      { list: [
        'Stock at vendors and open POs count as available.',
        "An item's own reorder level (in Items) overrides the usage-based point.",
      ] },
    ],
  },
  {
    id: 'stock',
    title: 'Check stock, lots and pending lists',
    category: 'Goods and stock',
    summary: 'What you have, where it came from, and what is waiting.',
    routes: ['/stock'],
    body: [
      { p: 'Open [Stock & Lots](/stock). The tabs answer different questions:' },
      { list: [
        '**Stock summary:** quantity in hand, average cost and value for each item. Click an item to see its ledger.',
        '**Lots & tracing:** which vendor GRN each lot came from and where it went.',
        '**Pending at vendors:** returnable material still out.',
        '**Challans not invoiced / Inward not billed:** goods moved but not yet billed.',
        '**Open customer POs / Open purchase orders:** what is still to dispatch or receive.',
      ] },
    ],
  },
  {
    id: 'stock-adjustment',
    title: 'Correct stock to a physical count',
    category: 'Goods and stock',
    summary: 'Scrap, loss, count differences and write-offs.',
    routes: ['/docs/STOCK_ADJUSTMENT'],
    body: [
      { steps: [
        '+ New › Stock Adjustment.',
        'Add the item, choose in or out, the quantity and a **reason** (scrap, count difference, job-work loss…).',
        'Add the source reference, for example the challan number.',
        'Post. Stock and its value change, and the reason is kept.',
      ] },
      { tip: 'Use reason **Opening stock** to enter what you hold on the day you start using the app. It is balanced against opening balances, not counted as profit.' },
    ],
  },

  // ───────────── Money and banking ─────────────
  {
    id: 'receipts-payments',
    title: 'Receipts and payments',
    category: 'Money and banking',
    summary: 'Record money in from customers and out to vendors, and settle their bills.',
    routes: ['/docs/RECEIPT', '/docs/PAYMENT'],
    body: [
      { steps: [
        'Sidebar › Money › **Receipts** (money in) or **Payments** (money out) › New.',
        'Pick the **bank account** (or cash), the date, the **pay mode** and the **UTR** or cheque number.',
        'Pick the **party**. The amount settles their open bills oldest first.',
        'To choose which bills it settles, tick **Choose bills myself** and enter an amount against each bill.',
        'If the customer withheld TDS, enter it in **TDS**. The bill is settled in full and the TDS is booked separately.',
        'Save & post.',
      ] },
      { list: [
        'Anything paid beyond the open bills stays on the party as an **advance**, and is used against their next bill.',
        'For capital, loans or refunds, pick a **ledger** instead of a party.',
      ] },
      { tip: 'Bank lines you import can create these for you. See [Import and match your bank statement](help:banking).' },
    ],
  },
  {
    id: 'expenses',
    title: 'Record an expense',
    category: 'Money and banking',
    summary: 'Rent, travel, freight, repairs and other costs, with or without GST.',
    routes: ['/docs/EXPENSE'],
    body: [
      { steps: [
        'Sidebar › Money › **Expenses** › New.',
        'Pick the expense ledger head, the vendor (if any) and the amount.',
        'Choose the GST type: **GST bill**, **RCM** (you pay the GST) or **No GST**. Turn **ITC** off if you cannot claim it.',
        'Choose how it was paid: from **bank**, **cash**, by the **owner**, or **Unpaid** (you pay it later with a Payment).',
        'Save & post.',
      ] },
      { tip: 'For stock items or a vendor bill with many lines, use a [Purchase Bill](help:purchase-bill) instead.' },
    ],
  },
  {
    id: 'contra-journal',
    title: 'Bank transfers and journal entries',
    category: 'Money and banking',
    summary: 'Move money between bank and cash, or correct ledgers with a journal.',
    routes: ['/docs/CONTRA', '/docs/JOURNAL'],
    body: [
      { list: [
        '**Contra:** cash withdrawn from the bank, cash deposited, or a transfer between two bank accounts. Sidebar › Money › **Contra**.',
        '**Journal:** any other adjustment between ledgers, for example a year-end provision or correcting a wrong head. Debits must equal credits before it posts.',
      ] },
      { warn: 'Use a journal only when no other voucher fits. Receipts, payments and bills keep party balances and bill settlement right; a journal does not.' },
    ],
  },
  {
    id: 'banking',
    title: 'Import and match your bank statement',
    category: 'Money and banking',
    summary: 'Bring in the Kotak statement, post each line, and reconcile.',
    routes: ['/banking'],
    body: [
      { steps: [
        'Download the statement from Kotak net banking as CSV or Excel.',
        'Open [Banking](/banking) › **Import statement**, pick the bank account and the file.',
        'Go to **To do**. Each line shows what the app thinks it is.',
        'For each line: **Post** it (creates the receipt, payment or expense), **Link** it to an entry you already made, or **Ignore** it.',
        'Tick **Remember** when posting to make a rule, so the same kind of line (for example the monthly rent) is matched automatically next time.',
        'Click **Post all sure matches** to post every line the app is confident about in one go.',
      ] },
      { list: [
        '**All lines:** every imported line and what happened to it.',
        '**Rules:** the rules you saved; edit or delete them here.',
        '**Reconciliation:** your book balance against the bank balance, and what explains the difference.',
      ] },
      { tip: 'Importing the same statement twice is safe: lines already imported are skipped.' },
    ],
  },
  {
    id: 'cash-bank-book',
    title: 'Cash book and bank book',
    category: 'Money and banking',
    summary: 'Every entry in one bank, cash or other ledger, with a running balance.',
    routes: ['/books'],
    body: [
      { steps: [
        'Open [Cash and bank book](/books) and pick the ledger (any bank, cash, or any other ledger).',
        'Set the dates. Each line shows the voucher, party and running balance.',
        'Click an entry to open it. **Print** for a PDF.',
      ] },
    ],
  },
  {
    id: 'gst-returns',
    title: 'GSTR-1 and GSTR-3B',
    category: 'Money and banking',
    summary: 'Figures for your monthly returns, table by table.',
    routes: ['/gst-returns'],
    body: [
      { steps: [
        'Clear the checks first (top bar). Hard issues mean the return figures may be wrong.',
        'Open [GST Returns](/gst-returns) and pick the month.',
        '**GSTR-1:** each table (B2B, B2C, credit notes, HSN summary and so on) is shown with a **CSV** download for that table. Enter or upload them on the GST portal.',
        '**GSTR-3B:** outward tax, ITC, and the set-off of ITC against tax payable. Reverse-charge tax is shown separately because it must be paid in cash.',
      ] },
      { tip: 'Match your purchase ITC with [GSTR-2B](help:gstr-2b) before filing 3B.' },
    ],
  },
  {
    id: 'saved-pdfs',
    title: 'Saved PDFs and the archive folder',
    category: 'Reports and printing',
    summary: 'Every posted document is saved as a PDF automatically.',
    routes: ['/files'],
    body: [
      { list: [
        'The desktop app saves a PDF when you post a document (Settings › **Save PDF automatically when posting**).',
        'PDFs go to your archive folder on Z:. If Z: is not connected they go to Documents\\SureSupplyBooks\\Archive.',
        '[Generated files](/files) lists them all, with **Open**, **View / print** and **Show in folder**.',
        'Each posted document also has a **Saved PDFs** box.',
      ] },
      { tip: 'Party statements (from the party ledger) and the stock ledger can also be printed or saved as PDF.' },
    ],
  },

  // ───────────── Everyday work ─────────────
  {
    id: 'draft-post-cancel',
    title: 'Drafts, posting, amending and cancelling',
    category: 'Everyday work',
    summary: 'How a document moves from draft to the books, and how to fix one.',
    routes: ['/docs'],
    body: [
      { list: [
        '**Save draft (Ctrl+S):** keeps your work without touching accounts or stock. Drafts are listed in the checks until posted.',
        '**Save & post (Ctrl+Enter):** writes the accounting and stock entries. The guard rails run here.',
        '**Amend:** reopens a posted document as a draft so you can correct it. Its entries are removed until you post again.',
        '**Cancel:** keeps the document but reverses its entries, with your reason recorded.',
        '**Delete:** only for drafts.',
      ] },
      { warn: 'Documents dated on or before **Books locked up to** cannot be posted, amended or cancelled. Unlock in Settings only if your CA agrees.' },
    ],
  },
  {
    id: 'checks',
    title: 'Checks and warnings',
    category: 'Everyday work',
    summary: 'What the red and amber messages mean and what to do.',
    routes: ['/'],
    body: [
      { p: 'The checks button and the dashboard banner run the same checks as the v16 Control Panel.' },
      { list: [
        '**Items at negative stock (red):** more went out than came in. Record the missing GRN or bill, or fix the dates.',
        '**Draft documents not posted:** open each and post or delete it.',
        '**Delivery challans not fully invoiced:** bill them from the challan.',
        '**Material inward not yet billed:** enter the vendor bills.',
        '**Returnable material overdue:** follow up with the vendor or adjust stock.',
      ] },
      { tip: 'Click any check on the dashboard to jump to the records behind it.' },
    ],
  },
  {
    id: 'routine',
    title: 'Your daily and monthly routine',
    category: 'Everyday work',
    summary: 'A simple rhythm that keeps the books clean.',
    body: [
      { h: 'Every day' },
      { steps: [
        'Open the dashboard. Fix anything red.',
        'Enter what happened today: GRNs when goods arrive, bills when they come, challans and invoices when goods go out.',
        'Every few days: import the bank statement and clear the **To do** list in [Banking](/banking).',
      ] },
      { h: 'Every month' },
      { steps: [
        'Clear the checks: post drafts, bill pending challans and GRNs.',
        'Check **Reconciliation** in Banking: book balance should match the bank.',
        'Match [GSTR-2B](help:gstr-2b), then take GSTR-1 and GSTR-3B figures from [GST Returns](/gst-returns).',
        'Look at Reports › Profit & Loss and Balance Sheet for the month.',
        'After filing, set **Books locked up to** in Settings.',
      ] },
    ],
  },

  // ───────────── Reports and printing ─────────────
  {
    id: 'reports',
    title: 'Reports',
    category: 'Reports and printing',
    summary: 'P&L, Balance Sheet, Cash Flow, ageing, Trial Balance and party ledgers.',
    routes: ['/reports'],
    body: [
      { p: 'Each report is a tab on the Reports page. Set the from and to dates at the top.' },
      { list: [
        '**Profit & Loss:** sales, cost of goods sold, gross profit and expenses for the period.',
        '**Balance Sheet:** assets against capital and liabilities as at the "to" date. Debtors and creditors are netted per party, closing stock comes from the stock ledger, and profit is split into earlier years and this year (it matches the P&L). A red warning shows if it does not balance.',
        '**Cash Flow:** money in and out of bank and cash between the dates, grouped into operating (customers, suppliers, expenses, GST/TDS), investing (fixed assets) and financing (capital, loans). Also shows a monthly chart and opening and closing for each bank. Bank-to-cash transfers are left out.',
        '**Receivable ageing / Payable ageing:** what each party owes or is owed as at the "to" date, in buckets 0–30, 31–60, 61–90, 91–180 and 180+ days. Click a party to see its open bills; **Export CSV** downloads the list.',
        '**Trial Balance:** every ledger with debit and credit totals. It must show balanced.',
        '**Party balances** and **Party ledger:** what each party owes, and every entry for one party, like the v16 statements.',
      ] },
      { h: 'How ageing is worked out' },
      { list: [
        '**Age by** switches between bill date and days past due.',
        "Due dates come from the party's payment terms (for example \"30 days\"). With no terms, 30 days is used.",
        'Payments go to the bills they were allocated to, then to the oldest bill first.',
      ] },
      { tip: 'Starting fresh? Enter go-live stock as a [Stock Adjustment](help:stock-adjustment) with reason **Opening stock**. It is balanced against opening balances, not counted as profit.' },
    ],
  },
  {
    id: 'printing',
    title: 'Print and save PDFs',
    category: 'Reports and printing',
    summary: 'A4 or letterhead, filed in your archive folder.',
    body: [
      { steps: [
        'Open any saved document and click **Print / PDF**.',
        'Print from the window, or in the desktop app use **Save PDF to archive**.',
        'The PDF is filed as Archive root\\Party\\YYYY\\MM-Month\\Document type\\DocNo.pdf, the same as the Excel macros.',
      ] },
      { tip: 'Switch between A4 and letterhead in Settings.' },
    ],
  },

  // ───────────── Coming soon ─────────────
  {
    id: 'coming-soon',
    title: 'What is coming next',
    category: 'Coming soon',
    summary: 'What is still being built.',
    body: [
      { p: 'Item margin is now on [Product Profit](/costing). New screens get a full article here as they arrive.' },
    ],
  },
];

ARTICLES.push(...COSTING_ARTICLES);

export const articleById = (id: string) => ARTICLES.find((a) => a.id === id);

/** Articles for the screen at `path` (most specific route first). */
export function articlesForPath(path: string): Article[] {
  const score = (a: Article) =>
    Math.max(-1, ...(a.routes ?? []).map((r) => (r === '/' ? (path === '/' ? 1 : -1) : path === r || path.startsWith(r + '/') || path.startsWith(r + '?') ? r.length : -1)));
  return ARTICLES.map((a) => [a, score(a)] as const)
    .filter(([, s]) => s > 0)
    .sort((x, y) => y[1] - x[1])
    .map(([a]) => a);
}

export function searchArticles(q: string): Article[] {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return ARTICLES;
  const text = (a: Article) =>
    [a.title, a.summary, ...a.body.map((b) => Object.values(b).flat().join(' '))].join(' ').toLowerCase();
  return ARTICLES.filter((a) => words.every((w) => text(a).includes(w)));
}
