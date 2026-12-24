import type { DiffFileCategory, DiffFileInput, DiffRiskTier } from "./diff-types.ts";
import { HUNK_HEADER_RE } from "./hunk-splitter.ts";

const GIT_BLOB_OID_RE = /^[0-9a-f]{7,64}$/u;
const ZERO_BLOB_OID_RE = /^0+$/u;
const PLUGIN_SHARED_COPY_RE = /^plugins\/[^/]+\/(.+)$/u;
const CHANGES_FRAGMENT_RE = /^\.changes\/[^/]+\/[^/]+\.md$/u;
const INERT_DOC_MD_RE = /\.md$/iu;
const NON_INERT_MD_FOLDER_RE =
  /(?:^|\/)(?:agents|commands|skills|prompts|__tests__|tests?|fixtures)\//iu;
const RELATIVE_LINK_RE = /\.\.?\//u;

export function isUniversalDocDedupeEligible(
  entry: DiffFileInput & { readonly riskTier?: DiffRiskTier | undefined },
): boolean {
  const status = entry.status ?? "M";
  if (entry.riskTier !== "C") return false;
  if (entry.oldFilename) return false;
  if (status !== "M" && status !== "A" && status !== "D") return false;
  return INERT_DOC_MD_RE.test(entry.filename) && !NON_INERT_MD_FOLDER_RE.test(entry.filename);
}

function hasRelativeLinkInChangedLines(patchText: string): boolean {
  for (const line of patchText.split("\n")) {
    if (
      (line.startsWith("+") && !line.startsWith("+++ ")) ||
      (line.startsWith("-") && !line.startsWith("--- "))
    ) {
      if (RELATIVE_LINK_RE.test(line)) return true;
    }
  }
  return false;
}

function pathDepth(filename: string): number {
  return filename.split("/").length;
}

function hasVerifiableBlobPair(oldBlob: string | undefined, newBlob: string | undefined): boolean {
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

function copyGroupScopeFor(filename: string): string {
  if (CHANGES_FRAGMENT_RE.test(filename)) return ".changes";
  const pluginMatch = PLUGIN_SHARED_COPY_RE.exec(filename);
  if (pluginMatch?.[1]) return `copy:${pluginMatch[1]}`;
  return `copy:${filename}`;
}

function isSameCopyFamily(a: string, b: string): boolean {
  return copyGroupScopeFor(a) === copyGroupScopeFor(b);
}

function lookupVerifiedCanonical(
  verifiedCopyMap: ReadonlyMap<string, string> | Readonly<Record<string, string>> | undefined,
  copyPath: string,
): string | undefined {
  if (!verifiedCopyMap) return undefined;
  if (verifiedCopyMap instanceof Map) {
    return verifiedCopyMap.get(copyPath);
  }
  const record = verifiedCopyMap as Readonly<Record<string, string>>;
  return Object.hasOwn(record, copyPath) ? record[copyPath] : undefined;
}

export function changeShapeKey(entry: DiffFileInput): string {
  return [
    entry.status ?? "M",
    entry.oldMode ?? "",
    entry.newMode ?? "",
    String(entry.additions ?? 0),
    String(entry.deletions ?? 0),
  ].join("\0");
}

function blobIdentityKey(entry: DiffFileInput): string {
  return [entry.oldBlob ?? "", entry.newBlob ?? "", changeShapeKey(entry)].join("\0");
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
    if (hasPriorHunk) {
      const oldDelta = oldStart - lastOldStart;
      const newDelta = newStart - lastNewStart;
      normalized.push(`@@ -+${oldDelta},${oldCount} ++${newDelta},${newCount} @@`);
    } else {
      hasPriorHunk = true;
      initialLineDelta = newStart - oldStart;
      normalized.push(`@@ -0,${oldCount} +0,${newCount} @@`);
    }
    lastOldStart = oldStart;
    lastNewStart = newStart;
  }

  return `delta:${initialLineDelta}\n${normalized.join("\n")}`;
}

