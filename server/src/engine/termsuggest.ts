// Ready one-line terms (at most 14 words each) to pick from on every document's terms box and in Settings.
// Grouped Commercial / Technical so a click drops the line into the matching group. Every line can be edited after.

export type SuggestionSet = Record<'Commercial' | 'Technical', string[]>;

export const TERM_SUGGESTIONS: Record<string, SuggestionSet> = {
  QUOTATION: {
    Commercial: [
      'Prices are ex-works; GST extra as applicable at the time of supply.',
      'This quotation is valid for 30 days from its date.',
      'Payment: within 30 days from the invoice date.',
      'Delivery: 3 to 4 weeks from receipt of your confirmed PO.',
      'Freight, packing and insurance are extra at actuals unless stated.',
      'Rates are for the quoted quantity; other quantities may change the rate.',
      'Raw material price changes above 5% before your PO will be passed on.',
      'One-time tooling or fixture cost charged extra, where mentioned.',
      'Minimum order quantity as stated against each item.',
      'Please quote our quotation number on your purchase order.',
    ],
    Technical: [
      'Material and dimensions as per your drawing and the revision quoted.',
      'A drawing revision after this quotation may change price and delivery.',
      'Material test certificate (MTC) supplied with each lot.',
      'Dimensional inspection report supplied with each lot.',
      'Untoleranced dimensions as per IS 2102 medium class.',
      'Surface finish, plating or heat treatment only where the drawing says so.',
      'Sample approval before bulk production, if you need it.',
      'Standard packing suitable for road transport; special packing charged extra.',
    ],
  },
  PROFORMA: {
    Commercial: [
      '100% advance payment against this proforma invoice before dispatch.',
      'Goods dispatched within 7 working days of receiving full payment.',
      'This proforma invoice is valid for 15 days from its date.',
      'The tax invoice will be issued at the time of dispatch.',
      'Please quote this proforma number while making the payment.',
      'Bank charges, if any, are to the buyer\'s account.',
      'Prices are ex-works; freight and insurance extra at actuals.',
    ],
    Technical: [
      'Material as per the agreed specification and drawing revision.',
      'Test certificate and inspection report sent with the goods.',
      'Standard packing suitable for road transport; special packing charged extra.',
    ],
  },
  SALES_ORDER: {
    Commercial: [
      'Payment: 45 days from receipt of material and a correct invoice.',
      'Prices are firm till this order is completely supplied.',
      'Delivery as per the PO schedule; part deliveries allowed.',
      'Quote the PO number and line item on every invoice and challan.',
      'Freight: door delivery at the supplier\'s cost.',
      'Late delivery penalty as per the PO conditions.',
    ],
    Technical: [
      'Material as per the drawing number and revision in the PO.',
      'MTC and inspection report required with every dispatch.',
      'Material is subject to the customer\'s incoming inspection.',
      'Rejected material to be replaced free of cost.',
    ],
  },
  SALES_INVOICE: {
    Commercial: [
      'Payment due within 30 days from the invoice date.',
      'Interest at 18% per annum on payments after the due date.',
      'Please quote the invoice number with your payment.',
      'Goods once sold will not be taken back or exchanged.',
      'Our responsibility ends once the goods leave our premises.',
      'Any difference in this invoice must be reported within 7 days.',
      'Subject to Jamnagar jurisdiction only.',
    ],
    Technical: [
      'Supplied as per your PO, drawing and the agreed specification.',
      'Test certificate and inspection report sent with the goods.',
      'Quality complaints must be reported within 7 days of receipt.',
      'Shortage or transit damage must be noted on the LR copy.',
      'Warranty, if any, as per the agreed quotation or PO.',
    ],
  },
  PURCHASE_ORDER: {
    Commercial: [
      'Prices are firm till this order is completely supplied.',
      'Payment: 30 days from receipt of material and a correct invoice.',
      'Quote our PO number on your invoice and delivery challan.',
      'Deliver as per schedule; tell us in advance about any delay.',
      'Freight: door delivery at your cost unless agreed otherwise.',
      'Your invoice must show the correct GSTIN, HSN and tax rates.',
      'File your GSTR-1 on time so we get the input credit.',
      'We may cancel the unsupplied quantity if delivery is late.',
    ],
    Technical: [
      'Material must match the drawing, specification and revision in this order.',
      'Send the material test certificate (MTC) with each lot.',
      'Send the dimensional inspection report with each lot.',
      'Material accepted only after our incoming inspection.',
      'Rejected material will be returned at your cost.',
      'Any deviation needs our written approval before dispatch.',
      'Pack properly to avoid rust and transit damage.',
    ],
  },
  VENDOR_QUOTATION: {
    Commercial: [
      'Prices are ex-works; GST and freight extra.',
      'Quotation valid for 30 days from its date.',
      'Payment: 30 days credit from the invoice date.',
      'Delivery: 2 weeks from receipt of the PO.',
      'Packing and forwarding charged extra at actuals.',
    ],
    Technical: [
      'Material as per our drawing and specification.',
      'MTC supplied with each lot.',
      'Inspection report supplied with each lot.',
    ],
  },
};

/** Words in a line, as a person would count them. */
export const wordCount = (s: string) => s.trim().split(/\s+/).filter(Boolean).length;
