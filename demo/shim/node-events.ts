type Fn = (...a: unknown[]) => void;
export class EventEmitter {
  private m = new Map<string, Set<Fn>>();
  on(e: string, f: Fn) {
    if (!this.m.has(e)) this.m.set(e, new Set());
    this.m.get(e)!.add(f);
    return this;
  }
  addListener(e: string, f: Fn) {
    return this.on(e, f);
  }
  off(e: string, f: Fn) {
    this.m.get(e)?.delete(f);
    return this;
  }
  removeListener(e: string, f: Fn) {
    return this.off(e, f);
  }
  once(e: string, f: Fn) {
    const w: Fn = (...a) => {
      this.off(e, w);
      f(...a);
    };
    return this.on(e, w);
  }
  emit(e: string, ...a: unknown[]) {
    const s = this.m.get(e);
    if (!s) return false;
    for (const f of [...s]) f(...a);
    return true;
  }
  setMaxListeners() {
    return this;
  }
  removeAllListeners(e?: string) {
    if (e) this.m.delete(e);
    else this.m.clear();
    return this;
  }
}
export default { EventEmitter };
