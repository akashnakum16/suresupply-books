const norm = (s: string) => s.replace(/\\/g, '/');
export const sep = '/';
export function join(...p: string[]) {
  return norm(p.filter(Boolean).join('/')).replace(/\/+/g, '/');
}
export const resolve = join;
export function dirname(p: string) {
  const s = norm(p);
  const i = s.lastIndexOf('/');
  return i <= 0 ? '/' : s.slice(0, i);
}
export function basename(p: string, ext?: string) {
  const b = norm(p).split('/').pop() ?? '';
  return ext && b.endsWith(ext) ? b.slice(0, -ext.length) : b;
}
export function extname(p: string) {
  const b = basename(p);
  const i = b.lastIndexOf('.');
  return i > 0 ? b.slice(i) : '';
}
export function parse(p: string) {
  const base = basename(p);
  const ext = extname(p);
  return { root: '/', dir: dirname(p), base, ext, name: ext ? base.slice(0, -ext.length) : base };
}
export default { sep, join, resolve, dirname, basename, extname, parse };
