/**
 * Bounded LRU cache backed by JS `Map` insertion order with optional byte-size
 * budget enforcement and deterministic JSON byte estimation for daemon caches.
 */

export interface BoundedLruCache<K, V> {
  readonly get: (key: K) => V | undefined;
  readonly set: (key: K, value: V, bytes?: number) => boolean;
  readonly delete: (key: K) => boolean;
  readonly size: () => number;
  readonly bytes: () => number;
  readonly entries: () => IterableIterator<[K, V]>;
}

/**
 * Estimate retained UTF-8 byte footprint of a JSON-compatible value without
 * throwing on BigInt or non-serializable fields.
 */
export function estimateJsonBytes(value: unknown): number {
  if (value === null || value === undefined) return 4;
  const kind = typeof value;
  if (kind === "string") return Buffer.byteLength(value as string, "utf8") + 2;
  if (kind === "number" || kind === "boolean") return 8;
  if (kind === "bigint") return String(value).length + 2;
  if (Array.isArray(value)) {
    let total = 2;
    for (let i = 0; i < value.length; i += 1) {
      total += estimateJsonBytes(value[i]) + 1;
    }
    return total;
  }
  if (kind === "object") {
    let total = 2;
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue;
      total += Buffer.byteLength(k, "utf8") + 4 + estimateJsonBytes(v);
    }
    return total;
  }
  return 0;
}

/**
 * Drain or cancel an unconsumed Fetch `Response` body so undici releases
 * underlying stream/socket buffers immediately.
 */
export function cancelResponseBody(
  response: Response | null | undefined,
): void {
  const body = response?.body;
  if (body && typeof body.cancel === "function") {
    void Promise.resolve(body.cancel()).catch(() => {});
  }
}

/**
 * Execute `fetchImpl` with an `AbortController` timeout whose timer is cleared
 * immediately once the request settles so no pending timer handles linger.
 */
export async function fetchWithManagedTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: Omit<RequestInit, "signal">,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(
      new DOMException(
        "The operation was aborted due to timeout",
        "TimeoutError",
      ),
    );
  }, timeoutMs);
  if (typeof timer.unref === "function") timer.unref();
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Create a bounded LRU cache that promotes entries on read/write and evicts
 * least-recently-used keys once `maxEntries` or optional `maxBytes` is exceeded.
 * Returns `false` from `set` when a single entry exceeds `maxBytes`.
 */
export function createLruCache<K, V>(
  maxEntries: number,
  maxBytes?: number,
): BoundedLruCache<K, V> {
  const cap = Number.isFinite(maxEntries)
    ? Math.max(1, Math.trunc(maxEntries))
    : 1;
  const byteCap =
    typeof maxBytes === "number" && Number.isFinite(maxBytes) && maxBytes > 0
      ? Math.max(1, Math.trunc(maxBytes))
      : null;

  const store = new Map<K, { value: V; bytes: number }>();
  let totalBytes = 0;

  function removeKey(key: K): boolean {
    const existing = store.get(key);
    if (!existing) return false;
    store.delete(key);
    totalBytes = Math.max(0, totalBytes - existing.bytes);
    return true;
  }

  function get(key: K): V | undefined {
    const hit = store.get(key);
    if (hit === undefined) return undefined;
    store.delete(key);
    store.set(key, hit);
    return hit.value;
  }

  function set(key: K, value: V, bytes = 0): boolean {
    const entryBytes =
      typeof bytes === "number" && Number.isFinite(bytes) && bytes > 0
        ? Math.trunc(bytes)
        : 0;
    if (byteCap !== null && entryBytes > byteCap) {
      removeKey(key);
      return false;
    }
    removeKey(key);
    store.set(key, { value, bytes: entryBytes });
    totalBytes += entryBytes;
    while (
      store.size > cap ||
      (byteCap !== null && totalBytes > byteCap && store.size > 0)
    ) {
      const oldest = store.keys().next();
      if (oldest.done) break;
      removeKey(oldest.value);
    }
    return true;
  }

  function* entries(): IterableIterator<[K, V]> {
    for (const [key, item] of store.entries()) {
      yield [key, item.value];
    }
  }

  return Object.freeze({
    get,
    set,
    delete: removeKey,
    size: () => store.size,
    bytes: () => totalBytes,
    entries,
  });
}
