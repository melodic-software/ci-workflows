import {
  changeShapeKey,
  type DeduplicatePatchCopiesOptions,
  deduplicateIdenticalPatchCopies,
  deduplicateSyncedPluginCopies,
  isUniversalDocDedupeEligible,
} from "./diff-dedupe.ts";
import type { GitNumstatEntry, GitRawEntry } from "./diff-parser.ts";
import type { DiffFileCategory, DiffFileInput, DiffRiskTier } from "./diff-types.ts";

export {
  type DeduplicatePatchCopiesOptions,
  type DiffFileCategory,
  type DiffFileInput,
  type DiffRiskTier,
  deduplicateIdenticalPatchCopies,
  deduplicateSyncedPluginCopies,
};

export const TIER2_MAX_FILES_FOR_FETCH = 300;
const TIER_C_DEDUPE_MAX_FETCH = 2000;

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
  readonly isMarkedVendored?: boolean | undefined;
  readonly isSkippedPath?: boolean | undefined;
  readonly comesFromSkippedPath?: boolean | undefined;
  readonly isProtectedPath?: boolean | undefined;
}

const CONTROL_PATTERNS = [
  /^docs\/review\//iu,
  /^\.github\/(?:workflows|actions|scripts|prompts)\//u,
  /(?:^|\/)\.(?:agents|claude|codex|cursor|gemini)\//iu,
  /(?:^|\/)(?:AGENTS(?:\.override)?|CLAUDE(?:\.local)?|GEMINI|SKILL)\.md$/iu,
  /(?:^|\/)\.mcp\.json$/iu,
];

const TIER_A_PATTERNS = [
  ...CONTROL_PATTERNS,
  /^vendor\/playwright\//u,
  /^packages\/automation-core\/src\/capabilities\/[^/]+\/(?:[^/]+\.md|[^/]+\.(?:manifest|schema)\.json)$/u,
  /(?:^|\/).*(?:security|auth|rbac|oauth|token|secret|sandbox|permission|trust|zizmor|gitleaks|billing|cost|runner|pulumi|terraform|bicep|azure|iac|quota|migration|\.sql$)/iu,
  /(?:^|\/)(?:schemas\/|(?:\.github\/)?automation\.json$|package\.json$|tsconfig\.json$|pyproject\.toml$|Cargo\.toml$|go\.mod$|lefthook[^/]*$)/u,
  /(?:^|\/)(?:src\/index\.|index\.|cli\.|main\.|server\.|app\.|bin\/)/u,
];

const GENERATED_MEDIA_PATTERNS = [
  /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|uv\.lock|Cargo\.lock|poetry\.lock|Gemfile\.lock|go\.sum|composer\.lock|packages\.lock\.json)$/u,
  /(?:^|\/)(?:dist|build|node_modules|coverage)\//u,
  /\.(?:min\.js|min\.css|map|snap|generated\.[^/]+|pb\.go)$/iu,
  /\.(?:png|jpe?g|gif|webp|ico|woff2?|ttf|eot|mp3|wav|ogg|opus|flac|mp4|pdf|zip|tar|gz|tgz|wasm|exe|dll|so|dylib)$/iu,
];

const VENDOR_FOLDER = /(?:^|\/)vendor\//u;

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

function contentCategoryFor(entry: DiffFileInput): DiffFileCategory {
  const { filename, isMarkedVendored, isSkippedPath } = entry;
  if (GENERATED_MEDIA_PATTERNS.some((re) => re.test(filename))) return "generated_media";
  if (isMarkedVendored && VENDOR_FOLDER.test(filename)) return "marked_vendored";
  return isSkippedPath ? "skipped_path" : "reviewable";
}

export const isControlPath = (name: string): boolean =>
  CONTROL_PATTERNS.some((re) => re.test(name));

export const movesIntoControl = ({ status, isProtectedPath, filename }: DiffFileInput): boolean =>
  /^[RC]/u.test(status ?? "") && (Boolean(isProtectedPath) || isControlPath(filename));

