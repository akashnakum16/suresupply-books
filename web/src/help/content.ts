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
        '**Left menu:** one entry per area (Sales, Purchases, Goods in and out, Stock, Money, GST & TDS, Reports, Masters, Settings). Click an area to open it; its screens are listed under it.',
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
    id: 'help-centre',
    title: 'Using the help',
    category: 'Getting started',
    summary: 'How-to articles for every screen, search, and guided tours.',
    routes: ['/help'],
    body: [
      { list: [
        'Press **F1** or the **?** button on any screen to see the articles for that screen beside your work.',
        'The [Help & Tutorials](/help) page lists every article by area. Type in the search box to find one by any word in it.',
        'Articles with a **Show me** button have a guided tour that points at the real screen. All tours are on [Guided Tours](/tours), and the **Tour** button in the top bar starts the one for the screen you are on.',
      ] },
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
      { p: 'Printed documents show the logo, stamp and signature saved in the first card of **Settings**, **Company logo, stamp and signature**. If those boxes are empty, nothing prints there.' },
      { steps: [
        'Open **Settings** (Settings › Company & Settings). The **Company logo, stamp and signature** card is at the top.',
        'Click **Take from my Excel workbook** and pick your v16 file. The logo, stamp and signature from your Excel invoice are saved at once.',
        'Or click **Upload** (or **Replace**) under a box to upload your own PNG or JPG, then click **Save settings** at the top.',
        'Open any invoice and click **Print / PDF** to check.',
      ] },
      { tip: 'Importing the v16 workbook now brings these pictures in automatically, unless you have already set your own.' },
    ],
  },
  {
    id: 'email-po-quotes',
    title: 'Customer POs and vendor quotations that come by email',
    category: 'Sales',
    summary: 'Turn an emailed PO or quotation into a draft, with the email kept on it.',
    routes: ['/email'],
    body: [
      { p: 'Customers often confirm an order, and vendors send rates, only by email. **Sales › From email** turns that mail into a draft **Customer PO** or **Vendor Quotation**. The email and its attachments are saved on the draft.' },
      { steps: [
        'Pick **Customer PO** or **Vendor quotation**.',
        'Drop the email: in Zoho Mail open it, then **More actions › Export as EML** (Gmail: **⋮ › Download message**) and drop the .eml file. Or drop the PDF / photo of the PO, or paste the mail text.',
        'Leave the party blank to have it found from the sender\'s email (the party\'s email or a contact\'s, or the same company domain), or pick it.',
        'Click **Make … draft**. With a Claude key, Claude reads the mail and its PDF and fills their reference number, items, quantities, rates and the terms as short Commercial / Technical points. Without a key you type the lines; the mail text is in the notes.',
        'Check the draft against the email, pick any item Claude could not match, and post.',
      ] },
      { p: '**Your mailboxes:** in Settings › Email account click **Fill in Zoho Mail (India)**, then type the app password of each mailbox and save. The page then shows two tabs: **sales@** (customer POs) and **vendors@** (vendor quotations), with recent mail from your customers and vendors and one-click **Customer PO** / **Vendor quote** buttons. The app only reads: nothing is deleted, moved or marked as read. Mail already brought in shows its document number.' },
      { tip: 'Zoho: make an app-specific password for each mailbox (Zoho Accounts › Security › App Passwords) and turn on IMAP access (Zoho Mail › Settings › Mail Accounts). Gmail works the same way with a Google app password.' },
      { p: 'A tax invoice made from the Customer PO, or a purchase order made from the Vendor Quotation, takes its terms. See [Terms & conditions](help:terms-and-attachments).' },
    ],
  },
  {
    id: 'terms-and-attachments',
    title: 'Terms & conditions, notes and attached files',
    category: 'Reports and printing',
    summary: 'Grouped terms (Commercial, Technical) on quotations, invoices and POs; what to attach where.',
    routes: ['/settings'],
    body: [
      { p: '**Terms & conditions** are kept in groups, such as Commercial and Technical, with one point per line. The print numbers the points under each group.' },
      { steps: [
        'Set the defaults once in **Settings › Terms & conditions**: one set each for Quotation, Proforma, Tax Invoice, Customer PO and Purchase Order. **Start with a sample** fills in a starting set you can change.',
        'Every new document of that type starts with a copy of its defaults. Change, add or remove points on the document; that changes only that document.',
        'On a **Customer PO**, type (or paste) the customer\'s own terms. Pasting several lines makes one point per line.',
        'A challan or tax invoice made from that Customer PO takes the PO\'s terms. A direct invoice (no PO) starts with the invoice defaults. **Reset to the defaults** on the document brings the defaults back.',
        'A purchase order made from a **Vendor Quotation** takes the vendor\'s terms the same way.',
      ] },
      { p: '**Suggestions:** click **Suggestions** under any terms box (and in Settings) for ready one-line points, at most 14 words each, in Commercial and Technical. Click a line to add it to its group, or **add all**; edit it after if needed.' },
      { p: '**Take terms from…:** on an invoice, proforma or Customer PO typed directly (not made with Create next document), the app offers the customer\'s latest quotation, PI or PO that has terms: **Use its terms** replaces yours, **Add to these** adds the points you don\'t have. A purchase order offers the vendor\'s quotations. The button lists every earlier one to pick from.' },
      { p: '**Internal notes** on invoices, quotations, POs and bills are for you only and are not printed. On challans (no prices) the box is **Remarks** and prints on the challan.' },
      { list: [
        '**Attach the paper you received:** customer\'s PO on a Customer PO, vendor\'s bill on a Purchase Bill, vendor\'s challan on Material Inward and Inward Notes, the customer\'s papers on a Credit Note or Goods Return, the bill or receipt on an expense or payment.',
        '**Documents the app prints itself** (quotation, proforma, invoice, PO, challans) show only a small **Attach a file** link, for a signed copy, LR, drawing or vendor quotation when you have one.',
        'Attached files are saved inside the books file, so every backup keeps them.',
      ] },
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
      { p: 'The report has a **Duplicates found** list: parties on both the Customers and Vendors sheets (merged into one party with both roles), codes used twice (both kept, the second gets a new code), item codes repeated, and money Excel booked twice. Nothing is merged or dropped silently.' },
      { h: 'Details missing after the import?' },
      { p: 'Use **Refresh customers, vendors and items from Excel** on the same screen. It fills in what is missing in the app (address, contact person, mobile, email, GSTIN, state, HSN, unit, category, ledger) and adds any missing party or item, without touching documents or balances. Tick **Replace details that differ** only if Excel should win over what you typed in the app.' },
      { warn: 'Run the full importer once, into empty books. To start again, close the app, delete **books.db** from Documents\\SureSupplyBooks, and import again.' },
      { tip: 'Bank statement lines, receipts, vendor payments, expenses and capital come in too. Each bank line becomes a voucher linked to the statement.' },
    ],
  },
  {
    id: 'audited-opening',
    title: 'Start the year from the audited Tally balances',
    category: 'Getting started',
    summary: 'Bring the balances your CA finalised in Tally into the app as the new year\'s opening.',
    routes: ['/audited-opening'],
    body: [
      { p: 'After the audit, the CA\'s Tally figures are the official closing balances. This screen makes the app hold exactly those figures on the year-end day (31-Mar), so the new year starts from them.' },
      { steps: [
        'Open [Audited Opening (Tally)](/audited-opening) under Settings.',
        'Choose the audited trial balance: the decoded Tally workbook, or a trial balance exported from Tally to Excel or CSV (Ledger, Debit, Credit columns).',
        'Check the year-end date (31-Mar of the audited year) and click **Read balances**.',
        'Check **Goes to** for each Tally ledger. Banks, cash, GST, loans, customers and vendors are matched for you. Fixed assets are grouped into Furniture & Fixtures, Computers & Printers and Equipment & Tools. Profit and loss ledgers are left out because the year\'s result is already inside Reserves.',
        'Click **Preview the journal**. Each line shows what the app holds now, the audited figure and the difference that will be booked.',
        'Click **Post the audited opening**. A safety backup is taken first, then one journal dated on the year-end day is posted.',
      ] },
      { p: '**Reserves & Surplus** takes the balancing figure. The preview checks it against the audited Reserves, so a ledger left out or mapped twice shows up straight away.' },
      { p: 'Accounts and parties the app holds on that day but the audited books do not (for example a bank suspense left by an import) are listed in yellow and brought to zero.' },
      { tip: 'You can run it again, for example after the CA sends a revised trial balance. The earlier audited journal is cancelled and a new one posted, so nothing is counted twice. Entries from the new year are never touched.' },
      { warn: 'Posting also locks the books up to the year-end day (untick the box to skip this), so nothing dated in the audited year can change the audited balances by mistake. To post again, clear the lock date in [Settings](/settings) first.' },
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
    id: 'users-roles',
    title: 'Users and roles: who can do what',
    category: 'Getting started',
    summary: 'Optional sign-in with a name and PIN, so each person does only what their role allows and the change log shows who did it.',
    routes: ['/users'],
    body: [
      { p: 'Users are **off** until you add the first one. While they are off, this computer opens straight into the books and phones use the phone access PIN, exactly as before.' },
      { steps: [
        'Open Settings › [Users](/users) on the office computer.',
        'Click **Add yourself as Owner**, type your name and a PIN of 4 to 12 digits, twice. The first user must be an Owner. You are signed in at once.',
        'Click **Add user** for each person, pick their role and give them a PIN.',
        'Set **Sign out when idle** (15 minutes by default; 0 means never).',
      ] },
      { list: [
        '**Owner:** everything, including Settings, users, phone access and restoring a backup.',
        '**Accountant:** creates, posts, cancels and amends entries; customers, vendors, items and accounts; all reports. Not settings, users or restore.',
        '**Data entry:** creates and saves drafts only. Cannot post, cancel, amend or delete, and does not see profit reports (P&L, balance sheet, cash flow, trial balance, product profit).',
        '**Viewer:** looks at everything except settings and users, and changes nothing.',
      ] },
      { p: 'Once users are on, the app opens on a sign-in screen: pick your name and type your PIN. Your name is at the top right; click it and choose **Switch user / sign out** when someone else sits down. Phones sign in the same way, with their own name and PIN, and **Allow changes from phones** still decides whether phones can change anything.' },
      { p: 'Every change in the change log carries the name of the person who made it. Before users are on, it says **This computer** or **Phone** and the phone\'s address.' },
      { tip: 'Switching a person off signs them out at once; their past entries stay. Switching off the last active user turns users off again.' },
      { warn: '**Forgot the owner PIN?** Close the app. In the books folder (Settings › Your data and backups shows it), make an empty text file named **RESET-USERS.txt**, then open the app. All users are switched off, so this computer opens without signing in, and the reset is written in the change log. Add yourself as Owner again in Settings › Users. With several companies, put the file in the folder of the company you are locked out of.' },
    ],
  },
  {
    id: 'companies',
    title: 'Several companies',
    category: 'Getting started',
    summary: 'Separate books for each company or firm, each with its own backups, and a quick switch at the top.',
    routes: ['/companies'],
    body: [
      { p: 'Each company has its own books, backups, logs, settings and users. Your first company stays where it always was, in the books folder. Each company you add gets its own folder inside it, **companies\\<name>**.' },
      { steps: [
        'Open Settings › [Companies](/companies).',
        'Click **Add company**. Type the name, and the GSTIN, state and financial year start if you have them.',
        'Click **Create company**. Its books are fresh and empty.',
        'Click **Open** next to it. The app saves, backs up and closes the books you are in, and reopens in the other company.',
        'In the new company, fill in [Settings](/settings): address, bank, logo, numbering. Then customers, vendors, items and opening balances, as for your first company.',
      ] },
      { p: 'With more than one company, the company that is open shows at the top of every screen. Click it to switch. The app always opens the company you used last.' },
      { list: [
        '**Rename** changes the name in the list only. The name printed on invoices is in that company\'s own Settings.',
        'Backups are taken for the company that is open, into its own backups folder.',
        '**Move books folder** (Settings › Your data and backups) moves every company together.',
        'Users are per company: a company with no users opens without signing in.',
        'In a browser (not the desktop app) the list is shown, but switching works only in the desktop app on the office computer.',
      ] },
    ],
  },
  {
    id: 'backup',
    title: 'Backups and where your data lives',
    category: 'Getting started',
    summary: 'Your books are one file on this PC, backed up every time you open and close the app.',
    routes: ['/settings'],
    body: [
      { p: 'All your data lives in one file, **books.db**, in **Documents\\SureSupplyBooks** on this PC. The app works without internet. [Settings](/settings) › **Your data and backups** shows the exact folder.' },
      { list: [
        'A backup is taken when you **open** the app (once a day) and every time you **close** it. The last 30 of each are kept in the **backups** folder.',
        '**Back up now** takes one at any moment. Before a restore, an Excel import or an update, a **safety copy** is taken automatically.',
        'Set an **extra copy** folder (a second drive, the Z:\\ share, or a OneDrive or Google Drive folder) and every backup is copied there too. If this PC fails, that copy still has your books.',
        'Only one copy of the app can run at a time. Opening it again just brings the open window to the front.',
      ] },
      { h: 'Restore a backup' },
      { steps: [
        'Open [Settings](/settings) › **Your data and backups**.',
        'Find the backup by date and click **Restore**, or **Restore from a file…** for a copy kept elsewhere.',
        'The app keeps a safety copy of your books as they are now, then restarts with the backup.',
      ] },
      { h: 'Keep the books out of OneDrive' },
      { p: 'If the books folder is inside OneDrive, Google Drive or Dropbox, or on a network share, Settings shows a warning. Those programs can copy or lock books.db while the app is saving, which can damage it or create "conflict" copies. Click **Move books folder** (or **Move…** next to the folder) and pick an empty folder on this PC, such as C:\\Users\\you\\SureSupplyBooks. The app saves, closes, copies the books and backups, checks the copy and reopens from the new folder. Then set OneDrive as the **extra copy** folder: backup copies there are safe.' },
      { warn: 'Never copy or replace books.db by hand while the app is open. Use Back up now and Restore.' },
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
        '**Ctrl+S**: save as in progress · **Ctrl+Enter**: save and post',
        '**F1**: help for this screen · **Ctrl+/**: all shortcuts',
        '**Esc**: close a menu, dialog or tour',
      ] },
    ],
  },
  {
    id: 'sort-filter',
    title: 'Sort and filter any list',
    category: 'Getting started',
    summary: 'Excel-style drop-downs on column headings: A to Z, Z to A, and tick boxes to filter.',
    body: [
      { p: 'Every list and report table has a small arrow next to each column heading, like the filter button in Excel.' },
      { steps: [
        'Click the arrow next to a heading, for example **Code** or **Name**.',
        'Pick **Sort A to Z** or **Sort Z to A**. Amount columns sort smallest to largest, and date columns oldest to newest.',
        'To filter, untick the values you don\'t want, or type in **Search** to find values, then click **OK**.',
        'A yellow bar above the table shows how many rows are hidden. Click **Clear all filters** to show everything again.',
      ] },
      { list: [
        'Codes sort the way you count: V-1, V-2 … V-10, not V-1, V-10, V-2. Blank cells always go to the bottom.',
        'The app remembers your sort for each list. Filters stay until you close the app.',
        'Customers, vendors and items are listed by code until you choose another sort.',
        'The heading arrow turns green when that column is sorted, and shows a funnel when it is filtered.',
      ] },
      { tip: 'Tables where you type, such as invoice lines and voucher lines, keep the order you entered and have no sort arrows.' },
    ],
  },

  // ───────────── Masters ─────────────
  {
    id: 'parties',
    title: 'Customers and vendors',
    category: 'Masters',
    summary: 'Separate Customers and Vendors lists, each party with its own address book.',
    routes: ['/customers', '/vendors', '/parties'],
    body: [
      { p: '[Customers](/customers) and [Vendors](/vendors) are separate lists with their own codes (C-001…, V-001…). A firm you both buy from and sell to is one record with both roles ticked; it shows in both lists, marked "also vendor" or "also customer".' },
      { p: 'A new customer or vendor gets the next number after the highest one. Under the code box the form also lists **Unused numbers**: numbers in the series that no party holds, for example after a party was deleted. Click one to use it. A party marked inactive keeps its number, because its old documents still show it.' },
      { steps: [
        'Open [Customers](/customers) or [Vendors](/vendors) and click **New**.',
        'Type the **GSTIN** and click **Fetch details**. State, PAN and type of business fill in from the number straight away. Then the GST portal\'s own **Search Taxpayer** page opens in a small window with the GSTIN already typed: type the characters from the picture and press **Search**. The registered name, status and address come back into the form by themselves and the window closes. This is free (it is the same public search anyone can use).',
        'Check the name. Fetch details warns you if the GSTIN is already in your masters.',
        'In the **Address book**, click **Add address** for the billing address: label (Head office), lines, city, PIN and state.',
        'Add more addresses for delivery sites, a factory or a branch. Set **Use for** to billing, shipping or both, and pick the **default billing** and **default shipping** address.',
        'Under **Contact people**, click **Add contact** for each person you deal with (purchase, accounts, quality, dispatch): name, role, mobile, email. The **Primary** one prints on documents.',
        'Add payment terms. Opening balance: **+** when they owe you, **−** when you owe them.',
        'Save.',
      ] },
      { list: [
        'On an invoice, quotation or challan, **Bill to** and **Ship to** offer the party\'s addresses. Pick a delivery site, or type a one-off address.',
        'A branch with its own GSTIN: type it on that address.',
        'An old site you no longer use: untick **In use** on that address so it stops appearing in document forms.',
        'Address labels (Head office, Factory, Site…) are a list you can edit in [Dropdown Lists](/lists).',
      ] },
      { p: '**Many at once from Excel.** On [Vendors](/vendors) or [Customers](/customers) click **Import from Excel**.' },
      { steps: [
        'Download the **Blank template**, or the **Template with current vendors** (or customers) to correct the ones you have.',
        'Fill one row per firm: role, name, GSTIN, address, contact, mobile, email, payment terms. Only the name is needed. A blank cell keeps what the app already has.',
        'Click **Choose Excel file**. Nothing is saved yet: every row shows **New**, **Update** (with what changes), **No change** or **Skipped** (with the reason), plus notes such as a GSTIN whose check digit is wrong or whose state doesn\'t match the address.',
        'Click **Fetch** on a row, or **Fetch all from GSTIN** to go one by one: the GST portal window opens for each GSTIN, you type the captcha, and the state and registered address fill in. If the portal\'s registered name is different, click **use this name** to take it.',
        'Click **Import**. Existing parties are found by GSTIN, then code, then name, and updated; the rest are added with the next free codes. A firm is never added twice.',
        'To **renumber** parties (for example to use the codes from your own vendor list), download the template with the current list, keep the app\'s code in **Code**, and type the code you want in **New code**. Codes can be swapped in one go. A party that holds a wanted code and isn\'t renumbered moves to the next free code, and the preview says so. Documents already made keep their numbers.',
      ] },
      { p: '**Whose addresses are these?** Every address in a party\'s address book is **that party\'s own**, for a vendor as much as a customer. Billing is the address on their GST registration (Bill to on your sales, Billed by on their bills). Shipping is where you deliver to a customer, or where a vendor dispatches from. Your own address, including where vendors deliver to you on a purchase order, comes from [Settings](/settings) › Company.' },
      { tip: 'Unregistered parties: leave GSTIN empty and pick the state by hand. Place of supply depends on it.' },
      { tip: 'Want it without the captcha? Save a GST look-up key in [Settings](/settings) (Appyflow, paid per look-up, 50 free). Tally does the same job through your e-invoice / e-way bill API login.' },
    ],
  },
  {
    id: 'items',
    title: 'Items and services: goods, fixed assets, consumables',
    category: 'Masters',
    summary: 'Every item says what it is, which decides where its purchase is booked and whether it is in stock.',
    routes: ['/items'],
    body: [
      { p: 'Pick one of four kinds for every item. The tiles at the top of [Items & Services](/items) show how many of each you have; click one to see only those.' },
      { list: [
        '**Goods for sale:** raw material, bought-out parts and finished goods you sell. Counted in stock; the cost goes to Purchases - Goods and then to cost of goods sold when you sell.',
        '**Fixed asset:** things the company keeps and uses for years, such as a machine, computer, printer, QC instrument or furniture. Not stock and not an expense: the bill goes to **Fixed Assets** on the balance sheet.',
        '**Consumable:** used up in work, such as gloves, oil, packing, cutting tools or stationery. Not stock: the bill goes to an expense head (Consumables & Small Tools by default).',
        '**Service:** work bought or sold, such as job-work, machining, testing or freight. Never in stock.',
      ] },
      { steps: [
        'Open [Items & Services](/items) and click **New**, or click an item to change it.',
        'Click the kind under **What is it?**.',
        'Enter item code, name, category, HSN or SAC, UOM and GST %. Part codes are customer code (3) + RFQ number (3) + part number (2), so 00300101 is customer 003, RFQ 001, part 01. Type the customer code and the form offers the next part in each RFQ, a new RFQ and any unused numbers; click one to use it. For other codes (I-0001 and so on) it offers the next code and the gaps.',
        'For goods, set a **reorder level** to see the item on the reorder list when it runs low.',
        'Save.',
      ] },
      { h: 'Changing many items at once' },
      { p: 'Tick the items in the list (or the box in the header for all shown), then click **Goods**, **Fixed asset**, **Consumable** or **Service**. Goods that still have stock in hand stay as goods, so no quantity disappears from the books; adjust the stock first.' },
      { h: 'Finding the HSN or SAC code' },
      { p: 'Click **Find** next to HSN / SAC. The window searches the full CBIC HSN and SAC list that comes with the app, so it works offline: type what the item is (HDPE tank, SS bolt, gasket) or the first digits of a code. Codes your similar items already use are shown on top. **Ask Claude** reads the item name and suggests up to 3 codes with the reason (needs your Claude key). **Search Google** opens a Google search for the item. Click a row to fill in the code. Check the code and its GST rate with your CA.' },
      { h: 'Many items at once from Excel' },
      { steps: [
        'On [Items & Services](/items) click **Import from Excel**.',
        'Download the blank template, or the template with your current items to correct them in Excel.',
        'Fill one row per item: item code, name, kind, category, HSN, UOM, GST %, sale rate, reorder level. Only the name is needed. Blank cells keep what the app already has. For a new part, put just the customer code (003) in Item code to start a new RFQ, or customer + RFQ (003001) for the next part in that RFQ, and the app gives the full part code (00300101). Rows with the same customer code share one new RFQ. If Excel dropped the leading zeros (300101), the app adds them back.',
        'Optional: **Made from** is the bill of materials, the parts for 1 unit, like 03200102 x 2; 03200103 x 1. Parts can be lower down on the same sheet.',
        'Choose the file, check the preview (New, Update, No change, Skipped with the reason), then click **Import**.',
      ] },
      { p: 'Items are found by item code, then by name, so importing the same sheet twice adds nothing. Opening stock is not part of this import.' },
      { h: 'Bill of materials' },
      { p: 'For goods you make, add each part and its quantity per 1 unit under **Bill of materials**, just below the rates. An Assembly / Production entry for the item then fills in those parts and uses up their stock. One part on its own is fine.' },
      { tip: 'Category and UOM are drop-downs from [Dropdown Lists](/lists). Type a new one and click **Add** to add it to the list. **Bought in** is only for a different unit, such as Kg for an item kept in Nos; the same unit as the UOM needs no conversion.' },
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
        'In any ledger dropdown, type a name that is not there and click **+ Add ledger** to create it on the spot. **Edit ledgers** at the bottom of the list brings you here.',
      ] },
    ],
  },
  {
    id: 'dropdown-lists',
    title: 'Edit the options in dropdowns',
    category: 'Masters',
    summary: 'Item categories, units, payment modes, address labels, inward categories and challan purposes, all editable.',
    routes: ['/lists'],
    body: [
      { p: 'Every dropdown in the app takes its options from a list you can change. Ledgers, parties and items are their own masters; the rest are in [Dropdown Lists](/lists).' },
      { steps: [
        'Open [Settings › Dropdown Lists](/lists) and pick a list on the left.',
        'Type a new option and click **Add**.',
        'Click an option to **rename** it. Records that use the old name change with it.',
        'Use the arrows to change the order, and untick **Shown** to hide an option without losing old records.',
        '**Delete** works only for an option nobody has used yet.',
      ] },
      { list: [
        '**Inward note categories** also say which ledger the bill goes to (fixed assets, consumables, repairs, office or miscellaneous).',
        '**Outward challan purposes** also say whether the goods come back, within how many days, and whether you invoice later.',
        'Inside any dropdown: type a new name and click **+ Add**, or use **Edit** at the bottom of the list. Press **Esc**, click outside or use **Close** to shut the list.',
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
    id: 'credit-limit',
    title: 'Customer credit limit',
    category: 'Sales',
    summary: 'Get a warning before an invoice takes a customer over the amount you allow them to owe.',
    routes: ['/customers', '/docs/SALES_INVOICE'],
    body: [
      { steps: [
        'Open [Customers](/customers) and click the customer.',
        'Type the **Credit limit ₹**. Leave it blank for no limit. The box beside it shows what they owe now and how much of the limit is left.',
        'Save.',
      ] },
      { p: 'When you post a tax invoice, the app adds the invoice total to what the customer already owes (opening balance plus posted invoices, less receipts and credit notes). If that is over the limit, it asks first. Click **Post anyway** to post, or **Keep in progress** to hold the invoice.' },
      { tip: 'This is a warning, not a block. Saving a draft that goes over the limit also shows the warning at the top of the form.' },
    ],
  },
  {
    id: 'customer-price-list',
    title: 'Customer price list',
    category: 'Sales',
    summary: 'Each customer\'s own rate for an item, filled in when you pick the item.',
    routes: ['/customers', '/items'],
    body: [
      { steps: [
        'Open [Customers](/customers) and click the customer.',
        'Under **Price list**, click **Add item rate**. Pick the item and type the rate. Fill **From** only for a new rate that starts on a date.',
        'Save.',
      ] },
      { p: 'On a quotation, proforma, customer PO, delivery challan or tax invoice for that customer, picking the item fills this rate. Items not on the list take their **Default sale rate** from [Items & Services](/items). You can still change the rate on the line.' },
      { tip: 'A document created from another one (for example an invoice from a challan) keeps the rates of that document. The price list is not applied again.' },
    ],
  },
  {
    id: 'export-invoice',
    title: 'Export invoices: LUT, IGST paid, foreign currency',
    category: 'Sales',
    summary: 'Export under LUT without tax, or with IGST paid, and price it in USD or another currency.',
    routes: ['/docs/SALES_INVOICE'],
    body: [
      { steps: [
        'Once a year: type your **LUT / bond ARN number** and its date in [Settings](/settings) › Exports (LUT).',
        'On the invoice, set **GST type** to **Export**.',
        'Pick **Under LUT / bond** (no tax) or **With IGST paid** (IGST is charged; you claim it back as a refund).',
        'For a foreign-currency invoice, type the **Currency** (USD, EUR…) and the rupees for one unit. Then type line rates in that currency.',
      ] },
      { list: [
        'Under LUT the print says: "Supply meant for export under LUT No … dated … without payment of IGST".',
        'With IGST paid the invoice goes to GSTR-1 table 6A as WPAY with its tax, and to GSTR-3B 3.1(b). Under LUT it goes to 6A as WOPAY with no tax.',
        'In a foreign currency, the print shows the rate and amount in that currency next to the rupee figures, and the exchange rate. The books, GST and the customer\'s ledger are in rupees.',
      ] },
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
      { h: 'Invoicing what was sent' },
      { p: 'Open the challan › **Tax Invoice**. Several challans for one customer go on one invoice: tick them under **Same invoice also covers**. Goods the customer sent back on a **Goods Return** before you invoiced are left off. An invoice made from the Customer PO itself also picks up what already went on challans (without taking stock out again) and adds only the rest.' },
      { tip: 'Stock › **Challans not invoiced** lists everything sent and not yet billed.' },
      { h: 'Invoicing more than the challan' },
      { p: 'An invoice line can\'t be for more than is still open on its challan. Example: challan for 10, invoice for 12 is refused. If you really sent 12, tick **Allow more than the source document**: the extra 2 are then taken out of stock on the invoice, so stock stays right. The same box lets a GRN or a bill go above its Purchase Order.' },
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
      { tip: 'Make the credit note from the **Goods Return**, so the app knows it is done. Until then the return shows on the Dashboard under **Returned goods with no credit note yet**.' },
      { warn: 'A credit note can never be for more than was invoiced (or returned), even with "Allow more".' },
    ],
  },

  // ───────────── Purchases ─────────────
  {
    id: 'purchase-flow',
    title: 'The purchase flow: PO to bill',
    category: 'Purchases',
    summary: 'Purchase Order → Material Inward (GRN) → Purchase Bill.',
    routes: ['/docs/VENDOR_QUOTATION', '/docs/PURCHASE_ORDER', '/docs/GRN'],
    body: [
      { steps: [
        "**Vendor Quotation (optional):** + New › Vendor Quotation, or Sales › [From email](/email) when the rates came by email. Type the vendor's quote number, items, rates and their terms. It moves no stock and no money.",
        '**Purchase Order:** + New › Purchase Order, or open the vendor quotation and **Create next document › Purchase Order** (it takes the rates, the quote number and the terms). Vendor, items, rates. Post and Print / PDF to send.',
        "**Material Inward (GRN):** when goods arrive, open the PO and **Create next document › Material Inward (GRN)**. Enter the quantity received, the vendor's challan number and a lot number. Stock goes up now.",
        "**Purchase Bill:** when the vendor's bill arrives, open the GRN and **Create next document › Purchase Bill**. Enter the vendor's bill number and date.",
      ] },
      { tip: 'Several GRNs on one bill (part deliveries): open one GRN, tick the others under **Same vendor bill also covers**, then click either bill button.' },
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
      { h: 'Goods came first: bill by number and amount only' },
      { p: 'When goods arrive on a **Material Inward (GRN)**, they are in stock straight away, so you can invoice them before the vendor\'s bill comes. When the bill comes, open the GRN and click **Vendor bill: just bill no and amount**. Type the vendor\'s bill number, date, amount before GST and the bill total. That\'s all: the quantities come from the GRN, the amount is spread over its items for costing, GST is worked out from the items, and up to ₹5 difference goes to round-off. If the total doesn\'t match the GST, the app says so and you can enter the bill line by line instead.' },
      { h: 'Four ways a vendor bill meets the goods' },
      { p: '**1. Bill with the goods, raw material and process cost listed separately.** Line 1: the finished item, qty received, rate 0. Then a line for "RM cost" and one for "Process cost", each set to **Adds cost to › Line 1**. Example: 100 brackets, RM ₹3,000 + machining ₹2,000 → brackets come into stock at ₹50 each.' },
      { p: '**2. Goods came first on a GRN.** Open the GRN › **Vendor bill: just bill no and amount**. Example: GRN for 100 brackets, bill ₹10,000 + GST ₹1,800 = ₹11,800 → brackets cost ₹100 each, nothing else to type.' },
      { p: '**3. Part deliveries on one bill.** Open one GRN, tick the other GRNs under **Same vendor bill also covers**, then use either bill button. The amount is spread by GRN rate, or by quantity when the GRN has no rate. Example: GRNs of 30 and 70, bill ₹10,000 → ₹3,000 and ₹7,000.' },
      { p: '**4. Job work with your own raw material.** Send the material on **Material Out to Vendor** (Job-work Transfer, return expected). When the finished goods come back, open that challan › **Material Inward (GRN)**. Add the finished item with its qty, and set the material line to the kg actually used and **Used to make › Line 1**. Then enter the vendor\'s process-only bill from the GRN as in case 2. Example: 40 kg of bar at ₹60 makes 200 brackets (₹12 each); machining bill ₹1,600 → brackets cost ₹20 each. The 10 kg left stays "at vendor" until it comes back on Material Back.' },
      { h: 'Goods sent back after QC' },
      { p: 'Rejected goods that you send back from **Quality Check › Rejected › Return** are left off the bill made from the GRN. If the bill was already entered, open it › **Debit Note to Vendor**: the app fills in the returned qty as money only. Rejected goods still with you go back on that debit note and leave rejected stock, not good stock.' },
      { warn: 'A debit note can never be for more than was billed. A GRN can\'t go above its Purchase Order unless you tick **Allow more than the source document**.' },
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
    summary: 'Upload the month\'s 2B (JSON or Excel) and see which ITC is safe to claim.',
    routes: ['/gst/2b'],
    body: [
      { steps: [
        'On gst.gov.in open **Returns Dashboard**, pick the month, open **GSTR-2B** and download it: **Download GSTR-2B details (JSON)** or **(Excel)**. Either works. Unzip it if needed.',
        'In the app open Purchases › [GSTR-2B matching](/gst/2b) and click **Upload 2B (JSON or Excel)**. The month is read from the file; if an Excel file does not show it, pick the month in the box next to the button first.',
        'Read the tiles (ITC in 2B against ITC in your books), then work through the **To look at** list.',
      ] },
      { h: 'What to do with each row' },
      { list: [
        '**Amounts differ:** ask the vendor to amend their GSTR-1, or fix your bill.',
        '**Probable match:** check the bill, then click **Confirm**.',
        '**In 2B, not in books:** enter the bill, **Link** it to an existing one, or **Ignore** it.',
        '**In books, not in 2B:** do not claim the ITC yet. Chase the vendor to file.',
      ] },
      { tip: 'Uploading the same month again (JSON or Excel) replaces it and keeps your Links and Ignores.' },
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
        "If some will never come back (scrapped or lost at the vendor), open the challan › **Write off (not coming back)**. The open quantity is filled in; post it. It leaves the vendor's stock and its cost is booked as a loss (Stock Written Off), and the challan closes.",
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
        '**Lots & tracing:** every lot with its vendor, series / heat number, QC status and where its stock is now. Click a lot to trace it.',
        '**Pending at vendors:** returnable material still out.',
        '**Challans not invoiced / Inward not billed:** goods moved but not yet billed.',
        '**Open customer POs / Open purchase orders:** what is still to dispatch or receive.',
      ] },
    ],
  },
  {
    id: 'batch-trace',
    title: 'Trace a customer bill back to vendor lots (and a lot forward to customers)',
    category: 'Goods and stock',
    summary: 'Which vendor lots, series and QC results are inside each customer batch, and where a vendor lot went.',
    routes: ['/trace'],
    body: [
      { p: 'Every GRN line makes a **lot** (for example V01-BR01-L03). Type the vendor\'s own batch / series / heat number on the GRN line too, so you can search by it later. Goods go into [Quality Check](/qc) first and **must be accepted there before they can be dispatched**.' },
      { p: 'On a delivery challan, outward challan, job-work challan, stock debit note or a tax invoice made directly, the app **fills the lots in for you, oldest first**, as soon as you choose the item and quantity. You only click **change** if you want different lots; one line can take from several vendors\' lots.' },
      { p: 'When posted, each line gets a **customer batch number** (challan number / line) and a **trace code** such as K7F3-92QX. The code is printed on the challan and carried onto the invoice. It is a secret key: it means nothing to a customer or salesperson, and only this app can turn it back into the vendor and lot. Vendor names, lot numbers and series are never printed on customer documents.' },
      { steps: [
        'Open [Batch Trace](/trace).',
        'Type the **trace code** from a customer\'s challan or invoice, the invoice or challan number, or a customer batch, to go **backward**: each line shows the vendor lots inside it, the vendor, series / heat number, GRN, vendor bill and QC result.',
        'Type our lot number or a vendor series to go **forward**: every customer, challan and invoice that lot reached, what came back, and what is left in store, QC or rejected.',
        'Print / PDF gives a traceability report for your own records. Think before sending it outside, because it names vendors.',
      ] },
      { tip: 'If an invoice bills only part of a challan, it keeps the challan\'s trace code and the trace says how much of the challan it covers. Goods returned and sent again get a new batch and trace code. Bills made before lot tracing started show as untraced. To stop lots for an item (for example packing material), untick **Pick lots on dispatch** on the item. Rejected goods going back to the vendor on a debit note: choose **From rejected stock (QC)** in the Lots box.' },
    ],
  },
  {
    id: 'lot-flow',
    title: 'See lots as a flow chart: vendors to customers',
    category: 'Goods and stock',
    summary: 'One picture of which vendors\' lots went on which challans and invoices to which customers, with qty on every link.',
    routes: ['/trace/flow'],
    body: [
      { p: 'The [Lot Flow Chart](/trace/flow) draws six columns: **vendors**, their **inward GRN / bill**, **our lots**, the **challans** (and other goods-out documents) each lot left on, the **tax invoices** made from them, and the **customers** it reached. The thicker a link, the more qty went along it.' },
      { steps: [
        'Open Stock › [Lot Flow Chart](/trace/flow). With nothing chosen it shows the last three months. Pick a **product** to see every vendor and lot that ever made it, or change the dates.',
        '**Hover** any box to light up its whole path, back to the vendors and forward to the customers. Everything else fades.',
        '**Click** a box for its details: dates, vendor series / heat no, QC results, qty received, sent, in store and rejected, the customer batch and trace code, and what it came from and went to. Every box has links to open the document, the vendor bill or the lot trace.',
        '**Centre the chart on this** redraws it around one invoice, challan, lot, vendor or customer: only the lots involved and everywhere those lots went. That answers "which other customers got goods from the same vendor lot?" in one look.',
        'From [Batch Trace](/trace), **See as flow chart** opens the chart centred on the invoice or lot you traced.',
      ] },
      { tip: 'Red links are rejected goods going back to a vendor. A dashed link from a challan straight to a customer is qty not invoiced yet. **Find in chart** highlights any lot, batch, invoice or party. Export to Excel lists every link with its qty. The chart names vendors, so keep printed copies in-house.' },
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
      { h: 'Scrap and write-offs' },
      { p: 'With reason **Scrap / damage** or **Lost at vendor**, the goods going out are valued at average cost and the books get a loss entry: Dr **Stock Written Off (Scrap / Loss)**, Cr Purchases - Goods. Your cost of goods sold stays the true cost, and the loss shows on its own line in the P&L. Example: scrap 20 kg of brass rod at ₹560 → ₹11,200 shown as Stock Written Off. A **Physical count difference** only corrects the quantity, with no separate loss line.' },
      { tip: 'To scrap rejected goods, use Quality Check › Rejected › Scrap (it makes this adjustment for you), or pick their lot from Rejected with the Lots button.' },
      { tip: 'Use reason **Opening stock** to enter what you hold on the day you start using the app. It is balanced against opening balances, not counted as profit.' },
    ],
  },

  {
    id: 'assembly',
    title: 'Make an item from parts (Assembly / Production)',
    category: 'Goods and stock',
    summary: 'Bill of materials on the item; an assembly entry uses up the parts and puts the finished item into stock at their cost.',
    routes: ['/docs/ASSEMBLY'],
    body: [
      { p: 'Use this when you put an item together yourself from parts or raw material in the store, for example a bench from 4 legs and 1 seat.' },
      { steps: [
        'Once per item: open it in [Items & Services](/items) and fill **Bill of materials** with each part and the quantity used to make **1** unit.',
        'Sidebar › Stock › **Assembly / Production** › New.',
        'On line 1 pick the item you made and the quantity. The parts fill in from the bill of materials, scaled to that quantity.',
        'Change a part\'s quantity if you used more or less, or add a line for anything extra. Lots for the parts are taken oldest first; click **change** to pick others.',
        'Post. The parts leave the store at their average cost and the finished item comes in at their total value divided by the quantity made.',
      ] },
      { p: 'Example: 4 legs at ₹50 and 1 seat at ₹200 per bench. Making 5 benches uses 20 legs and 5 seats (₹2,000), so each bench comes into stock at ₹400.' },
      { tip: 'Nothing is posted to the ledger: the value only moves from the parts to the finished item inside stock. If parts are short, posting is refused, just like a challan. Amend or cancel works as on any stock document: cancelling puts the parts back and takes the finished item out (only while it is still in the store).' },
    ],
  },
  {
    id: 'purchase-unit',
    title: 'Buy in one unit, stock and sell in another',
    category: 'Goods and stock',
    summary: 'Buy in Kg, keep and sell in Nos: set the purchase unit on the item.',
    routes: ['/items'],
    body: [
      { p: 'Some items are bought by weight but used or sold by count, for example bolts bought in Kg and sold in Nos.' },
      { steps: [
        'Open the item in [Items & Services](/items). Its **UOM** is the stock unit (Nos).',
        'Fill **Bought in** (Kg) and how many Nos make 1 Kg (say 50).',
        'On a Purchase Order, GRN or Purchase Bill, the UOM box for that item offers Kg and Nos. Enter 10 Kg at ₹100 per Kg.',
      ] },
      { p: 'The line keeps what you typed (10 Kg at ₹100) for printing and GST. Stock gets 500 Nos at ₹2 each, so the average cost and every sale stay in Nos. Choose Nos in the UOM box to enter that line in the stock unit instead.' },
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
        'Under **Paid to**, choose who got the money:',
        'Choose the GST type: **GST bill**, **RCM** (you pay the GST) or **No GST**. Turn **ITC** off if you cannot claim it.',
        'Choose how it was paid: from **bank**, **cash**, by the **owner**, or **Unpaid** (you pay it later with a Payment).',
        'Save & post.',
      ] },
      { list: [
        '**Vendor:** anyone in your Vendors list. Typing a new name offers **Add as casual seller**, which needs only the name.',
        '**Employee:** salary, a reimbursement or any payment to a staff member. Paid from the bank, it shows on their [Employee Money](/employees) statement as "paid direct" and does not change their balance. Left **Unpaid**, it is added to what you owe them, on their own account, not to Creditors.',
        '**Anyone else:** a shop, auto driver or tea stall you will not deal with again. Type just the name; no master is created. It must be paid now (bank or cash); to owe someone, add them as a vendor.',
      ] },
      { p: 'Then pick the expense head(s) and amounts.' },
      { p: '**Which vendors need full details?** In Masters, each vendor has a **Vendor type**: **Manufacturing partner** (makes or processes parts for you; keep GSTIN, addresses, contacts, bank), **Regular supplier** (GSTIN and billing address are enough) or **Casual seller** (name only). Filter the Vendors list by type.' },
      { tip: 'For stock items or a vendor bill with many lines, use a [Purchase Bill](help:purchase-bill) instead. An employee who paid from their own pocket: use [Employee Money](/employees) › Claim, or pick the Employee Advances & Claims account as **Paid from**.' },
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
    summary: 'Bring in the Kotak statement, post each line in one click, and keep bank and books in step.',
    routes: ['/banking'],
    tour: 'bank',
    body: [
      { steps: [
        'Download the statement from net banking as **PDF, Excel (.xlsx) or CSV**. Kotak, HDFC, ICICI, SBI and Axis layouts are read automatically.',
        'Open [Banking](/banking) › **Import statement**, pick the bank account and the file. A locked PDF asks for its password (Kotak e-statements are locked; the bank\'s email says what the password is).',
        'The preview says how many lines are in the file and how many are **already in the app** (from an earlier file or your Excel workbook). Those are skipped. Click **Import**.',
        'Go to **To do**. Each line shows what the app thinks it is: a receipt from a customer, a payment to a vendor, an expense, or a transfer.',
        'Click **Post** on a line. Check the window (type, party or ledger, GST for expenses, TDS) and click **Post**. The voucher is made and the line is done.',
        'If you already entered that receipt or payment by hand, click the **link** button instead and pick it. Nothing is entered twice.',
        'Use **Ignore** for reversals, failed transfers and duplicates. Ignored lines can be reopened later.',
        'When lines show a green suggestion, **Post N sure matches** posts them all at once.',
      ] },
      { h: 'What each kind of line becomes' },
      { list: [
        '**Receipt:** money in from a customer, or capital, a loan, a refund or interest (pick a ledger instead of a party). It settles the oldest open invoices first; anything extra stays as an advance.',
        '**Payment:** money out to a vendor, a loan, an advance or tax. Settles the oldest open bills first.',
        '**Expense:** rent, fuel, bank charges and so on. Pick the expense head, and the GST rate if the amount includes GST, with **Claim ITC** if you can claim it.',
        '**Director / owner put money in:** the director\'s own money. It becomes a loan from the director (or share capital if shares were allotted). Never a transfer. See [Director\'s money](help:director-money).',
        '**Transfer:** money moved between the company\'s own bank accounts or cash (a contra), such as cash withdrawn from the bank.',
        '**TDS:** if the customer paid after deducting TDS, enter the TDS. The bank gets the amount received and the invoice is settled in full.',
      ] },
      { h: 'Fixing mistakes' },
      { list: [
        'Linked to the wrong voucher? On **All lines**, click **Unlink** on that line. It goes back to To do; the voucher is not changed.',
        'Posted the wrong thing? On **All lines**, click **Change** on that line and post it the right way. The old voucher is cancelled and a new one is made from the same line.',
        'Imported the same statement twice, or overlapping dates? Safe: lines already in the app are recognised by date, amount and running balance, and skipped. The result lists what was skipped.',
        'Bank balance in the app doesn\'t match the bank? Open **Bank check** (see [Bank check](help:bank-check)).',
      ] },
      { tip: 'New bank account? Use **Add bank / cash account** at the top. For its opening balance, post a [Journal](/docs/JOURNAL): Dr the bank, Cr Opening Balance.' },
    ],
  },
  {
    id: 'bank-rules',
    title: 'Bank rules: teach the app your regular lines',
    category: 'Money and banking',
    summary: 'Rent, gas, salary and bank charges posted the same way every month, without typing.',
    routes: ['/banking'],
    tour: 'bank',
    body: [
      { p: 'A rule says what a statement line is when its narration contains some text. For example, a line containing **GUJARAT GAS** is an Expense under Power & Fuel, with 18% GST and ITC claimed.' },
      { steps: [
        'The easy way: when you post a line, tick **Remember**. The app fills in a short piece of the narration (it leaves out UTR numbers and dates). Shorten it if needed, then Post.',
        'Or open [Banking](/banking) › **Rules**, type the text under **Narration contains**, choose the direction (money in, out or any), **Post as**, the party or ledger and the GST rate, and click **Add rule**.',
        'Lines that match a rule show a green suggestion on To do, and are included in **Post N sure matches**.',
      ] },
      { list: [
        'Click the pencil on a rule to change it, or the bin to delete it. Lines already posted are not changed.',
        'A rule set to **Ignore** marks matching lines as ignored, for example your own sweep transfers.',
        'Advanced: write the text as **/pattern/** to use a regular expression.',
      ] },
      { tip: 'Keep the text short but specific: "GUJARAT GAS" is better than "GAS", which would also match "VEGAS TRADERS".' },
    ],
  },
  {
    id: 'claude-assistant',
    title: 'Claude assistant: monthly accounting with your approval',
    category: 'Everyday work',
    summary: 'Claude drafts bank entries, reads vendor bills and checks the month. Nothing is posted until you approve it.',
    routes: ['/assistant'],
    body: [
      { p: 'The assistant uses your own Claude API key. Claude only **drafts**. Each draft waits on the [Claude assistant](/assistant) screen until you approve, change or reject it.' },
      { h: 'Set it up once' },
      { steps: [
        'Sign in to the Claude Console (platform.claude.com), open **API keys** and create a key. Add some credit under Billing.',
        'In [Settings](/settings) › **Claude assistant**, paste the key and click **Save**, then **Test the key**.',
        'Optional: write **Notes for Claude**, such as who the director is and how you book salary or rent. Claude follows them every time.',
      ] },
      { h: 'Every month' },
      { steps: [
        'Import the bank statement on [Banking](/banking). Lines that a bank rule already covers are booked the usual way.',
        'On the assistant\'s **Bank lines** tab, click **Ask Claude to draft**. Claude reads up to 40 lines at a time, with your parties, open bills, ledgers and how you booked similar lines before.',
        'Check each draft. **Approve** posts it exactly as the Banking screen would. **Change** lets you fix the party, ledger, GST or TDS first, and tick **Remember** to make a bank rule. **Reject** leaves the line to do.',
        '**Approve N sure ones** posts every draft Claude marked high confidence in one go.',
        'On **Vendor bills**, upload bill PDFs or photos. Claude reads the vendor, bill number, lines and GST. **Make draft purchase bill** (or expense) creates an unposted draft with the bill attached. Open it, link the GRN if there is one, and post.',
        'On **Month-end**, pick the month. The checks show what is left: lines not booked, drafts not posted, bills without a copy, bank and books not agreeing. **Ask Claude to review the month** adds a to-do list and points out unusual figures.',
        'When everything is green, lock the month in [Settings](/settings).',
      ] },
      { list: [
        'Claude can be wrong. Always read the reason it gives. Low confidence and "Not sure" lines need your decision.',
        'The key is kept on this computer, outside the books file, so it never goes into backups. It can only be changed on this computer, not from a phone.',
        'Statement lines, bill images and party names are sent to Anthropic when you ask Claude. The Settings card shows how many requests you made this month and roughly what they cost.',
      ] },
    ],
  },
  {
    id: 'claude-chat',
    title: 'Ask Claude: the chat on every screen',
    category: 'Everyday work',
    summary: 'Ask questions about your books or the app, or tell Claude a task. Claude proposes drafts; you approve them.',
    routes: ['/', '/assistant'],
    body: [
      { p: 'Click **Ask Claude** at the top of any screen (or press **Ctrl+J**). A chat opens on the right and stays open while you move around the app. It uses the same API key as the [Claude assistant](help:claude-assistant).' },
      { h: 'What you can ask' },
      { list: [
        '**Your figures:** "Who owes us the most?", "What did we buy from Precious Enterprise this year?", "How much GST do we pay for November?". Claude looks the figures up in your books; it does not guess.',
        '**How to do something:** "How do I send material for job work?". Claude reads this manual and gives the steps with a button to open the screen.',
        '**Accounting and GST:** "What is ITC reversal under Rule 37?", "Why is my bank balance different from the statement?".',
        '**This screen:** open an invoice, bill or challan and ask "Explain this" or "What is the next step?". Claude knows which document you are looking at.',
      ] },
      { h: 'Tasks' },
      { steps: [
        'Type what you need, for example "Quote Varahi Brass 50 brass bushes at ₹120" or "Make the invoice for challan DC/26-27/0012" or "Add Shree Metals as a vendor, GSTIN …".',
        'Claude finds the customer, items and rates, and shows a card with the total. Nothing is saved yet.',
        'Click **Approve and save draft**. The draft is saved like any draft you make yourself. **Reject** throws the card away.',
        'Click **Open to check and post**, check the draft on the normal form, and post it yourself.',
      ] },
      { list: [
        'Claude can propose drafts (any document, or the next document from an existing one) and new customers or vendors. It cannot post, cancel, delete or change anything that is already saved.',
        'Approving goes through the same checks as the forms: your role, GST months already filed, numbering and stock rules all apply.',
        'Roles that cannot see profit reports cannot ask Claude for them either.',
        'Past chats are kept on this computer (the clock icon in the chat). Each question is sent to Anthropic with the figures Claude looks up; the Settings card shows the monthly cost.',
      ] },
      { tip: 'Be specific about who, what and when: "Varahi, 50 pcs B-12 at 120, delivery next Monday" gets a better draft than "make a quote".' },
    ],
  },
  {
    id: 'bank-reconciliation',
    title: 'Bank reconciliation (BRS)',
    category: 'Money and banking',
    summary: 'Prove that the books and the bank statement agree, and see what explains any difference.',
    routes: ['/banking'],
    tour: 'bank',
    body: [
      { steps: [
        'Import the statement up to the date you want to check, and clear the **To do** list.',
        'Open [Banking](/banking) › **Reconciliation** and set **As on**.',
        'Read the statement from the top: balance as per books, less deposits not yet credited, add payments not yet debited, add or less statement lines not yet in the books. The result is the bank balance it should be.',
        'Compare it with the **balance as per statement**. When they agree you see **Reconciled**.',
      ] },
      { list: [
        '**Deposits not yet credited** and **payments not yet presented** are vouchers in your books that the bank has not shown yet, for example a cheque issued but not cashed. When it clears, click **Mark cleared** and enter the date.',
        '**Statement lines not in books** are lines still on To do, or ignored. Post them, or check why they were ignored.',
        'An unexplained difference usually means a voucher with the wrong date or amount, or a line posted to the wrong bank account.',
      ] },
      { tip: 'Do this every month before filing GST, after the last statement of the month is imported.' },
    ],
  },
  {
    id: 'bank-check',
    title: 'Bank check: when the bank balance in the app is wrong',
    category: 'Money and banking',
    summary: 'Finds lines that are in the app twice, the day the books and the bank part ways, and cash below zero.',
    routes: ['/banking'],
    tour: 'bank',
    body: [
      { p: 'Open [Banking](/banking) › **Bank check**. It compares the bank book with the statement day by day and tells you, in plain words, what is wrong.' },
      { h: 'Lines that are in the app twice' },
      { p: 'If the same bank transaction was imported twice (for example once from your Excel workbook and again from a downloaded statement) and both copies were posted, the money is counted twice. Bank check lists each pair: the line kept, the copy, and why they are the same (same amount and the same bank balance, or same day and reference).' },
      { steps: [
        'Read the list. The kept line is the one imported first; its voucher stays.',
        'Click **Remove the copies**. A voucher posted from a copy is cancelled (its reversing entries stay in the audit trail) and the copied line is removed from the statement.',
        'Check the figures at the top again. The books and the bank should now agree.',
      ] },
      { h: 'Where they part ways' },
      { p: 'If a difference is left, Bank check shows the first day the books and the bank stopped agreeing, with that day\'s statement lines next to that day\'s vouchers. The cause is usually there: a wrong amount or date, or a voucher on the wrong bank.' },
      { h: 'Cash below zero' },
      { p: 'Cash can\'t be negative. It usually means the director\'s own money was booked as a transfer from a "Director\'s cash" account, or cash expenses were booked without saying where the cash came from. A transfer like that can be fixed with **Book as director loan**. See [Director\'s money](help:director-money).' },
      { tip: 'Take a backup from Settings before removing copies. The app also keeps a daily backup.' },
    ],
  },
  {
    id: 'quality-check',
    title: 'Quality check, rejections and stages of stock',
    category: 'Goods and stock',
    summary: 'Inspect goods before they enter the store; return, scrap or rework rejections; see stock by stage.',
    routes: ['/qc'],
    body: [
      { p: 'Turn inspection on in [Quality Check](/qc) under Stock. From then on, stock items on a GRN or a purchase bill go to **Under inspection** first. They count in your stock value but can\'t be sold or issued until QC accepts them.' },
      { list: [
        '**Accept / reject:** enter the accepted and rejected quantity for each lot. A rejection needs a reason; it goes on the debit note or return challan.',
        '**Rejected stock:** *Returned to vendor* takes it out of stock (raise a Debit Note if the bill is already entered, or bill only the accepted quantity); *Scrap* writes it off on a stock adjustment, booked as a loss at cost; *Accept after rework* moves it into the store.',
        '**Stages:** Under inspection (your WIP), Main store (raw material and finished goods, by item category), Rejected, At vendor (job work) and With others (returnable challans). All are your stock and all count in closing stock.',
      ] },
      { p: '**Registers vs money.** Material inward (GRN), outward challans and QC move **quantities**. The GRN keeps the PO rate only to value stock. GST and the amount payable come from the **purchase bill**, and on the sales side from the **tax invoice**. Inward and outward entries never post to the ledger, so nothing is counted twice when the bill or invoice comes.' },
    ],
  },
  {
    id: 'employee-money',
    title: 'Employee money: advances, vouchers and reimbursements',
    category: 'Money and banking',
    summary: 'Give advances, enter expense vouchers line by line, knock off vendor bills an employee paid, and keep each employee\'s account.',
    routes: ['/employees'],
    body: [
      { p: 'Open [Employee Money](/employees) under Money and add the people who spend or receive company money. Each employee has a running account: **holds company money** means an advance is not yet accounted for, and **company owes** means vouchers are not yet reimbursed.' },
      { list: [
        '**Non-GST spend, advance first:** *Give an advance* (bank to employee), then the employee hands in a voucher: *Expense voucher*, one line per expense head. Money not spent comes back with *Advance returned*.',
        '**Non-GST spend, employee paid first:** *Expense voucher*, then *Reimburse* when you pay them.',
        '**GST bill in the company\'s GSTIN:** small bills (fuel, courier) can go on the expense voucher with the GST rate; tick that the bills are in the company GSTIN to claim input credit.',
        '**GST purchase bill paid by the employee:** enter the vendor\'s bill in Purchases as usual, so the GST inward is in GSTR-2B matching. Then use *Employee paid a vendor bill*: the bill is knocked off and the amount moves to the employee\'s account, to be reimbursed or set against their advance.',
        '**From the bank statement:** in Banking › To do, choose *Paid to employee* or *Employee returned unused advance* and pick the employee.',
      ] },
      { p: '**Director or employee?** Only the people on the company\'s MCA record are directors (Settings › Company › Director(s)); their money goes on [Director\'s Money](/director). Family members who work in the business but are not directors are **employees**: add them here, and their reimbursements, trip money and advances go on their own account.' },
      { p: '**Money an employee lends the company:** use **Employee lends money** (and **Repay their loan** later). It goes to **Loans from Employees** in their name, a liability, kept apart from advances and claims. If such money was booked as share capital or elsewhere (Excel did this), open the employee, use **Money received from this person**, tick those receipts and click **Book as loan**; the old vouchers are cancelled and re-posted from the same bank lines.' },
      { p: '**Past bank payments:** reimbursements already booked as expenses from the bank (for example "SENT TO AKASH/RAJKOT TRIP") can be tagged to the person in one go. Open the employee, use **Past bank payments to this person**, type how the bank writes the name, check the list and click **Link**. They then show on the statement as "paid direct". In Banking, pick the employee in **Paid to** and tick **Learn** so new lines are tagged by themselves.' },
      { tip: 'Attach the voucher or bill scan to the document (open it from the account list) so every rupee has its paper.' },
    ],
  },
  {
    id: 'knock-off',
    title: 'Knock-off: set payments against invoices and bills',
    category: 'Money and banking',
    summary: 'Match every receipt, payment, credit note and debit note to the invoice or bill it settles, so no payment is lost.',
    routes: ['/knock-off'],
    body: [
      { p: 'Open [Knock-off](/knock-off) under Money. The **Sales** tab lists customers, and the **Purchases** tab lists vendors. Each party shows its open invoices or bills and the money not yet set against them.' },
      { list: [
        'Pick a party, then one line on each side: the receipt / payment / note on the left, the invoice or bill on the right. The amount fills in. Change it for a part payment, then press **Knock off**.',
        '**Oldest first** sets all free money of the party against its oldest bills. A credit or debit note raised against a bill goes to that bill first.',
        'Every knock-off can be undone from **Already knocked off**. Nothing in the ledger changes, only the link between the voucher and the bill.',
      ] },
      { p: '**Don\'t miss these** lists what needs action: vendor payments with no purchase bill (ask for the GST bill, or the input credit is lost), receipts larger than the open invoices (a missing invoice, or an advance), and bank lines still in To do.' },
      { tip: 'Two parties that are the same firm? In Masters, use the merge button on the duplicate so its bills and payments come together.' },
    ],
  },
  {
    id: 'director-money',
    title: "Director's money: loan, capital and expenses they pay",
    category: 'Money and banking',
    summary: 'The director\'s own money is a loan to the company (or share capital), never company cash.',
    routes: ['/director'],
    tour: 'director',
    body: [
      { p: 'The company and the director are two different persons in the books. When the director gives the company money, the company owes it back: that is the **Director Loan Account**, a liability shown under Loans. Open [Director\'s Money](/director) to see the balance and record the everyday cases.' },
      { list: [
        '**Director put money in** (bank or cash): Bank Dr, Director Loan Account Cr. If the deposit is on the bank statement, post it from [Banking](/banking) and choose **Director / owner put money in**, so the line is ticked off too.',
        '**Director paid a company expense** from their own pocket or card: Expense Dr, Director Loan Account Cr. GST input can be claimed if the bill is in the company\'s GSTIN.',
        '**Company paid the director back:** Director Loan Account Dr, Bank Cr.',
        '**Loan turned into shares** after the board allots shares and PAS-3 is filed: Director Loan Account Dr, Share Capital Cr.',
      ] },
      { warn: 'Don\'t open a "Director\'s cash" account and book the director\'s money as a transfer from it. The company never had that cash, so the account goes negative. Already done it? Open [Banking](/banking) › Bank check and click **Book as director loan**.' },
      { list: [
        'Loan or capital? In a private limited company, money is share capital only once shares are allotted. Until then it is a loan.',
        'A private company may take loans from its directors. The director should give a written declaration that the money is the director\'s own and not borrowed. Ask your CA about interest and TDS if interest is paid.',
        'Cash in hand below zero because cash expenses were paid by the director? Record the total as **Director put money in** into Cash in Hand.',
      ] },
    ],
  },
  {
    id: 'cash-bank-book',
    title: 'Cash book and bank book',
    category: 'Money and banking',
    summary: 'Every entry in one bank, cash or other ledger, with a running balance.',
    routes: ['/books'],
    tour: 'books',
    body: [
      { steps: [
        'Open [Cash and bank book](/books). Click a bank or cash button at the top; each shows its balance in your books.',
        'For any other ledger (an expense head, GST, a loan, a party), pick it under **Other ledger**.',
        'Set **From** and **To**. The book starts with the opening balance on the From date and ends with the closing balance.',
        'Click a voucher number to open it. **Print / PDF** prints the book for those dates.',
      ] },
      { list: [
        'For a bank or cash account the columns are **Receipts** and **Payments**; for other ledgers, **Debit** and **Credit**.',
        'A balance in red means the account has gone negative. For cash, that usually means an expense was entered as paid in cash with no cash withdrawal before it.',
        'A party’s statement for sending to them is in [Reports](/reports) › **Party ledger**: pick the party, then print the statement.',
      ] },
    ],
  },
  {
    id: 'gst-returns',
    title: 'GSTR-1 and GSTR-3B',
    category: 'Money and banking',
    summary: 'Figures for your monthly returns, table by table, worked out from posted documents.',
    routes: ['/gst-returns'],
    tour: 'gst',
    body: [
      { p: '[GST Returns](/gst-returns) opens on last month. Pick another month at the top right. Only **posted** documents count; drafts and cancelled documents do not.' },
      { h: 'GSTR-1 (your sales)' },
      { list: [
        '**B2B (4A):** invoices to registered buyers, one row per invoice and rate.',
        '**B2CL (5):** inter-state invoices to unregistered buyers above ₹1 lakh.',
        '**B2CS (7):** all other sales to unregistered buyers, grouped by state and rate.',
        '**Exports (6A)**, and **CDNR / CDNUR (9B):** credit notes to registered and unregistered buyers.',
        '**HSN (12):** quantity and value by HSN code. **Nil / exempt / non-GST (8)** and **Documents issued (13)** are shown below.',
        'Click a table to see its rows. **CSV** downloads that table, to check against the portal.',
        '**Download GSTR-1 JSON** makes the file the portal takes directly (Returns Dashboard › GSTR-1 › Prepare offline › Upload). Fix anything listed under **Fix these before uploading** first: missing HSN codes, a wrong buyer GSTIN, or an export with no LUT.',
        'An invoice where every line is 0% goes only to table 8 (nil rated), not to B2B or B2CS.',
      ] },
      { h: 'GSTR-3B (summary and tax to pay)' },
      { list: [
        '**3.1:** outward taxable supplies, exports, nil and exempt, and purchases under reverse charge (3.1(d)).',
        '**4:** eligible ITC. Reverse-charge tax you paid is claimed back in 4A(3). Vendor debit notes reduce 4A(5). ITC you cannot claim is shown in 4B.',
        '**6.1:** how the credit pays the tax, in the order the law sets, and what is left to pay in cash. Reverse-charge tax is always paid in cash.',
        'The cards at the top give the cash to pay, the reverse-charge part and the credit carried forward to next month.',
        '**4(B)(2)** reverses ITC on vendor bills still unpaid 180 days after the bill date (Rule 37). When you pay later, the ITC comes back in **4(A)(5)**; enter the same figure in **4(D)(1)**. The **ITC at risk** tab lists these bills.',
        '**Book the GST payment** makes two drafts: a journal that uses your ITC against the tax, and a payment from the bank for the cash part. Check both and post them after paying the PMT-06 challan.',
      ] },
      { h: 'Mark a return filed' },
      { p: 'After filing on the portal, click **Mark GSTR-1 filed** (or 3B) and type the date and ARN. From then on, sales invoices and credit notes of that month cannot be posted, amended or cancelled; once 3B is filed, purchase bills, debit notes and expenses with GST are locked too. Other months stay open. **Reopen** undoes it if you really must change something, and the change then has to be corrected on the portal as well.' },
      { warn: 'These figures are a working copy. Check them against the portal before filing.' },
      { tip: 'See [File GST each month](help:gst-monthly) for the order to do things in.' },
    ],
  },
  {
    id: 'gst-monthly',
    title: 'File GST each month: step by step',
    category: 'Money and banking',
    summary: 'The order that keeps GSTR-1, 2B and 3B right the first time.',
    routes: ['/gst-returns'],
    tour: 'gst',
    body: [
      { steps: [
        'Post every sales invoice, credit note, purchase bill and debit note for the month. Check that no draft is left in the lists.',
        'Import the bank statement and clear **To do** in [Banking](/banking), so expenses with GST are in the books.',
        'Clear the red items in **Checks** (top bar): missing GSTINs, HSN codes or place of supply make the return wrong.',
        'Open [GST Returns](/gst-returns) › **GSTR-1**. Check the totals against your sales register, fix anything in the yellow box, click **Download GSTR-1 JSON** and upload it on the portal. File GSTR-1, then click **Mark GSTR-1 filed**.',
        'Download GSTR-2B from the portal and match it in [GSTR-2B Matching](/gst/2b). Follow up vendors whose bills are missing.',
        'Look at **ITC at risk (180 days)** and pay vendors before their bills cross 180 days, where you can.',
        'Open **GSTR-3B**. Enter 3.1, 4 and 6.1 on the portal, pay the cash amount, and file. Click **Mark GSTR-3B filed**.',
        'Under **Book the GST payment**, make the drafts, then check and post the journal and the payment.',
      ] },
      { tip: 'Monthly filers file GSTR-1 by the 11th and GSTR-3B by the 20th of the next month. If you are in the quarterly (QRMP) scheme, the dates differ: check the portal.' },
    ],
  },
  {
    id: 'itc-180-days',
    title: 'ITC on bills unpaid for 180 days',
    category: 'Money and banking',
    summary: 'Pay vendors within 180 days of the bill date, or the ITC has to be reversed.',
    routes: ['/gst-returns'],
    body: [
      { p: 'GST law (section 16(2) and Rule 37) lets you keep the ITC on a vendor bill only if you pay the vendor within **180 days of the bill date**. If part of the bill is still unpaid on day 181, the ITC on that unpaid part is reversed in that month\'s GSTR-3B, with interest at 18% a year. When you pay later, you claim it back.' },
      { list: [
        'The **ITC at risk** tab on [GST Returns](/gst-returns) lists vendor bills that are 150 days or more unpaid, with the last day to pay.',
        'The Checks button at the top shows how many bills are over 180 days (red) and how many cross it within a month.',
        'GSTR-3B puts the reversal in 4(B)(2) of the month the 180 days run out, and the claim-back in 4(A)(5) of the month you pay. You do not need to enter anything.',
        'Unpaid means what is left after payments set against the bill, then advances and on-account payments against the vendor\'s oldest bills, the same as Ageing.',
      ] },
      { tip: 'Bills from vendors you pay through a running account (on-account payments) are settled oldest first. Use [Knock-off](/knock-off) if a payment was meant for a particular bill.' },
    ],
  },
  {
    id: 'tds-register',
    title: 'TDS register: what you deducted and what customers deducted',
    category: 'Money and banking',
    summary: 'TDS by section and quarter for Form 26Q, the monthly deposit with late months, and Form 16A follow-up for TDS your customers cut.',
    routes: ['/tds'],
    body: [
      { p: '**TDS** (tax deducted at source) works two ways. When you pay a contractor, consultant or landlord you often keep back a small part of the bill as TDS and pay it to the government for them. When a big customer pays you, they may do the same and send you less. [TDS Register](/tds) shows both, worked out from **posted** receipts, payments and journals.' },
      { h: 'Entering TDS' },
      { list: [
        'On a [Payment](/docs/PAYMENT) or [Receipt](/docs/RECEIPT), type the TDS amount and pick the **TDS section** (194C for contractors and job work, 194J for professional or technical fees, 194I for rent, 194H for commission and so on). The hint shows the usual rate; **Work out** fills the amount from the voucher total.',
        'The bank amount is the bill less TDS. The bill is still settled in full.',
        'If you book the bill and the TDS by [Journal](/docs/JOURNAL) (Dr expense, Cr party, Cr TDS Payable), pick the section on the journal too.',
        'Paying the TDS to the government (challan 281): make a [Payment](/docs/PAYMENT) with the ledger **TDS Payable**. That is what the register counts as deposited.',
        'In [Banking](/banking), the TDS field on a statement line has a section box beside it.',
      ] },
      { h: 'Tab: TDS we deducted' },
      { list: [
        'Cards at the top: TDS deducted in the period, deposited, still to deposit, and months paid late.',
        '**By section and quarter:** the totals you report in Form 26Q.',
        '**Month by month:** deposits pay the oldest TDS first. A month is marked **Late** when its TDS was not fully deposited by the due date.',
        '**Details:** every deduction with party, PAN, section, amount paid, TDS, rate and the due date. Click a voucher to open it. **CSV** downloads the list for your accountant or the return utility.',
      ] },
      { h: 'Tab: TDS deducted by customers' },
      { list: [
        'One line per customer per quarter, then every receipt where the customer kept back TDS.',
        'When the customer sends Form 16A, type the certificate number and date on that receipt and press **Save**. Receipts without a certificate show **16A pending**, so you know whom to chase.',
        'Before you file your income tax return, check **Form 26AS / AIS** on the income tax portal: every rupee here should appear there against your PAN. If it does not, the customer has not filed or deposited it; ask them to correct their return.',
      ] },
      { h: 'Tab: Problems' },
      { p: 'Vouchers with no section, and parties with no PAN (the PAN is taken from the GSTIN when the PAN box is empty). Fix these before filing 26Q, or the return will have errors.' },
      { h: 'Due dates' },
      { list: [
        '**Deposit TDS by the 7th of the next month.** TDS deducted in March can be deposited by **30 April**.',
        '**Form 26Q** (quarterly return): Q1 Apr-Jun by **31 July**, Q2 Jul-Sep by **31 October**, Q3 Oct-Dec by **31 January**, Q4 Jan-Mar by **31 May**.',
        '**Form 16A** to the parties you deducted from: within **15 days** of the 26Q due date, downloaded from TRACES.',
      ] },
      { warn: 'Late deposit costs interest (1.5% a month) and a late 26Q costs a fee per day. The register helps you keep track, but check the figures and rates with your accountant before filing.' },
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
    title: 'In progress, posting, amending and cancelling',
    category: 'Everyday work',
    summary: 'Save any form half filled as "In progress", finish it later, then post or save it for real.',
    routes: ['/docs', '/parties', '/customers', '/vendors', '/items', '/accounts', '/fixed-assets', '/employees'],
    body: [
      { p: 'You never have to finish a form in one go, or throw it away. Every entry form can be saved half filled as **In progress** and finished later. Nothing in progress reaches your books, GST returns or stock.' },
      { h: 'Invoices, bills, challans, orders and vouchers' },
      { list: [
        '**Save as in progress (Ctrl+S):** keeps what you typed, even with no party, no quantity or no amount yet. The status shows **In progress**. It is not in the books.',
        '**Save & post (Ctrl+Enter):** this is the submit. It checks the form is complete (party, items, quantities, amounts) and writes the accounting, GST and stock entries.',
        '**Amend:** reopens a posted document so you can correct it. Its entries are removed until you post again.',
        '**Cancel:** keeps the document but reverses its entries, with your reason recorded.',
        '**Delete:** only for documents still in progress.',
      ] },
      { h: 'Customers, vendors, items, ledger heads, assets and employees' },
      { list: [
        '**Save as in progress:** keeps the form exactly as typed, even with the name or code missing. It shows in an amber **In progress** box at the top of the list.',
        '**Continue:** opens it again where you left off. Fill in what is missing and press **Save** to add it to your masters. The in-progress copy is then removed.',
        'Closing a form or leaving the screen with unsaved changes also offers **Save as in progress**.',
        'A data entry user can keep a new customer or item in progress; an accountant or the owner then checks it and saves it.',
      ] },
      { tip: 'The Home page lists everything in progress, forms and documents, so nothing half done is forgotten.' },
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
        '**Documents in progress (not posted):** open each and post or delete it.',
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
      { p: '**PDF:** the **PDF** button at the top of Reports, Registers, Stock, GST returns, Knock-off and the other report screens opens what you see as a printable page with your company logo, name and GSTIN at the top. Save it as PDF from there (in the desktop app it also goes into the archive folder under Reports). Wide reports print landscape.' },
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
      { p: '**Excel:** every tab has an **Export to Excel** button that saves the report as a real .xlsx workbook. See [Export reports to Excel](help:excel-export).' },
      { tip: 'Starting fresh? Enter go-live stock as a [Stock Adjustment](help:stock-adjustment) with reason **Opening stock**. It is balanced against opening balances, not counted as profit.' },
    ],
  },
  {
    id: 'excel-export',
    title: 'Export reports to Excel',
    category: 'Reports and printing',
    summary: 'Download any report as a real Excel workbook (.xlsx) with rupee figures you can add up.',
    body: [
      { p: 'Every report has an **Export to Excel** button: each tab of Reports (Profit & Loss, Balance Sheet, Cash Flow, both ageings, Trial Balance, Party balances, Party ledger), Purchase Registers, Stock summary, GST returns (GSTR-1 and GSTR-3B), the Cash & Bank Book, the Day Book and the Change Log.' },
      { list: [
        'The workbook has your company name, the report name and the period at the top.',
        'Amounts are numbers in rupees in the Indian format (1,23,456.78), so SUM and filters work. Negative figures show in red.',
        'Dates are real Excel dates. The heading row is bold and stays in place while you scroll.',
        'Some reports give more than one sheet: ageing has a sheet by party and one by bill; GSTR-1 has a summary and one sheet per table; the Day Book has the vouchers and their ledger lines.',
      ] },
      { p: 'The export follows what is on screen: the same dates, filters and search. The older **Export CSV** buttons are still there.' },
      { tip: 'In a Dr/Cr column (Trial Balance, ledgers) a positive figure is a debit and a negative figure is a credit.' },
    ],
  },
  {
    id: 'day-book',
    title: 'Day Book',
    category: 'Reports and printing',
    summary: 'Every posted voucher in a period, in date order, with its debit and credit lines.',
    routes: ['/daybook'],
    body: [
      { p: 'Reports › **Day Book** lists every posted voucher between two dates in date order: invoices, bills, receipts, payments, expenses, contra, journals, credit and debit notes and stock entries that touch the ledger.' },
      { steps: [
        'Set the from and to dates at the top. It opens on the current month.',
        'Pick a voucher type to see only that type, or leave **All voucher types**.',
        'Click a row to see its ledger lines (debits first, then "To" the credits). **Expand all** opens every voucher.',
        'Click the voucher number to open the document.',
      ] },
      { p: 'The total row adds every debit and every credit in the list. They are always equal; "NOT balanced" means a one-sided entry worth checking in the Trial Balance.' },
      { list: [
        '**Show cancelled** adds cancelled vouchers with their reversing lines, which net to nil.',
        'Orders, quotations and challans are not shown: they make no ledger entries.',
        '**Export to Excel** gives the vouchers and, on a second sheet, every ledger line.',
      ] },
    ],
  },
  {
    id: 'change-log',
    title: 'Change log and document history',
    category: 'Everyday work',
    summary: 'See who changed what and when: every save, post, cancel, edit and delete.',
    routes: ['/changelog'],
    body: [
      { p: 'Settings › **Change Log** lists every change recorded in the books, newest first, 50 to a page. Each line says what happened in plain words, for example "Posted Tax Invoice SI/25-26/0012" or "Changed customer Varahi Brass: mobile, credit_days", and who did it.' },
      { steps: [
        'Narrow the list with the dates, **Action** (created, posted, changed, cancelled…), **Record** (documents, customers, items, settings…) and **User**.',
        'Type in **Search** to find a document number, a party name or a field.',
        'Click a line to open the details on the right. For an edited customer, vendor, item or account it shows each changed field as **Was** and **Now**.',
        'Click **Open** to go to the record. Use **Newer** and **Older** to page.',
      ] },
      { h: 'History on each document' },
      { p: 'Every saved document has a **History** panel at the bottom: when it was created, posted, amended or cancelled, and by whom. Click a line to see what was recorded.' },
      { tip: 'The user column shows the person signed in when a change was made. Changes from before users were recorded show "not recorded".' },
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
  {
    id: 'send-documents',
    title: 'Send an invoice by email or WhatsApp',
    category: 'Reports and printing',
    summary: 'The Send button on posted invoices, quotations, proformas, challans, notes and POs.',
    body: [
      { p: 'Every posted document with a party (tax invoice, quotation, proforma, challan, credit or debit note, purchase order) has a **Send** button at the top. The app saves the PDF first, then sends it.' },
      { steps: [
        'Open the posted document and click **Send**.',
        'Choose **Email** or **WhatsApp**. Pick the party or one of its contacts, or type an address or mobile number.',
        'Check the subject and message (you can change them), then click the button at the bottom.',
      ] },
      { h: 'Email' },
      { list: [
        'If a mail account is set up in [Settings](/settings) (mail server, port, user and app password), the app sends the email itself with the PDF attached.',
        'Without a mail account, your own mail program opens with the subject and message filled in, and the PDF\'s folder opens next to it. Drag the PDF into the email and press send there.',
        '**Two mailboxes:** customer documents go out from the sales mailbox (sales@) and vendor documents (POs, debit notes, job-work challans) from the vendor mailbox (vendors@), each with its own app password in Settings › Email account.',
        '**CC:** the CC box is filled in from Settings (for example Payal on customer mails, Deval and Payal on vendor mails). Change or clear it for one email on the Send window.',
        '**Open in mail app** fills a new mail in your own mail program instead (for example the Zoho Mail desktop app, when it is your default mail app in Windows), with To, CC, subject and message. Attach the PDF from the folder that opens.',
      ] },
      { h: 'WhatsApp' },
      { p: 'WhatsApp opens the chat with the message typed. WhatsApp links cannot carry files, so the PDF\'s folder opens too: drag the PDF into the chat, then press send in WhatsApp. A 10-digit mobile gets +91 added for you.' },
      { h: 'After sending' },
      { p: 'The document shows each send, for example "Sent by email to accounts@customer.com on 14 Dec 2026". A failed email shows the reason.' },
      { tip: 'Change the standard subject and messages in Settings under "Messages for Send by email / WhatsApp". Placeholders: {doc_no}, {date}, {amount}, {party}, {company}, {doc_type}.' },
      { warn: 'Use an app password, not your normal password: Zoho Accounts › Security › App Passwords (Gmail: Google Account › Security › App passwords). Settings › Email account › **Fill in Zoho Mail (India)** fills the Zoho servers. The password stays on this PC and is never shown again.' },
    ],
  },

  // ───────────── Coming soon ─────────────
  {
    id: 'fixed-assets',
    title: 'Fixed assets and depreciation',
    category: 'Reports and printing',
    summary: 'See every fixed asset with its block, work out depreciation for a year and post it as one journal.',
    routes: ['/fixed-assets'],
    body: [
      { p: '[Fixed assets](/fixed-assets) lists assets bought on purchase bills booked to a Fixed Assets ledger, plus **opening assets** you had before these books.' },
      { steps: [
        'Check each asset\'s block (Plant & machinery 15%, Computers 40%, Furniture 10%, Vehicles 15%, Building 10%). Click **Edit** to change it or the put-to-use date.',
        'Add older assets with **Opening asset**: cost, date put to use, the depreciation charged so far and the date that figure is up to.',
        'Pick the year and the basis: **WDV** (Income-tax rates) or **SLM** (Companies Act useful life; assets without a life use WDV).',
        'Click **Post depreciation for FY**. One journal is posted on the last day of the year: Dr Depreciation, Cr Accumulated Depreciation.',
      ] },
      { list: [
        'An asset used for less than 180 days in the year it was bought gets half the WDV rate that year.',
        'Accumulated Depreciation sits under Fixed Assets, so the asset ledgers stay at cost and the balance sheet shows the net.',
        'A year can be posted once. To redo it, cancel that journal from Money › Journals and post again.',
      ] },
    ],
  },
  {
    id: 'reminders',
    title: 'Reminders: what needs doing this week',
    category: 'Everyday work',
    summary: 'Overdue customers, bills to pay, goods to come back, quotations, GST and TDS dates, and your own notes.',
    routes: ['/reminders'],
    body: [
      { p: 'The [Reminders](/reminders) screen collects everything that needs attention, most urgent first. The top few also show on the Home page.' },
      { h: 'What it reminds you about' },
      { list: [
        '**Customers overdue:** invoices past their due date. The due date is the invoice date plus the customer\'s payment terms.',
        '**Bills to pay:** vendor bills due within the next 7 days, or already past due.',
        '**Returnables:** challans whose goods were due back and have not returned.',
        '**Quotations:** quotations that run out within 7 days (or ran out in the last two weeks) and have not turned into an order or invoice. The validity on the quotation is read as a date or as "15 days"; with none, 30 days.',
        '**GST:** GSTR-1 by the 11th and GSTR-3B by the 20th of the next month (13th and 22nd after the quarter for quarterly filers: choose Quarterly under Settings › Control rules).',
        '**TDS:** TDS deducted in a month is to be paid by the 7th of the next month (30 April for March).',
        '**Your own reminders:** a note, a date and whether it repeats every month or year.',
      ] },
      { h: 'Acting on a reminder' },
      { steps: [
        'Click the reminder to open the document or screen it is about.',
        'Click **Done** when it is handled. A repeating reminder moves on to its next date.',
        'Or **snooze** it till tomorrow or for a week.',
      ] },
      { h: 'Payment reminder to a customer' },
      { p: 'On an overdue customer, click **Payment reminder**. The app drafts a polite message listing the overdue invoices and the total. Edit it if you like, then **Copy** it, **Open in email** (uses the customer\'s email) or **WhatsApp** (uses their mobile). Nothing is sent by the app itself.' },
      { tip: 'A reminder the books raise comes back by itself when something changes, for example when another invoice of the same customer falls overdue.' },
    ],
  },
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
