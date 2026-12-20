/**
 * Pure byte-identical copy and banner-shifted hunk deduplication for PR diff partitioning.
 * Zero Node builtins, zero I/O.
 */

import type { DiffFileCategory, DiffFileInput } from "./diff-types.ts";

const GIT_BLOB_OID_RE = /^[0-9a-f]{7,64}$/u;
const ZERO_BLOB_OID_RE = /^0+$/u;
const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/u;
const PLUGIN_SHARED_COPY_RE = /^plugins\/[^/]+\/(.+)$/u;
const CHANGES_FRAGMENT_RE = /^\.changes\/[^/]+\/[^/]+\.md$/u;

function hasVerifiableBlobPair(
  oldBlob: string | undefined,
  newBlob: string | undefined,
): boolean {
  if (!oldBlob || !newBlob) return false;
  if (!GIT_BLOB_OID_RE.test(oldBlob) || !GIT_BLOB_OID_RE.test(newBlob)) {
    return false;
  }
  return !ZERO_BLOB_OID_RE.test(oldBlob) || !ZERO_BLOB_OID_RE.test(newBlob);
}

function compareRepresentativePaths(a: string, b: string): number {
  const aIsPlugin = a.startsWith("plugins/");
  const bIsPlugin = b.startsWith("plugins/");
  if (aIsPlugin !== bIsPlugin) return aIsPlugin ? 1 : -1;
  const aDepth = a.split("/").length;
  const bDepth = b.split("/").length;
  if (aDepth !== bDepth) return aDepth - bDepth;
  if (a.length !== b.length) return a.length - b.length;
  return a.localeCompare(b);
}

function copyGroupScopeFor(filename: string): string | null {
  if (CHANGES_FRAGMENT_RE.test(filename)) return ".changes";
  const pluginMatch = PLUGIN_SHARED_COPY_RE.exec(filename);
  if (pluginMatch?.[1]) return `copy:${pluginMatch[1]}`;
  return `copy:${filename}`;
}

function isSameCopyFamily(a: string, b: string): boolean {
  const scopeA = copyGroupScopeFor(a);
  const scopeB = copyGroupScopeFor(b);
  return scopeA !== null && scopeA === scopeB;
}

function lookupVerifiedCanonical(
  verifiedCopyMap:
    | ReadonlyMap<string, string>
    | Readonly<Record<string, string>>
    | undefined,
  copyPath: string,
): string | undefined {
  if (!verifiedCopyMap) return undefined;
  if (verifiedCopyMap instanceof Map) {
    return verifiedCopyMap.get(copyPath);
  }
  const record = verifiedCopyMap as Readonly<Record<string, string>>;
  return Object.hasOwn(record, copyPath) ? record[copyPath] : undefined;
}

function blobIdentityKey(entry: DiffFileInput): string {
  return [
    entry.oldBlob ?? "",
    entry.newBlob ?? "",
    entry.status ?? "M",
    entry.oldMode ?? "",
    entry.newMode ?? "",
    String(entry.additions ?? 0),
    String(entry.deletions ?? 0),
  ].join("\0");
}

function extractNormalizedHunkSignature(patchText: string): string {
  if (!patchText) return "";
  const lines = patchText.split("\n");
  const firstHunkIdx = lines.findIndex((line) => line.startsWith("@@ "));
  if (firstHunkIdx < 0) return "";

  const normalized: string[] = [];
  let lastOldStart = 0;
  let lastNewStart = 0;
  let hasPriorHunk = false;
  let initialLineDelta = 0;

  for (let i = firstHunkIdx; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const hunkMatch = HUNK_HEADER_RE.exec(line);
    if (!hunkMatch) {
      normalized.push(line);
      continue;
    }
    const oldStart = Number.parseInt(hunkMatch[1] ?? "0", 10);
    const oldCount = hunkMatch[2] ?? "1";
    const newStart = Number.parseInt(hunkMatch[3] ?? "0", 10);
    const newCount = hunkMatch[4] ?? "1";
    const suffix = hunkMatch[5] ?? "";
    if (!hasPriorHunk) {
      hasPriorHunk = true;
      initialLineDelta = newStart - oldStart;
      normalized.push(`@@ -0,${oldCount} +0,${newCount} @@${suffix}`);
    } else {
      const oldDelta = oldStart - lastOldStart;
      const newDelta = newStart - lastNewStart;
      normalized.push(
        `@@ -+${oldDelta},${oldCount} ++${newDelta},${newCount} @@${suffix}`,
      );
    }
    lastOldStart = oldStart;
    lastNewStart = newStart;
  }

  return `delta:${initialLineDelta}\n${normalized.join("\n")}`;
}

function hasZeroHunkLineShift(
  anchorPatch: string,
  candidatePatch: string,
): boolean {
  const anchorFirst = anchorPatch
    .split("\n")
    .find((line) => line.startsWith("@@ "));
  const candidateFirst = candidatePatch
    .split("\n")
    .find((line) => line.startsWith("@@ "));
  const aMatch = anchorFirst ? HUNK_HEADER_RE.exec(anchorFirst) : null;
  const cMatch = candidateFirst ? HUNK_HEADER_RE.exec(candidateFirst) : null;
  if (!aMatch || !cMatch) return false;
  const aOld = Number.parseInt(aMatch[1] ?? "0", 10);
  const cOld = Number.parseInt(cMatch[1] ?? "0", 10);
  return cOld === aOld;
}

