/** Browser stand-in for AsyncLocalStorage: one request at a time in the practice app. */
export class AsyncLocalStorage<T> {
  private store: T | undefined;
  getStore() { return this.store; }
  run<R>(store: T, fn: () => R): R { this.store = store; return fn(); }
  enterWith(store: T) { this.store = store; }
}
