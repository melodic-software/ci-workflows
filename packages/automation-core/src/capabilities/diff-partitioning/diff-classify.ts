/**
 * Pure diff file classification, rename/copy/generated deduplication, and dynamic turn sizing.
 * Zero Node builtins, zero I/O.
 */

import type { GitNumstatEntry, GitRawEntry } from "./diff-parser.ts";

export const TIER2_MAX_FILES_FOR_FETCH = 300;

export type DiffRiskTier = "A" | "B" | "C";

export type DiffFileCategory =
  | "reviewable"
  | "pure_rename"
  | "copy_unchanged"
  | "generated_media"
  | "binary"
  | "submodule";

export interface DiffFileInput {
  readonly filename: string;
  readonly oldFilename?: string | null | undefined;
  readonly status?: string | undefined;
  readonly oldMode?: string | undefined;
  readonly newMode?: string | undefined;
  readonly oldBlob?: string | undefined;
  readonly newBlob?: string | undefined;
  readonly additions?: number | undefined;
  readonly deletions?: number | undefined;
  readonly changes?: number | undefined;
  readonly isBinary?: boolean | undefined;
  readonly isSubmodule?: boolean | undefined;
}

export interface DiffFileClassification {
  readonly riskTier: DiffRiskTier;
  readonly category: DiffFileCategory;
  readonly directoryGroup: string;
}

export interface CombinedDiffFile {
  readonly filename: string;
  readonly oldFilename: string | null;
  readonly status: string;
  readonly oldMode: string;
  readonly newMode: string;
  readonly oldBlob: string;
  readonly newBlob: string;
  readonly additions: number;
  readonly deletions: number;
  readonly changes: number;
  readonly isBinary: boolean;
  readonly isSubmodule: boolean;
}

const TIER_A_PATTERNS = [
  /^\.github\/(?:workflows|actions|scripts|prompts)\//u,
  /^\.claude\//u,
  /(?:^|\/)(?:AGENTS|CLAUDE|SKILL)\.md$/u,
  /^packages\/automation-core\/src\/capabilities\/[^/]+\/(?:[^/]+\.md|[^/]+\.(?:manifest|schema)\.json)$/u,
  /(?:^|\/).*(?:security|auth|rbac|oauth|token|secret|sandbox|permission|trust|zizmor|gitleaks|billing|cost|runner|pulumi|terraform|bicep|azure|iac|quota|migration|\.sql$)/iu,
  /(?:^|\/)(?:schemas\/|(?:\.github\/)?automation\.json$|package\.json$|tsconfig\.json$|pyproject\.toml$|Cargo\.toml$|go\.mod$|lefthook[^/]*$)/u,
  /(?:^|\/)(?:src\/index\.|index\.|cli\.|main\.|server\.|app\.|bin\/)/u,
];

const GENERATED_MEDIA_PATTERNS = [
  /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|uv\.lock|Cargo\.lock|poetry\.lock|Gemfile\.lock|go\.sum|composer\.lock|packages\.lock\.json)$/u,
  /(?:^|\/)(?:dist|build|vendor|node_modules|coverage)\//u,
  /\.(?:min\.js|min\.css|map|snap|generated\.[^/]+|pb\.go)$/iu,
  /\.(?:png|jpe?g|gif|webp|ico|woff2?|ttf|eot|mp3|wav|ogg|opus|flac|mp4|pdf|zip|tar|gz|tgz|wasm|exe|dll|so|dylib)$/iu,
];

const TIER_C_PATTERNS = [
  /^(?:docs|\.changes)\//u,
  /(?:^|\/)(?:README|CHANGELOG|LICENSE)[^/]*$/iu,
  /\.md$/iu,
  /(?:^|\/)(?:__tests__|tests?|fixtures)\//u,
  /\.(?:test|spec)\.[^/]+$/iu,
  /(?:^|\/)test_[^/]+\.py$/u,
];

function directoryGroupFor(filename: string): string {
  const parts = filename.split("/").filter(Boolean);
  if (parts.length <= 1) return ".";
  if (parts.length === 2) return parts[0] ?? ".";
  return `${parts[0]}/${parts[1]}`;
}

/** Classify one diff entry into risk tier (`A` | `B` | `C`) and review category. */
export function classifyDiffFile(entry: DiffFileInput): DiffFileClassification {
  const filename = entry.filename;
  const status = String(entry.status ?? "M");
  const additions = entry.additions ?? 0;
  const deletions = entry.deletions ?? 0;
  const changes = additions + deletions;
  const isTierA = TIER_A_PATTERNS.some((re) => re.test(filename));
  const riskTier: DiffRiskTier = isTierA
    ? "A"
    : TIER_C_PATTERNS.some((re) => re.test(filename)) ||
        GENERATED_MEDIA_PATTERNS.some((re) => re.test(filename))
      ? "C"
      : "B";

  let category: DiffFileCategory = "reviewable";
  if (entry.isSubmodule) {
    category = "submodule";
  } else if (entry.isBinary) {
    category = "binary";
  } else if (status.startsWith("C") && changes === 0) {
    category = "copy_unchanged";
  } else if (status.startsWith("R") && changes === 0) {
    category = "pure_rename";
  } else if (
    !isTierA &&
    GENERATED_MEDIA_PATTERNS.some((re) => re.test(filename))
  ) {
    category = "generated_media";
  }

  return Object.freeze({
    riskTier,
    category,
    directoryGroup: directoryGroupFor(filename),
  });
}

