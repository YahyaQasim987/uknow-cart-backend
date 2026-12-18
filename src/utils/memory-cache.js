/**
 * Small in-memory TTL + LRU cache for backend GET responses.
 * The interface is intentionally simple so it can be swapped for Redis later.
 */
export class MemoryCache {
  constructor({ defaultTtlMs = 300_000, maxEntries = 500 } = {}) {
    this.defaultTtlMs = defaultTtlMs;
    this.maxEntries = maxEntries;
    this.store = new Map();
  }

  get(key) {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      this.store.delete(key);
      return undefined;
    }
    // Touch for LRU ordering.
    this.store.delete(key);
    this.store.set(key, entry);
    return entry.value;
  }

  set(key, value, ttlMs = this.defaultTtlMs) {
    if (this.store.has(key)) this.store.delete(key);
    this.store.set(key, { value, expiresAt: Date.now() + ttlMs });
    while (this.store.size > this.maxEntries) {
      const oldest = this.store.keys().next().value;
      if (oldest === undefined) break;
      this.store.delete(oldest);
    }
  }

  delete(key) {
    this.store.delete(key);
  }

  clear() {
    this.store.clear();
  }

  /** Deletes entries whose URL path contains any of the given segment names. */
  purgeByResources(resourceNames) {
    const wanted = new Set((resourceNames || []).map(name => String(name).toLowerCase()));
    if (wanted.size === 0) return;
    for (const key of [...this.store.keys()]) {
      const url = String(key).slice(String(key).indexOf(':') + 1).split('?')[0].toLowerCase();
      const segments = url.split('/').filter(Boolean);
      if (segments.some(segment => wanted.has(segment))) {
        this.store.delete(key);
      }
    }
  }

  get size() {
    return this.store.size;
  }
}

export const apiCache = new MemoryCache({ defaultTtlMs: 300_000, maxEntries: 500 });
