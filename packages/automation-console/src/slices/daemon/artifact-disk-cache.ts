/**
 * Bounded, TTL-pruned JSONL disk cache for parsed GitHub Actions OTel artifacts.
 * Atomic temp+rename writes and graceful degradation on read-only or corrupt files.
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import process from "node:process";

export const MAX_ARTIFACT_CACHE_SIZE = 6000;
export const MAX_ARTIFACT_CACHE_ENTRIES_PER_REPO = 400;
export const ARTIFACT_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface CachedArtifactEntry {
  readonly id: number;
  readonly repository: string;
  readonly cachedAtMs: number;
  readonly records: readonly Record<string, unknown>[];
  readonly spanRunIds: readonly string[];
  readonly laneOutcomeRunIds: readonly string[];
}

export interface ArtifactDiskCacheOptions {
  readonly filePath: string;
  readonly maxEntries?: number;
  readonly ttlMs?: number;
  readonly nowMs?: () => number;
  readonly onWarning?: (repository: string, message: string) => void;
}

/**
 * Resolve the default on-disk artifact cache path (`$XDG_STATE_HOME/automation-console/artifact-cache.jsonl`
 * or `~/.local/state/automation-console/artifact-cache.jsonl`).
 */
export function resolveDefaultArtifactCachePath(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const xdgState = env.XDG_STATE_HOME?.trim();
  const stateBase = xdgState
    ? xdgState
    : path.join(homedir(), ".local", "state");
  return path.join(stateBase, "automation-console", "artifact-cache.jsonl");
}

/**
 * Resolve a state file beside the artifact cache: an explicit path (or `null`) wins,
 * otherwise `<artifact cache dir>/<fileName>`, or `null` when the artifact cache is off.
 */
export function resolveSiblingStatePath(
  cacheFilePath: string | null | undefined,
  explicit: string | null | undefined,
  fileName: string,
): string | null {
  if (explicit !== undefined) return explicit;
  return typeof cacheFilePath === "string" && cacheFilePath.trim() !== ""
    ? path.join(path.dirname(cacheFilePath.trim()), fileName)
    : null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function toStringArray(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return Object.freeze([]);
  return Object.freeze(
    value
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.trim())
      .filter((item) => item.length > 0),
  );
}

/**
 * Load valid, non-expired artifact cache entries from a JSONL file.
 * Skips malformed lines and degrades gracefully to empty on missing/unreadable files.
 */
export function loadArtifactDiskCache(
  options: ArtifactDiskCacheOptions,
): readonly CachedArtifactEntry[] {
  const maxEntries = Math.max(1, options.maxEntries ?? MAX_ARTIFACT_CACHE_SIZE);
  const ttlMs = Math.max(1, options.ttlMs ?? ARTIFACT_CACHE_TTL_MS);
  const now = (options.nowMs ?? Date.now)();

  if (!existsSync(options.filePath)) {
    return Object.freeze([]);
  }

  let raw: string;
  try {
    raw = readFileSync(options.filePath, "utf8");
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    options.onWarning?.("*", `artifact disk cache read failed: ${msg}`);
    return Object.freeze([]);
  }

  const byId = new Map<number, CachedArtifactEntry>();
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isPlainRecord(parsed)) continue;
    const id =
      typeof parsed.id === "number" && Number.isFinite(parsed.id)
        ? parsed.id
        : null;
    const repository =
      typeof parsed.repository === "string" ? parsed.repository.trim() : "";
    const cachedAtMs =
      typeof parsed.cachedAtMs === "number" &&
      Number.isFinite(parsed.cachedAtMs)
        ? parsed.cachedAtMs
        : null;
    if (
      id === null ||
      !repository ||
      cachedAtMs === null ||
      now - cachedAtMs > ttlMs ||
      !Array.isArray(parsed.records)
    ) {
      continue;
    }
    const cleanRecords = parsed.records.filter(isPlainRecord);
    if (byId.has(id)) byId.delete(id);
    byId.set(
      id,
      Object.freeze({
        id,
        repository,
        cachedAtMs,
        records: Object.freeze(cleanRecords),
        spanRunIds: toStringArray(parsed.spanRunIds),
        laneOutcomeRunIds: toStringArray(parsed.laneOutcomeRunIds),
      }),
    );
  }

  const values = [...byId.values()];
  const bounded =
    values.length > maxEntries
      ? values.slice(values.length - maxEntries)
      : values;
  return Object.freeze(bounded);
}

/**
 * Atomically persist bounded, non-expired artifact cache entries to a JSONL file.
 * Degrades gracefully without throwing if the directory or file is read-only.
 */
export function saveArtifactDiskCache(
  options: ArtifactDiskCacheOptions & {
    readonly entries: readonly CachedArtifactEntry[];
  },
): boolean {
  const maxEntries = Math.max(1, options.maxEntries ?? MAX_ARTIFACT_CACHE_SIZE);
  const ttlMs = Math.max(1, options.ttlMs ?? ARTIFACT_CACHE_TTL_MS);
  const now = (options.nowMs ?? Date.now)();

  const fresh = options.entries.filter(
    (entry) =>
      Number.isFinite(entry.id) &&
      entry.repository.trim() !== "" &&
      Number.isFinite(entry.cachedAtMs) &&
      now - entry.cachedAtMs <= ttlMs &&
      entry.records.length > 0,
  );
  const bounded =
    fresh.length > maxEntries ? fresh.slice(fresh.length - maxEntries) : fresh;

  const body =
    bounded
      .map((entry) =>
        JSON.stringify({
          schemaVersion: 1,
          id: entry.id,
          repository: entry.repository,
          cachedAtMs: entry.cachedAtMs,
          records: entry.records,
          spanRunIds: entry.spanRunIds,
          laneOutcomeRunIds: entry.laneOutcomeRunIds,
        }),
      )
      .join("\n") + (bounded.length > 0 ? "\n" : "");

  const dir = path.dirname(options.filePath);
  const tmpPath = `${options.filePath}.${process.pid}.${now}.tmp`;
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(tmpPath, body, { encoding: "utf8", mode: 0o600 });
    renameSync(tmpPath, options.filePath);
    return true;
  } catch (error) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {}
    const msg = error instanceof Error ? error.message : String(error);
    options.onWarning?.("*", `artifact disk cache write failed: ${msg}`);
    return false;
  }
}
