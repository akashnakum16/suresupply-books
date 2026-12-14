// The practice copy can't send email: the Send window still works, but SMTP sending says so.
export function createTransport(): never {
  throw new Error('The practice copy cannot send email. In the real app this sends through your mail account.');
}
export default { createTransport };
