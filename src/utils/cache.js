export class MemoryCache {
  constructor({ ttlMs = 300000, maxEntries = 1000, now = () => Date.now() } = {}) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this.now = now;
    this.items = new Map();
    this.loading = new Map();
  }

  get(key) {
    const item = this.items.get(key);
    if (!item) return undefined;
    if (this.now() > item.expiresAt) {
      this.items.delete(key);
      return undefined;
    }
    this.items.delete(key);
    this.items.set(key, item);
    return item.value;
  }

  set(key, value, ttlMs = this.ttlMs) {
    if (this.maxEntries === 0) return value;
    if (this.items.size >= this.maxEntries && !this.items.has(key)) {
      const oldestKey = this.items.keys().next().value;
      this.items.delete(oldestKey);
    }
    this.items.set(key, { value, expiresAt: this.now() + ttlMs });
    return value;
  }

  // The cached value, or the result of load(). Callers that ask for a key while
  // it is loading share that one call. A failed load is not remembered. load()
  // starts before this returns, so what it reserves is taken at once. `ttlMs` may
  // be a function of the loaded value.
  remember(key, load, ttlMs = this.ttlMs) {
    const cached = this.get(key);
    if (cached !== undefined) return Promise.resolve(cached);
    let pending = this.loading.get(key);
    if (!pending) {
      pending = (async () => {
        const value = await load();
        return this.set(key, value, typeof ttlMs === 'function' ? ttlMs(value) : ttlMs);
      })()
        .finally(() => this.loading.delete(key));
      this.loading.set(key, pending);
    }
    return pending;
  }

  delete(key) {
    return this.items.delete(key);
  }

  clear() {
    this.items.clear();
  }
}
