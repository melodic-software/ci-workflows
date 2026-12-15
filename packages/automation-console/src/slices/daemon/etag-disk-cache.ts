/**
 * JSON disk persistence for the ETag client's conditional-request cache, so a restart
 * keeps sending `If-None-Match` instead of paying full price for every list.
 * Atomic temp+rename writes and graceful degradation on missing, corrupt, or read-only files.
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import process from "node:process";
import { type BoundedLruCache, estimateJsonBytes } from "./lru-cache.ts";

export interface EtagCacheEntry {
  readonly etag: string;
  readonly body: unknown;
  readonly bytes: number;
  readonly hasNextPage: boolean;
}

/** Estimate the retained size of one cached response keyed by `url`. */
export function etagEntryBytes(url: string, etag: string, body: unknown) {
  return (
    estimateJsonBytes(body) +
    Buffer.byteLength(url, "utf8") +
    Buffer.byteLength(etag, "utf8")
  );
}

/**
 * Load persisted ETag entries in least-recently-used order. Returns an empty list
 * when the file is missing, unreadable, or not a version 1 cache.
 */
export function loadEtagDiskCache(
  filePath: string,
  onWarning?: (repository: string, message: string) => void,
): readonly (readonly [string, EtagCacheEntry])[] {
  if (!existsSync(filePath)) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, "utf8"));
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    onWarning?.("*", `ETag disk cache read failed: ${msg}`);
    return [];
  }
  const raw = parsed as { schemaVersion?: unknown; entries?: unknown };
  if (raw?.schemaVersion !== 1 || !Array.isArray(raw.entries)) return [];
  const out: (readonly [string, EtagCacheEntry])[] = [];
  for (const item of raw.entries as Record<string, unknown>[]) {
    if (
      typeof item?.url !== "string" ||
      typeof item.etag !== "string" ||
      item.etag === "" ||
      !("body" in item)
    ) {
      continue;
    }
    out.push([
      item.url,
      Object.freeze({
        etag: item.etag,
        body: item.body,
        bytes: etagEntryBytes(item.url, item.etag, item.body),
        hasNextPage: typeof item.hasNextPage === "boolean" && item.hasNextPage,
      }),
    ]);
  }
  return out;
}

/**
 * Atomically write ETag entries (least-recently-used first). Returns `false`
 * without throwing when the directory or file is not writable.
 */
export function saveEtagDiskCache(
  filePath: string,
  entries: Iterable<readonly [string, EtagCacheEntry]>,
  onWarning?: (repository: string, message: string) => void,
): boolean {
  const body = JSON.stringify({
    schemaVersion: 1,
    entries: [...entries].map(([url, entry]) => ({
      url,
      etag: entry.etag,
      hasNextPage: entry.hasNextPage,
      body: entry.body,
    })),
  });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(tmpPath, body, { encoding: "utf8", mode: 0o600 });
    renameSync(tmpPath, filePath);
    return true;
  } catch (error) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {}
    const msg = error instanceof Error ? error.message : String(error);
    onWarning?.("*", `ETag disk cache write failed: ${msg}`);
    return false;
  }
}

/**
 * Bind an ETag cache to an optional disk file: `hydrate` loads it once, `markDirty`
 * records a new or changed response, and `persist` writes only after a change.
 */
export function createEtagDiskStore(
  filePath: string | null,
  onWarning?: (repository: string, message: string) => void,
) {
  let dirty = false;
  return Object.freeze({
    hydrate(cache: BoundedLruCache<string, EtagCacheEntry>): void {
      if (filePath === null) return;
      for (const [url, entry] of loadEtagDiskCache(filePath, onWarning)) {
        cache.set(url, entry, entry.bytes);
      }
    },
    markDirty(): void {
      dirty = true;
    },
    persist(cache: BoundedLruCache<string, EtagCacheEntry>): boolean {
      if (filePath === null || !dirty) return false;
      dirty = false;
      return saveEtagDiskCache(filePath, cache.entries(), onWarning);
    },
  });
}
