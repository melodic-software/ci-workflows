/**
 * Artifact cache partitioned by repository: each repository keeps its own LRU
 * order under a per-repository entry cap, and when the shared entry or byte budget
 * is exceeded the repository holding the most entries gives up its oldest entry
 * first, so one busy repository cannot evict every other repository's artifacts.
 */

import type { BoundedLruCache } from "./lru-cache.ts";

export interface RepoPartitionedCacheLimits {
  readonly maxEntriesPerRepo: number;
  readonly maxEntries: number;
  readonly maxBytes?: number;
}

interface Slot<V> {
  readonly value: V;
  readonly bytes: number;
}

function positiveInt(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.max(1, Math.trunc(value))
    : fallback;
}

/**
 * Create a repository-partitioned LRU cache with the same surface as `createLruCache`.
 * `entries()` yields each repository's entries oldest first.
 */
export function createRepoPartitionedCache<
  K,
  V extends { readonly repository: string },
>(limits: RepoPartitionedCacheLimits): BoundedLruCache<K, V> {
  const perRepoCap = positiveInt(limits.maxEntriesPerRepo, 1);
  const totalCap = positiveInt(limits.maxEntries, 1);
  const byteCap = positiveInt(limits.maxBytes, Number.POSITIVE_INFINITY);
  const partitions = new Map<string, Map<K, Slot<V>>>();
  const repoByKey = new Map<K, string>();
  let totalBytes = 0;

  function removeKey(key: K): boolean {
    const repo = repoByKey.get(key);
    const partition = repo === undefined ? undefined : partitions.get(repo);
    const slot = partition?.get(key);
    if (repo === undefined || !partition || !slot) return false;
    partition.delete(key);
    if (partition.size === 0) partitions.delete(repo);
    repoByKey.delete(key);
    totalBytes = Math.max(0, totalBytes - slot.bytes);
    return true;
  }

  function evictOldest(partition: Map<K, Slot<V>> | undefined): void {
    const oldest = partition?.keys().next();
    if (oldest && !oldest.done) removeKey(oldest.value);
  }

  function largestPartition(): Map<K, Slot<V>> | undefined {
    let largest: Map<K, Slot<V>> | undefined;
    for (const partition of partitions.values()) {
      if (!largest || partition.size > largest.size) largest = partition;
    }
    return largest;
  }

  function get(key: K): V | undefined {
    const repo = repoByKey.get(key);
    const partition = repo === undefined ? undefined : partitions.get(repo);
    const slot = partition?.get(key);
    if (!partition || !slot) return undefined;
    partition.delete(key);
    partition.set(key, slot);
    return slot.value;
  }

  function set(key: K, value: V, bytes = 0): boolean {
    const entryBytes =
      Number.isFinite(bytes) && bytes > 0 ? Math.trunc(bytes) : 0;
    removeKey(key);
    if (entryBytes > byteCap) return false;
    let partition = partitions.get(value.repository);
    if (!partition) {
      partition = new Map();
      partitions.set(value.repository, partition);
    }
    partition.set(key, { value, bytes: entryBytes });
    repoByKey.set(key, value.repository);
    totalBytes += entryBytes;
    while (partition.size > perRepoCap) evictOldest(partition);
    while (
      repoByKey.size > 0 &&
      (repoByKey.size > totalCap || totalBytes > byteCap)
    ) {
      evictOldest(largestPartition());
    }
    return true;
  }

  function* entries(): IterableIterator<[K, V]> {
    for (const partition of partitions.values()) {
      for (const [key, slot] of partition) yield [key, slot.value];
    }
  }

  return Object.freeze({
    get,
    set,
    delete: removeKey,
    size: () => repoByKey.size,
    bytes: () => totalBytes,
    entries,
  });
}
