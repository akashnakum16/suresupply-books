/** The practice app never sends email. */
const transport = { sendMail: async () => { throw new Error('Email is not sent from the practice app.'); }, verify: async () => { throw new Error('Email is not sent from the practice app.'); } };
export const createTransport = () => transport;
export default { createTransport };
