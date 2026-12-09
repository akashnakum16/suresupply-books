// better-sqlite3 API on top of sql.js (pure JS build, no WebAssembly), for the in-browser practice app.
/* eslint-disable @typescript-eslint/no-explicit-any */
type SqlJsDb = any;

let SQL: any = null;
export function setSqlJs(s: any) {
  SQL = s;
}
let nextBytes: Uint8Array | null = null;
/** Bytes the next `new Database()` opens (a saved practice book), or null for an empty one. */
export function setInitialBytes(b: Uint8Array | null) {
  nextBytes = b;
}

function norm(v: any) {
  if (v === undefined) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'bigint') return Number(v);
  return v;
}

function bindArgs(args: any[]): any {
  if (args.length === 1 && args[0] && typeof args[0] === 'object' && !Array.isArray(args[0]) && !(args[0] instanceof Uint8Array)) {
    const o: Record<string, any> = {};
    for (const [k, v] of Object.entries(args[0])) {
      const n = norm(v);
      o['@' + k] = n;
      o[':' + k] = n;
      o['$' + k] = n;
    }
    return o;
  }
  const flat: any[] = [];
  for (const a of args) {
    if (Array.isArray(a)) flat.push(...a.map(norm));
    else if (a && typeof a === 'object' && !(a instanceof Uint8Array)) {
      // Named + positional mix is not used by the app; treat as named.
      return bindArgs([a]);
    } else flat.push(norm(a));
  }
  return flat;
}

class Statement {
  private _pluck = false;
  constructor(private db: Database, readonly source: string) {}
  private stmt() {
    return this.db._stmt(this.source);
  }
  pluck(on = true) {
    this._pluck = on;
    return this;
  }
  run(...args: any[]) {
    const s = this.stmt();
    try {
      s.bind(bindArgs(args));
      while (s.step()) {
        /* drain */
      }
    } finally {
      s.reset();
    }
    const raw = this.db._raw;
    const changes = raw.getRowsModified();
    const r = raw.exec('SELECT last_insert_rowid()');
    return { changes, lastInsertRowid: r[0]?.values[0][0] ?? 0 };
  }
  get(...args: any[]) {
    const s = this.stmt();
    try {
      s.bind(bindArgs(args));
      if (!s.step()) return undefined;
      if (this._pluck) return s.get()[0];
      return s.getAsObject();
    } finally {
      s.reset();
    }
  }
  all(...args: any[]) {
    const s = this.stmt();
    const out: any[] = [];
    try {
      s.bind(bindArgs(args));
      while (s.step()) out.push(this._pluck ? s.get()[0] : s.getAsObject());
    } finally {
      s.reset();
    }
    return out;
  }
  iterate(...args: any[]) {
    return this.all(...args)[Symbol.iterator]();
  }
}

export default class Database {
  _raw: SqlJsDb;
  private cache = new Map<string, any>();
  private depth = 0;
  open = true;
  name: string;
  constructor(file = ':memory:') {
    if (!SQL) throw new Error('sql.js not loaded');
    this.name = file;
    this._raw = nextBytes ? new SQL.Database(nextBytes) : new SQL.Database();
    nextBytes = null;
  }
  get inTransaction() {
    return this.depth > 0;
  }
  _stmt(sql: string) {
    let s = this.cache.get(sql);
    if (!s) {
      s = this._raw.prepare(sql);
      this.cache.set(sql, s);
    }
    return s;
  }
  private clearCache() {
    for (const s of this.cache.values()) {
      try {
        s.free();
      } catch {
        /* already freed */
      }
    }
    this.cache.clear();
  }
  prepare(sql: string) {
    this._stmt(sql); // surface syntax errors here, like better-sqlite3
    return new Statement(this, sql);
  }
  exec(sql: string) {
    // Schema changes invalidate prepared statements.
    this.clearCache();
    this._raw.exec(sql);
    return this;
  }
  pragma(p: string, opts?: { simple?: boolean }) {
    if (/^\s*(journal_mode|synchronous|busy_timeout|wal_checkpoint)/i.test(p)) return opts?.simple ? 'memory' : [];
    const r = this._raw.exec('PRAGMA ' + p);
    if (opts?.simple) return r[0]?.values[0]?.[0];
    if (!r[0]) return [];
    return r[0].values.map((row: any[]) => Object.fromEntries(r[0].columns.map((c: string, i: number) => [c, row[i]])));
  }
  transaction<T extends (...a: any[]) => any>(fn: T): T {
    const self = this;
    const wrapped = function (this: unknown, ...args: any[]) {
      const sp = `sp${self.depth}`;
      if (self.depth === 0) self._raw.exec('BEGIN');
      else self._raw.exec(`SAVEPOINT ${sp}`);
      self.depth++;
      try {
        const r = fn.apply(this, args);
        self.depth--;
        if (self.depth === 0) self._raw.exec('COMMIT');
        else self._raw.exec(`RELEASE ${sp}`);
        return r;
      } catch (e) {
        self.depth--;
        try {
          if (self.depth === 0) self._raw.exec('ROLLBACK');
          else {
            self._raw.exec(`ROLLBACK TO ${sp}`);
            self._raw.exec(`RELEASE ${sp}`);
          }
        } catch {
          /* ignore */
        }
        throw e;
      }
    } as unknown as T;
    return wrapped;
  }
  function() {
    return this;
  }
  /** Whole database as bytes (sql.js frees statements on export, so the cache is dropped). */
  serialize(): Uint8Array {
    this.clearCache();
    return this._raw.export();
  }
  close() {
    this.clearCache();
    this._raw.close();
    this.open = false;
  }
}
