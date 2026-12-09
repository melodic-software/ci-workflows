/**
 * Bounded LRU cache backed by JS `Map` insertion order for daemon ETag/artifact caching.
 */

export interface BoundedLruCache<K, V> {
  readonly get: (key: K) => V | undefined;
  readonly set: (key: K, value: V) => void;
  readonly size: () => number;
}

/**
 * Create a bounded LRU cache that promotes entries on read/write and evicts
 * least-recently-used keys once `maxEntries` is exceeded.
 */
export function createLruCache<K, V>(
  maxEntries: number,
): BoundedLruCache<K, V> {
  const cap = Number.isFinite(maxEntries)
    ? Math.max(1, Math.trunc(maxEntries))
    : 1;
  const store = new Map<K, V>();

  function get(key: K): V | undefined {
    const hit = store.get(key);
    if (hit === undefined) return undefined;
    store.delete(key);
    store.set(key, hit);
    return hit;
  }

  function set(key: K, value: V): void {
    if (store.has(key)) store.delete(key);
    store.set(key, value);
    while (store.size > cap) {
      const oldest = store.keys().next();
      if (oldest.done) break;
      store.delete(oldest.value);
    }
  }

  return Object.freeze({
    get,
    set,
    size: () => store.size,
  });
}
