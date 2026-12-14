// Just enough of Fastify to run the app's route handlers in the browser.
/* eslint-disable @typescript-eslint/no-explicit-any */
type Handler = (req: any, reply: any) => any;
interface Route {
  method: string;
  parts: string[];
  params: number;
  handler: Handler;
}

export interface Result {
  status: number;
  headers: Record<string, string>;
  body: any;
}

export class FakeApp {
  routes: Route[] = [];
  hooks: Handler[] = [];
  errorHandler: ((err: any, req: any, reply: any) => any) | null = null;
  log = { error: (...a: any[]) => console.error(...a), info: () => {}, warn: (...a: any[]) => console.warn(...a), debug: () => {} };
  private add(method: string, path: string, a: any, b?: any) {
    const handler: Handler = typeof a === 'function' ? a : b;
    const parts = path.split('/').filter(Boolean);
    this.routes.push({ method, parts, params: parts.filter((p) => p.startsWith(':')).length, handler });
  }
  get(p: string, a: any, b?: any) {
    this.add('GET', p, a, b);
  }
  post(p: string, a: any, b?: any) {
    this.add('POST', p, a, b);
  }
  put(p: string, a: any, b?: any) {
    this.add('PUT', p, a, b);
  }
  delete(p: string, a: any, b?: any) {
    this.add('DELETE', p, a, b);
  }
  patch(p: string, a: any, b?: any) {
    this.add('PATCH', p, a, b);
  }
  async register(plugin: any, opts?: any) {
    if (plugin && plugin.__stub) return;
    if (typeof plugin === 'function') await plugin(this, opts);
  }
  preHandlers: Handler[] = [];
  addHook(name: string, fn: Handler) {
    if (name === 'onRequest') this.hooks.push(fn);
    if (name === 'preHandler') this.preHandlers.push(fn);
  }
  /** Runs a hook written either as async (req, reply) or with a done callback (req, reply, done). */
  private runHook(h: Handler, req: any, reply: any) {
    if ((h as any).length >= 3) return new Promise<void>((resolve, reject) => { try { (h as any)(req, reply, (e?: unknown) => (e ? reject(e) : resolve())); } catch (e) { reject(e); } });
    return (h as any)(req, reply);
  }
  setErrorHandler(fn: any) {
    this.errorHandler = fn;
  }
  setNotFoundHandler() {}
  decorate() {}
  decorateRequest() {}
  decorateReply() {}
  async listen() {
    return '';
  }
  async close() {}
  async ready() {}

  private match(method: string, path: string) {
    const segs = path.split('/').filter(Boolean).map(decodeURIComponent);
    let best: { r: Route; params: Record<string, string> } | null = null;
    for (const r of this.routes) {
      if (r.method !== method || r.parts.length !== segs.length) continue;
      const params: Record<string, string> = {};
      let ok = true;
      for (let i = 0; i < segs.length; i++) {
        const p = r.parts[i];
        if (p.startsWith(':')) params[p.slice(1)] = segs[i];
        else if (p !== segs[i]) {
          ok = false;
          break;
        }
      }
      if (ok && (!best || r.params < best.r.params)) best = { r, params };
    }
    return best;
  }

  async handle(method: string, url: string, body: any): Promise<Result> {
    const u = new URL(url, 'http://local');
    const query: Record<string, any> = {};
    u.searchParams.forEach((v, k) => {
      if (k in query) query[k] = ([] as string[]).concat(query[k], v);
      else query[k] = v;
    });
    const res: Result = { status: 200, headers: {}, body: undefined };
    let sent = false;
    const reply: any = {
      status(n: number) {
        res.status = n;
        return reply;
      },
      code(n: number) {
        res.status = n;
        return reply;
      },
      header(k: string, v: any) {
        res.headers[k.toLowerCase()] = String(v);
        return reply;
      },
      headers(o: Record<string, any>) {
        for (const [k, v] of Object.entries(o)) reply.header(k, v);
        return reply;
      },
      type(t: string) {
        res.headers['content-type'] = t;
        return reply;
      },
      send(b: any) {
        res.body = b;
        sent = true;
        return reply;
      },
      redirect(a: any, b?: any) {
        res.status = typeof a === 'number' ? a : 302;
        res.headers.location = typeof a === 'number' ? b : a;
        sent = true;
        return reply;
      },
      sendFile() {
        res.status = 404;
        sent = true;
        return reply;
      },
      get sent() {
        return sent;
      },
    };
    const form: FormData | null = typeof FormData !== 'undefined' && body instanceof FormData ? body : null;
    const req: any = {
      method,
      url: u.pathname + u.search,
      query,
      params: {},
      body: form ? Object.fromEntries([...form.entries()].filter(([, v]) => typeof v === 'string')) : body,
      headers: { host: 'practice.local' },
      socket: { remoteAddress: '127.0.0.1' },
      ip: '127.0.0.1',
      raw: {},
      log: this.log,
      async file() {
        if (!form) return undefined;
        const fields: Record<string, { value: string }> = {};
        let file: File | null = null;
        let fieldname = 'file';
        for (const [k, v] of form.entries()) {
          if (typeof v === 'string') fields[k] = { value: v };
          else if (!file) {
            file = v as File;
            fieldname = k;
          }
        }
        if (!file) return undefined;
        const f = file;
        const { Buffer } = await import('buffer');
        return { fieldname, filename: f.name, mimetype: f.type, fields, toBuffer: async () => Buffer.from(new Uint8Array(await f.arrayBuffer())) };
      },
    };
    try {
      const m = this.match(method, u.pathname);
      // Like Fastify: hooks can see the route pattern (users.ts checks permissions by it).
      if (m) req.routeOptions = { url: '/' + m.r.parts.join('/') };
      for (const h of this.hooks) {
        await this.runHook(h, req, reply);
        if (sent) return res;
      }
      if (!m) {
        res.status = 404;
        res.body = { error: `Not available in the practice app: ${method} ${u.pathname}` };
        return res;
      }
      req.params = m.params;
      for (const h of this.preHandlers) {
        await this.runHook(h, req, reply);
        if (sent) return res;
      }
      const out = await m.r.handler(req, reply);
      if (!sent) res.body = out;
    } catch (err: any) {
      sent = false;
      if (this.errorHandler) await this.errorHandler(err, req, reply);
      else {
        res.status = 500;
        res.body = { error: err?.message };
      }
    }
    return res;
  }
}

export type FastifyInstance = FakeApp;
export type FastifyRequest = any;
export type FastifyReply = any;
export default function Fastify(_opts?: any) {
  return new FakeApp();
}