function categoryFor(entry: DiffFileInput, contentCategory: DiffFileCategory): DiffFileCategory {
  const status = String(entry.status ?? "M");
  const isUnchanged = (entry.additions ?? 0) + (entry.deletions ?? 0) === 0;
  if (entry.isSubmodule) return "submodule";
  if (entry.isBinary) return "binary";
  if (movesIntoControl(entry)) return contentCategory;
  if (status.startsWith("C") && isUnchanged) return "copy_unchanged";
  if (status.startsWith("R") && isUnchanged) return "pure_rename";
  return contentCategory;
}

export function classifyDiffFile(entry: DiffFileInput): DiffFileClassification {
  const { filename } = entry;
  const isTierA = TIER_A_PATTERNS.some((re) => re.test(filename));
  const contentCategory = isTierA ? "reviewable" : contentCategoryFor(entry);
  const riskTier: DiffRiskTier = isTierA
    ? "A"
    : contentCategory !== "reviewable" || TIER_C_PATTERNS.some((re) => re.test(filename))
      ? "C"
      : "B";

  return Object.freeze({
    riskTier,
    category: categoryFor(entry, contentCategory),
    directoryGroup: directoryGroupFor(filename),
  });
}

function combineRawRecord(r: GitRawEntry, ns: GitNumstatEntry | undefined): CombinedDiffFile {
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

const isShownAsEditOfOldName = (file: DiffFileInput): boolean =>
  /^R/u.test(file.status ?? "") &&
  (file.deletions ?? 0) > 0 &&
  !movesIntoControl(file) &&
  !file.comesFromSkippedPath;

/** Adds the old name in front of a renamed file, so that git can show its removed lines. */
export function withRenameSources(
  entries: readonly DiffFileInput[],
  paths: readonly string[],
): readonly string[] {
  const byName = new Map(entries.map((entry) => [entry.filename, entry]));
  return paths.flatMap((name) => {
    const file = byName.get(name);
    return file?.oldFilename && isShownAsEditOfOldName(file) ? [file.oldFilename, name] : [name];
  });
}

export function selectPathsForPatchFetch(entries: readonly DiffFileInput[]): {
  readonly pathsToFetch: readonly string[];
  readonly preclassifiedTier3: boolean;
} {
  const classified = deduplicateSyncedPluginCopies(
    entries.map((f) => ({ ...f, ...classifyDiffFile(f) })),
  );
  const reviewable = classified.filter((f) => f.category === "reviewable");
  if (reviewable.length <= TIER2_MAX_FILES_FOR_FETCH) {
    return Object.freeze({
      pathsToFetch: Object.freeze(reviewable.map((f) => f.filename)),
      preclassifiedTier3: false,
    });
  }
  const tierA = reviewable.filter((f) => f.riskTier === "A");
  const tierB = reviewable.filter((f) => f.riskTier === "B");
  const tierC = reviewable.filter((f) => f.riskTier === "C");
  const eligibleDocTierC = tierC.filter((f) => isUniversalDocDedupeEligible(f));
  const nonEligibleTierCCount = tierC.length - eligibleDocTierC.length;
  const distinctDocShapes = new Set(eligibleDocTierC.map((f) => changeShapeKey(f))).size;
  if (
    reviewable.length <= TIER_C_DEDUPE_MAX_FETCH &&
    tierA.length + tierB.length + nonEligibleTierCCount + distinctDocShapes <=
      TIER2_MAX_FILES_FOR_FETCH
  ) {
    return Object.freeze({
      pathsToFetch: Object.freeze(reviewable.map((f) => f.filename)),
      preclassifiedTier3: false,
    });
  }
  const pathsToFetch = [
    ...new Set(
      [...tierA, ...tierB.slice(0, TIER2_MAX_FILES_FOR_FETCH), ...tierC.slice(0, 60)].map(
        (f) => f.filename,
      ),
    ),
  ];
  return Object.freeze({ pathsToFetch: Object.freeze(pathsToFetch), preclassifiedTier3: true });
}
