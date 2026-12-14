import schema from '../../server/src/db/schema.sql?raw';
const none = () => {
  throw new Error('Files on disk are not available in the practice app');
};
export function readFileSync(p: string) {
  if (String(p).endsWith('schema.sql')) return schema;
  if (String(p).endsWith('package.json')) return JSON.stringify({ version: 'practice' });
  return none();
}
export const existsSync = () => false;
export const mkdirSync = () => undefined;
export const readdirSync = () => [];
export const unlinkSync = () => undefined;
export const appendFileSync = () => undefined;
export const writeFileSync = () => undefined;
export const copyFileSync = none;
export const renameSync = none;
export const cpSync = none;
export const statSync = () => ({ size: 0, mtime: new Date(), mtimeMs: 0, isDirectory: () => false, isFile: () => false });
export const createReadStream = none;
export default { readFileSync, existsSync, mkdirSync, readdirSync, unlinkSync, appendFileSync, writeFileSync, copyFileSync, renameSync, cpSync, statSync, createReadStream };
