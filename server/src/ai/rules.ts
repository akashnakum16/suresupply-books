// The bookkeeping rules every Claude task follows (bank lines, bills, GST files, chat). They come from the
// monthly accounts and GST SOP, written after reconciling the FY 26-27 Excel against GSTR-2B and Kotak:
// each rule stops a mistake that was actually found there.
import type { DB } from '../db/index.js';
import { getSettings } from '../db/index.js';

export function bookkeepingRules(db: DB): string {
  const s = getSettings(db);
  const gstin = s.gstin?.trim() ? ` (${s.gstin.trim().toUpperCase()})` : '';
  return `Bookkeeping rules of this company (always follow them):
1. One bill, one entry. A vendor bill is a purchase bill. Its bank payment is a payment against that bill, never a second expense.
2. Bill number, date and GSTIN exactly as printed on the bill. Not the PO number, not the payment date, not the bank reference. The month of the bill date is the GST month.
3. The entry's total must equal the bill's total to the rupee. Any round-off goes on its own line.
4. Claim ITC only with a GST bill in our own GSTIN${gstin}. Card and UPI payments to AWS, LinkedIn, Zoho, Gujarat Gas, fuel pumps and hotels have no ITC unless the bill shows our GSTIN and it later appears in GSTR-2B. Never claim ITC that is not in GSTR-2B.
5. Every bank line gets a real party. Never use the UPI text as the party name. If the payee is a vendor with a GST bill, the bill is entered first.
6. Owner money is never sales and never share capital. Money from the director goes to the director's loan account. Money from an employee (including family members who work here) goes to that employee's account.
7. Customer refunds are refunds: money paid back to a customer goes against that customer, not Miscellaneous.
8. Paid by someone else = expense paid by that person: book the bill and credit that person's account; repay them later from the bank against that account.
9. Advances first, bill later. A payment before the bill is an advance to that vendor; when the bill arrives, the advance is knocked off against it.
10. Do not edit a filed month. After GSTR-3B is filed the month is locked; a mistake found later is fixed in the current month (credit note, debit note or journal) and told to the CA.`;
}
