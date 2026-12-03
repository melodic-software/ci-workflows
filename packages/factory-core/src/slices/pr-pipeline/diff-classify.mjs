/**
 * Pure diff file classification, rename/copy/generated deduplication, and dynamic turn sizing.
 * Zero Node builtins, zero I/O.
 */

export const TIER2_MAX_FILES_FOR_FETCH = 300;

const TIER_A_PATTERNS = [
  /^\.github\/(?:workflows|actions|scripts|prompts)\//u,
  /^\.claude\//u,
  /(?:^|\/)(?:AGENTS|CLAUDE|SKILL)\.md$/u,
  /^packages\/factory-core\/src\/slices\/[^/]+\/(?:[^/]+\.md|[^/]+\.(?:manifest|schema)\.json)$/u,
  /(?:^|\/).*(?:security|auth|rbac|oauth|token|secret|sandbox|permission|trust|zizmor|gitleaks|billing|cost|runner|pulumi|terraform|bicep|azure|iac|quota|migration|\.sql$)/iu,
  /(?:^|\/)(?:schemas\/|\.factory\.json$|package\.json$|tsconfig\.json$|pyproject\.toml$|Cargo\.toml$|go\.mod$|lefthook[^/]*$)/u,
  /(?:^|\/)(?:src\/index\.|index\.|cli\.|main\.|server\.|app\.|bin\/)/u,
];

const GENERATED_OR_MEDIA_PATTERNS = [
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

/**
 * Clamp shard `maxTurns` to `[20, 35]` via `15 + ceil(files / 4)`.
 * @param {number} fileCount
 * @returns {number}
 */
export function computeDynamicMaxTurns(fileCount) {
  const n = Math.max(0, Number.isFinite(fileCount) ? fileCount : 0);
  return Math.min(35, Math.max(20, 15 + Math.ceil(n / 4)));
}

/** @param {string} filename @returns {string} */
function directoryGroupFor(filename) {
  const parts = filename.split("/").filter(Boolean);
  if (parts.length <= 1) return ".";
  if (parts.length === 2) return parts[0] ?? ".";
  return `${parts[0]}/${parts[1]}`;
}

/**
 * Classify one diff entry into risk tier (`A` | `B` | `C`) and review category.
 * @param {{
 *   readonly filename: string;
 *   readonly status?: string;
 *   readonly additions?: number;
 *   readonly deletions?: number;
 *   readonly isBinary?: boolean;
 *   readonly isSubmodule?: boolean;
 * }} entry
 */
export function classifyDiffFile(entry) {
  const filename = entry.filename;
  const status = String(entry.status ?? "M");
  const additions = entry.additions ?? 0;
  const deletions = entry.deletions ?? 0;
  const changes = additions + deletions;
  const isTierA = TIER_A_PATTERNS.some((re) => re.test(filename));
  const riskTier = isTierA
    ? /** @type {const} */ ("A")
    : TIER_C_PATTERNS.some((re) => re.test(filename)) ||
        GENERATED_OR_MEDIA_PATTERNS.some((re) => re.test(filename))
      ? /** @type {const} */ ("C")
      : /** @type {const} */ ("B");

  /** @type {"reviewable" | "pure_rename" | "copy_unchanged" | "generated_or_media" | "binary" | "submodule"} */
  let category = "reviewable";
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
    GENERATED_OR_MEDIA_PATTERNS.some((re) => re.test(filename))
  ) {
    category = "generated_or_media";
  }

  return {
    riskTier,
    category,
    directoryGroup: directoryGroupFor(filename),
  };
}

/**
 * Merge and deduplicate `git diff --raw` and `git diff --numstat` records.
 * @param {readonly import("./diff-parser.mjs").GitRawEntry[]} rawEntries
 * @param {readonly import("./diff-parser.mjs").GitNumstatEntry[]} numstatEntries
 */
export function mergeRawAndNumstat(rawEntries, numstatEntries) {
  /** @type {Map<string, import("./diff-parser.mjs").GitNumstatEntry>} */
  const numstatByPath = new Map();
  for (const n of numstatEntries) {
    if (!numstatByPath.has(n.path)) numstatByPath.set(n.path, n);
  }
  /** @type {Map<string, any>} */
  const merged = new Map();
  for (const r of rawEntries) {
    if (merged.has(r.path)) continue;
    const ns = numstatByPath.get(r.path);
    merged.set(r.path, {
      filename: r.path,
      oldFilename: r.oldPath ?? ns?.oldPath ?? null,
      status: r.status || "M",
      additions: ns?.additions ?? 0,
      deletions: ns?.deletions ?? 0,
      changes: (ns?.additions ?? 0) + (ns?.deletions ?? 0),
      isBinary: ns?.isBinary ?? false,
      isSubmodule: r.newMode === "160000" || r.oldMode === "160000",
    });
  }
  for (const ns of numstatEntries) {
    if (merged.has(ns.path)) continue;
    merged.set(ns.path, {
      filename: ns.path,
      oldFilename: ns.oldPath,
      status: ns.oldPath ? "R100" : "M",
      additions: ns.additions,
      deletions: ns.deletions,
      changes: ns.additions + ns.deletions,
      isBinary: ns.isBinary,
      isSubmodule: false,
    });
  }
  return [...merged.values()];
}

/**
 * Choose which paths need `git diff` patch extraction before partitioning.
 * @param {readonly any[]} rawOrMergedFiles
 * @returns {{ readonly pathsToFetch: string[]; readonly preclassifiedTier3: boolean }}
 */
export function selectPathsForPatchFetch(rawOrMergedFiles) {
  const classified = rawOrMergedFiles.map((f) => ({
    ...f,
    ...classifyDiffFile(f),
  }));
  const reviewable = classified.filter((f) => f.category === "reviewable");
  const preclassifiedTier3 = reviewable.length > TIER2_MAX_FILES_FOR_FETCH;
  if (!preclassifiedTier3) {
    return {
      pathsToFetch: reviewable.map((f) => f.filename),
      preclassifiedTier3: false,
    };
  }
  const tierA = reviewable.filter((f) => f.riskTier === "A");
  const tierB = reviewable
    .filter((f) => f.riskTier === "B")
    .slice(0, TIER2_MAX_FILES_FOR_FETCH);
  const tierC = reviewable.filter((f) => f.riskTier === "C").slice(0, 60);
  const seen = new Set();
  const pathsToFetch = [];
  for (const item of [...tierA, ...tierB, ...tierC]) {
    if (!seen.has(item.filename)) {
      seen.add(item.filename);
      pathsToFetch.push(item.filename);
    }
  }
  return { pathsToFetch, preclassifiedTier3: true };
}