function combineRawRecord(
  r: GitRawEntry,
  ns: GitNumstatEntry | undefined,
): CombinedDiffFile {
  const additions = ns?.additions ?? 0;
  const deletions = ns?.deletions ?? 0;
  return Object.freeze({
    filename: r.path,
    oldFilename: r.oldPath ?? ns?.oldPath ?? null,
    status: r.status || "M",
    oldMode: r.oldMode || "",
    newMode: r.newMode || "",
    oldBlob: r.oldBlob || "",
    newBlob: r.newBlob || "",
    additions,
    deletions,
    changes: additions + deletions,
    isBinary: ns?.isBinary ?? false,
    isSubmodule: r.newMode === "160000" || r.oldMode === "160000",
  });
}

function fromStandaloneNumstat(ns: GitNumstatEntry): CombinedDiffFile {
  return Object.freeze({
    filename: ns.path,
    oldFilename: ns.oldPath,
    status: ns.oldPath ? "R100" : "M",
    oldMode: "",
    newMode: "",
    oldBlob: "",
    newBlob: "",
    additions: ns.additions,
    deletions: ns.deletions,
    changes: ns.additions + ns.deletions,
    isBinary: ns.isBinary,
    isSubmodule: false,
  });
}

/** Combine and deduplicate `git diff --raw` and `git diff --numstat` records. */
export function combineDiffNumstat(
  rawEntries: readonly GitRawEntry[],
  numstatEntries: readonly GitNumstatEntry[],
): readonly CombinedDiffFile[] {
  const numstatByPath = new Map<string, GitNumstatEntry>();
  for (const n of numstatEntries) {
    if (!numstatByPath.has(n.path)) numstatByPath.set(n.path, n);
  }
  const combined = new Map<string, CombinedDiffFile>();
  for (const r of rawEntries) {
    if (!combined.has(r.path)) {
      combined.set(r.path, combineRawRecord(r, numstatByPath.get(r.path)));
    }
  }
  for (const ns of numstatEntries) {
    if (!combined.has(ns.path)) {
      combined.set(ns.path, fromStandaloneNumstat(ns));
    }
  }
  return Object.freeze([...combined.values()]);
}

const PLUGIN_SHARED_COPY_RE = /^plugins\/[^/]+\/(.+)$/u;
const GIT_BLOB_OID_RE = /^[0-9a-f]{7,64}$/u;
const ZERO_BLOB_OID_RE = /^0+$/u;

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

/**
 * Mark `plugins/<plugin>/<canonicalPath>` entries whose pre- and post-change
 * Git blob OIDs and file metadata match `<canonicalPath>` in the same PR as
 * `copy_unchanged`. Shared by `selectPathsForPatchFetch` and `partitionPrDiff`
 * so patch selection and partitioning stay in lockstep.
 */
export function deduplicateSyncedPluginCopies<
  T extends DiffFileInput & { readonly category: DiffFileCategory },
>(entries: readonly T[]): readonly T[] {
  const canonicalByPath = new Map<string, T>();
  for (const entry of entries) {
    if (
      entry.category === "reviewable" &&
      hasVerifiableBlobPair(entry.oldBlob, entry.newBlob)
    ) {
      canonicalByPath.set(entry.filename, entry);
    }
  }
  if (canonicalByPath.size === 0) return entries;

  return Object.freeze(
    entries.map((entry) => {
      if (
        entry.category !== "reviewable" ||
        !hasVerifiableBlobPair(entry.oldBlob, entry.newBlob)
      ) {
        return entry;
      }
      const match = PLUGIN_SHARED_COPY_RE.exec(entry.filename);
      if (!match?.[1]) return entry;
      const canonical = canonicalByPath.get(match[1]);
      if (!canonical) return entry;
      const sameIdentity =
        entry.oldBlob === canonical.oldBlob &&
        entry.newBlob === canonical.newBlob &&
        (entry.status ?? "M") === (canonical.status ?? "M") &&
        (entry.oldMode ?? "") === (canonical.oldMode ?? "") &&
        (entry.newMode ?? "") === (canonical.newMode ?? "") &&
        (entry.additions ?? 0) === (canonical.additions ?? 0) &&
        (entry.deletions ?? 0) === (canonical.deletions ?? 0);
      if (!sameIdentity) return entry;
      return Object.freeze({
        ...entry,
        category: "copy_unchanged" as const,
        oldFilename: canonical.filename,
      });
    }),
  );
}

/** Choose which paths need `git diff` patch extraction before partitioning. */
export function selectPathsForPatchFetch(entries: readonly DiffFileInput[]): {
  readonly pathsToFetch: readonly string[];
  readonly preclassifiedTier3: boolean;
} {
  const classified = deduplicateSyncedPluginCopies(
    entries.map((f) => ({
      ...f,
      ...classifyDiffFile(f),
    })),
  );
  const reviewable = classified.filter((f) => f.category === "reviewable");
  const preclassifiedTier3 = reviewable.length > TIER2_MAX_FILES_FOR_FETCH;
  if (!preclassifiedTier3) {
    return Object.freeze({
      pathsToFetch: Object.freeze(reviewable.map((f) => f.filename)),
      preclassifiedTier3: false,
    });
  }
  const tierA = reviewable.filter((f) => f.riskTier === "A");
  const tierB = reviewable
    .filter((f) => f.riskTier === "B")
    .slice(0, TIER2_MAX_FILES_FOR_FETCH);
  const tierC = reviewable.filter((f) => f.riskTier === "C").slice(0, 60);
  const seen = new Set<string>();
  const pathsToFetch: string[] = [];
  for (const item of [...tierA, ...tierB, ...tierC]) {
    if (!seen.has(item.filename)) {
      seen.add(item.filename);
      pathsToFetch.push(item.filename);
    }
  }
  return Object.freeze({
    pathsToFetch: Object.freeze(pathsToFetch),
    preclassifiedTier3: true,
  });
}