function firstHunkOldStart(patchText: string): string | undefined {
  const header = patchText.split("\n").find((line) => line.startsWith("@@ "));
  return header === undefined ? undefined : HUNK_HEADER_RE.exec(header)?.[1];
}

function hasZeroHunkLineShift(anchorPatch: string, candidatePatch: string): boolean {
  const anchorStart = firstHunkOldStart(anchorPatch);
  const candidateStart = firstHunkOldStart(candidatePatch);
  if (anchorStart === undefined || candidateStart === undefined) return false;
  return Number.parseInt(anchorStart, 10) === Number.parseInt(candidateStart, 10);
}

function assignBucketRepresentatives<T extends { readonly filename: string }>(
  bucket: readonly T[],
  canGroup: (anchor: T, candidate: T) => boolean,
  repByFile: Map<string, string>,
): void {
  const sorted = [...bucket].sort((a, b) => compareRepresentativePaths(a.filename, b.filename));
  const anchors: T[] = [];
  for (const candidate of sorted) {
    const matchingAnchor = anchors.find((anchor) => canGroup(anchor, candidate));
    if (matchingAnchor) {
      repByFile.set(candidate.filename, matchingAnchor.filename);
    } else {
      anchors.push(candidate);
    }
  }
}

function deduplicateByContentKey<
  T extends {
    readonly filename: string;
    readonly oldFilename?: string | null | undefined;
    readonly category: DiffFileCategory;
  },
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
    if (entry.oldFilename) continue;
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
    if (bucket.length >= 2) {
      assignBucketRepresentatives(bucket, canGroup, repByFile);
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

export function deduplicateSyncedPluginCopies<
  T extends DiffFileInput & { readonly category: DiffFileCategory },
>(entries: readonly T[]): readonly T[] {
  return deduplicateByContentKey(entries, (entry) =>
    entry.category === "reviewable" && hasVerifiableBlobPair(entry.oldBlob, entry.newBlob)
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

export function deduplicateIdenticalPatchCopies<
  T extends DiffFileInput & {
    readonly category: DiffFileCategory;
    readonly riskTier?: DiffRiskTier | undefined;
    readonly patchText: string;
  },
>(entries: readonly T[], options?: DeduplicatePatchCopiesOptions): readonly T[] {
  const verifiedCopyMap = options?.verifiedCopyMap;
  const seenShapes = new Set<string>();
  const repeatedShapes = new Set<string>();
  for (const entry of entries) {
    if (entry.category !== "reviewable" || !entry.patchText) continue;
    const shape = changeShapeKey(entry);
    (seenShapes.has(shape) ? repeatedShapes : seenShapes).add(shape);
  }
  const { result: updated, repRedirect } = deduplicateByContentKey(
    entries,
    (entry) => {
      if (entry.category !== "reviewable" || !entry.patchText) return null;
      const shape = changeShapeKey(entry);
      if (!repeatedShapes.has(shape)) return null;
      const hunkBody = extractNormalizedHunkSignature(entry.patchText);
      if (!hunkBody) return null;
      return `${shape}\0${hunkBody}`;
    },
    (anchor, candidate) => {
      if (lookupVerifiedCanonical(verifiedCopyMap, candidate.filename) === anchor.filename) {
        return true;
      }
      if (isUniversalDocDedupeEligible(anchor) && isUniversalDocDedupeEligible(candidate)) {
        return (
          !hasRelativeLinkInChangedLines(anchor.patchText) ||
          pathDepth(anchor.filename) === pathDepth(candidate.filename)
        );
      }
      const blobsDiffer =
        hasVerifiableBlobPair(anchor.oldBlob, anchor.newBlob) &&
        hasVerifiableBlobPair(candidate.oldBlob, candidate.newBlob) &&
        (anchor.oldBlob !== candidate.oldBlob || anchor.newBlob !== candidate.newBlob);
      return (
        !blobsDiffer &&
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