function deduplicateByContentKey<
  T extends { readonly filename: string; readonly category: DiffFileCategory },
>(
  entries: readonly T[],
  keyOf: (entry: T) => string | null,
  canGroup: (anchor: T, candidate: T) => boolean = (anchor, candidate) =>
    isSameCopyFamily(anchor.filename, candidate.filename),
): {
  readonly result: readonly T[];
  readonly repRedirect: ReadonlyMap<string, string>;
} {
  const groups = new Map<string, T[]>();
  for (const entry of entries) {
    const key = keyOf(entry);
    if (key === null) continue;
    const bucket = groups.get(key);
    if (bucket) {
      bucket.push(entry);
    } else {
      groups.set(key, [entry]);
    }
  }
  const repByFile = new Map<string, string>();
  for (const bucket of groups.values()) {
    if (bucket.length < 2) continue;
    const sorted = [...bucket].sort((a, b) =>
      compareRepresentativePaths(a.filename, b.filename),
    );
    const anchors: T[] = [];
    for (const candidate of sorted) {
      const matchingAnchor = anchors.find((anchor) =>
        canGroup(anchor, candidate),
      );
      if (matchingAnchor) {
        repByFile.set(candidate.filename, matchingAnchor.filename);
      } else {
        anchors.push(candidate);
      }
    }
  }
  if (repByFile.size === 0) {
    return { result: entries, repRedirect: repByFile };
  }
  const result = Object.freeze(
    entries.map((entry) => {
      const rep = repByFile.get(entry.filename);
      if (!rep) return entry;
      return Object.freeze({
        ...entry,
        category: "copy_unchanged" as const,
        oldFilename: rep,
      });
    }),
  );
  return { result, repRedirect: repByFile };
}

/**
 * Mark reviewable synced copies and identical `.changes/` fragments whose pre-
 * and post-change Git blob OIDs and file metadata are 100% identical to an
 * earlier representative in the same copy family as `copy_unchanged`.
 */
export function deduplicateSyncedPluginCopies<
  T extends DiffFileInput & { readonly category: DiffFileCategory },
>(entries: readonly T[]): readonly T[] {
  return deduplicateByContentKey(entries, (entry) =>
    entry.category === "reviewable" &&
    hasVerifiableBlobPair(entry.oldBlob, entry.newBlob)
      ? blobIdentityKey(entry)
      : null,
  ).result;
}

export interface DeduplicatePatchCopiesOptions {
  readonly verifiedCopyMap?:
    | ReadonlyMap<string, string>
    | Readonly<Record<string, string>>
    | undefined;
}

/**
 * Deduplicate remaining reviewable synced copies whose unified diff hunk bodies
 * are 100% byte-identical and whose status, modes, additions, and deletions
 * match. Copies whose Git blob OIDs differ from the anchor are deduplicated
 * only when explicitly proven banner-only equivalent in `verifiedCopyMap`.
 */
export function deduplicateIdenticalPatchCopies<
  T extends DiffFileInput & {
    readonly category: DiffFileCategory;
    readonly patchText: string;
  },
>(
  entries: readonly T[],
  options?: DeduplicatePatchCopiesOptions,
): readonly T[] {
  const verifiedCopyMap = options?.verifiedCopyMap;
  const { result: updated, repRedirect } = deduplicateByContentKey(
    entries,
    (entry) => {
      if (entry.category !== "reviewable" || !entry.patchText) return null;
      const hunkBody = extractNormalizedHunkSignature(entry.patchText);
      if (!hunkBody) return null;
      return [
        entry.status ?? "M",
        entry.oldMode ?? "",
        entry.newMode ?? "",
        String(entry.additions ?? 0),
        String(entry.deletions ?? 0),
        hunkBody,
      ].join("\0");
    },
    (anchor, candidate) => {
      const verifiedCanonical = lookupVerifiedCanonical(
        verifiedCopyMap,
        candidate.filename,
      );
      const isExplicitlyVerified =
        verifiedCanonical !== undefined &&
        verifiedCanonical === anchor.filename;
      const blobsKnown =
        hasVerifiableBlobPair(anchor.oldBlob, anchor.newBlob) &&
        hasVerifiableBlobPair(candidate.oldBlob, candidate.newBlob);
      const blobsDiffer =
        blobsKnown &&
        (anchor.oldBlob !== candidate.oldBlob ||
          anchor.newBlob !== candidate.newBlob);
      if (blobsDiffer) {
        return isExplicitlyVerified;
      }
      if (isExplicitlyVerified) return true;
      return (
        isSameCopyFamily(anchor.filename, candidate.filename) &&
        hasZeroHunkLineShift(anchor.patchText, candidate.patchText)
      );
    },
  );
  if (repRedirect.size === 0) return entries;
  return Object.freeze(
    updated.map((entry) => {
      if (
        entry.category !== "copy_unchanged" ||
        !entry.oldFilename ||
        !repRedirect.has(entry.oldFilename)
      ) {
        return entry;
      }
      return Object.freeze({
        ...entry,
        oldFilename: repRedirect.get(entry.oldFilename) ?? entry.oldFilename,
      });
    }),
  );
}
