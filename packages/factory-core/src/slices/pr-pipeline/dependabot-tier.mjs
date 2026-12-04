/**
 * Pure Policy Pass: classifies Dependabot pull requests into `auto` vs `review` tier
 * against the organization `dependabot-policy/policy.json` and optional `.factory.json`
 * overrides. Zero Node builtins, zero I/O, zero hardcoded org/repo names or numeric IDs.
 */

import {
  BRANCH_TO_POLICY_ECOSYSTEM,
  findMetadataMismatch,
  parseDependabotCommitMetadata,
  verifyDependabotCommits,
} from "./dependabot-metadata.mjs";

export { parseDependabotCommitMetadata };

const ACTIONS_ECOSYSTEM = "github-actions";
const PACKAGE_ECOSYSTEMS = new Set(["npm", "pip", "uv", "nuget"]);
const AUTO_UPDATE_TYPES = new Set([
  "version-update:semver-patch",
  "version-update:semver-minor",
]);

export const DEPENDABOT_PROTECTED_PATH_PATTERNS = Object.freeze([
  /^\.github\//iu,
  /^\.git\//iu,
  /^\.claude\//iu,
  /^\.githooks\//iu,
  /^\.factory\.json$/iu,
  /^(?:.*\/)?CODEOWNERS$/iu,
  /^(?:.*\/)?\.gitmodules$/iu,
  /^\.?lefthook\.yml$/iu,
  /^docs\/conventions\/pr-pipeline\.yaml$/iu,
]);

/** @param {unknown} value */
const isObject = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** @param {unknown} value */
const isStringList = (value) =>
  Array.isArray(value) &&
  value.every((entry) => typeof entry === "string" && entry.length > 0);

/** @param {string} glob */
const globToRegExp = (glob) =>
  new RegExp(
    `^${glob
      .split("*")
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"))
      .join(".*")}$`,
    "u",
  );

/** @param {string} raw */
function normalizeRepoPath(raw) {
  return String(raw ?? "")
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\.\//u, "");
}

/** @param {string} filePath @param {string} directory */
function fileInDirectory(filePath, directory) {
  const want = String(directory ?? "").replace(/^\/+|\/+$/gu, "");
  const idx = filePath.lastIndexOf("/");
  const dir = idx >= 0 ? filePath.slice(0, idx) : "";
  return /[*?]/u.test(want) ? globToRegExp(want).test(dir) : dir === want;
}

/** @param {{ prevVersion?: string; newVersion?: string }} update @param {boolean} own */
function breaksBelowOne(update, own) {
  const prev = /^v?(\d+)\.(\d+)/u.exec(String(update?.prevVersion ?? ""));
  if (prev?.[1] !== "0") return false;
  const next = /^v?(\d+)\.(\d+)/u.exec(String(update?.newVersion ?? ""));
  return next === null || next[1] !== "0" || (!own && next[2] !== prev[2]);
}

/**
 * Find protected paths touched by a pull request's file list.
 * @param {readonly { filename?: string; path?: string; previousFilename?: string; previous_filename?: string }[]} files
 * @param {readonly string[]} extraPrefixes
 * @returns {string[]}
 */
export function findDependabotProtectedPaths(files, extraPrefixes = []) {
  const prefixes = extraPrefixes
    .map((p) => normalizeRepoPath(p).toLowerCase())
    .filter(Boolean);
  /** @type {string[]} */
  const matched = [];
  const seen = new Set();
  for (const file of files) {
    const candidates = [
      file?.filename,
      file?.path,
      file?.previousFilename,
      file?.previous_filename,
    ]
      .filter((v) => typeof v === "string" && v.trim() !== "")
      .map(normalizeRepoPath);
    for (const p of candidates) {
      if (seen.has(p)) continue;
      const lower = p.toLowerCase();
      const isProtected =
        DEPENDABOT_PROTECTED_PATH_PATTERNS.some((re) => re.test(p)) ||
        prefixes.some((prefix) => lower === prefix || lower.startsWith(prefix));
      if (isProtected) {
        seen.add(p);
        matched.push(p);
      }
    }
  }
  return matched;
}

/**
 * Validate and normalize the standards `dependabot-policy/policy.json` object.
 * @param {unknown} policy
 */
function parseStandardsPolicy(policy) {
  if (!isObject(policy) || !isObject(policy.autoMerge)) {
    return { error: "policy-missing-autoMerge" };
  }
  const autoMerge = policy.autoMerge;
  const publishers = autoMerge.publishers;
  const ecosystems = autoMerge.ecosystems;
  const reviewOnly = autoMerge.reviewOnly ?? [];
  const fastTrack = policy.fastTrack ?? {};
  const actionFastTrack = fastTrack["github-actions"] ?? [];
  const ownFastTrack = fastTrack.own ?? [];
  if (
    !isObject(publishers) ||
    !isStringList(ecosystems) ||
    !Array.isArray(reviewOnly) ||
    !reviewOnly.every(
      (entry) =>
        isObject(entry) &&
        typeof entry.repository === "string" &&
        typeof entry.dependency === "string",
    ) ||
    !isObject(fastTrack) ||
    !isStringList(actionFastTrack) ||
    !isStringList(ownFastTrack)
  ) {
    return { error: "policy-schema-invalid" };
  }
  const autoPublishers = Object.keys(publishers).filter(
    (key) => isObject(publishers[key]) && publishers[key].tier === "auto",
  );
  return {
    ecosystems: new Set(
      ecosystems.map(
        (eco) =>
          BRANCH_TO_POLICY_ECOSYSTEM[
            /** @type {keyof typeof BRANCH_TO_POLICY_ECOSYSTEM} */ (eco)
          ] ?? eco,
      ),
    ),
    publisherAllowlist: [
      ...new Set([...autoPublishers, ...actionFastTrack, ...ownFastTrack]),
    ].map(globToRegExp),
    ownPatterns: ownFastTrack.map(globToRegExp),
    reviewOnly,
    excludeSemverMajor: autoMerge.excludeSemverMajor !== false,
  };
}

/**
 * Classify a pull request into `not-dependabot`, `auto`, or `review` tier.
 * Fails closed to `review` whenever policy, files, commits, or metadata are incomplete.
 * @param {{
 *   readonly repository: string;
 *   readonly pr: {
 *     readonly authorLogin?: string;
 *     readonly authorId?: number;
 *     readonly title?: string;
 *     readonly body?: string;
 *     readonly headSha?: string;
 *     readonly headRef?: string;
 *   };
 *   readonly commits?: readonly any[];
 *   readonly commitsTruncated?: boolean;
 *   readonly files?: readonly any[];
 *   readonly filesTruncated?: boolean;
 *   readonly policy?: unknown;
 *   readonly policyError?: string;
 *   readonly overrides?: {
 *     readonly autoTierEnabled?: boolean;
 *     readonly reviewOnlyDependencies?: readonly string[];
 *     readonly protectedPathPrefixes?: readonly string[];
 *   };
 *   readonly dependabotLogin?: string;
 *   readonly expectedDependabotId?: number;
 *   readonly expectedWebFlowId?: number;
 * }} input
 */
export function classifyDependabotPr(input) {
  const dependabotLogin = input.dependabotLogin || "dependabot[bot]";
  const authorLogin = String(input.pr?.authorLogin ?? "").toLowerCase();
  const loginMatch = authorLogin === dependabotLogin.toLowerCase();
  const idMatch = Number.isInteger(input.expectedDependabotId)
    ? input.pr?.authorId === input.expectedDependabotId
    : true;
  if (!loginMatch || !idMatch) {
    return Object.freeze({
      isDependabot: false,
      tier: /** @type {"not-dependabot"} */ ("not-dependabot"),
      skipAiReview: false,
      reasons: Object.freeze([]),
      updates: Object.freeze([]),
      protectedFiles: Object.freeze([]),
    });
  }

  /** @type {string[]} */
  const reasons = [];
  const overrides = input.overrides ?? {};
  if (overrides.autoTierEnabled === false) {
    reasons.push("auto-tier-disabled-by-config");
  }

  const files = Array.isArray(input.files) ? input.files : [];
  const filePaths = files.flatMap((f) =>
    [f?.filename, f?.path, f?.previousFilename, f?.previous_filename]
      .filter((v) => typeof v === "string" && v.trim() !== "")
      .map(normalizeRepoPath),
  );
  const protectedFiles = findDependabotProtectedPaths(
    files,
    overrides.protectedPathPrefixes ?? [],
  );
  if (input.filesTruncated === true || files.length === 0) {
    reasons.push("files-unavailable-or-truncated");
  }
  for (const p of protectedFiles) reasons.push(`protected-path:${p}`);

  if (input.policyError) reasons.push(`policy-unreadable:${input.policyError}`);
  const parsedPolicy = input.policyError
    ? { error: input.policyError }
    : parseStandardsPolicy(input.policy);
  if ("error" in parsedPolicy && !input.policyError) {
    reasons.push(String(parsedPolicy.error));
  }

  const commits = Array.isArray(input.commits) ? input.commits : [];
  const commitErr = verifyDependabotCommits({
    commits,
    commitsTruncated: input.commitsTruncated,
    headSha: String(input.pr?.headSha ?? ""),
    dependabotLogin,
    expectedDependabotId: input.expectedDependabotId,
    expectedWebFlowId: input.expectedWebFlowId,
  });
  if (commitErr) reasons.push(commitErr);

  const headCommit = commits.at(-1);
  const headMessage = headCommit?.message ?? headCommit?.commit?.message ?? "";
  const updates =
    parseDependabotCommitMetadata(headMessage, input.pr?.headRef) ?? [];
  if (updates.length === 0) {
    reasons.push("unreadable-dependabot-metadata");
  } else {
    const mismatch = findMetadataMismatch(input.pr ?? {}, updates);
    if (mismatch) reasons.push(`metadata-mismatch:${mismatch}`);
  }

  if (!("error" in parsedPolicy) && updates.length > 0) {
    const repoLower = String(input.repository ?? "").toLowerCase();
    const overrideReviewOnly = new Set(overrides.reviewOnlyDependencies ?? []);
    for (const update of updates) {
      const name = update.dependencyName;
      const eco = update.packageEcosystem;
      if (!parsedPolicy.ecosystems.has(eco)) {
        reasons.push(`ecosystem-not-allowed:${eco}`);
      }
      if (overrideReviewOnly.has(name)) {
        reasons.push(`review-only-override:${name}`);
      }
      const policyMatch = parsedPolicy.reviewOnly.some((entry) => {
        if (entry.repository.toLowerCase() !== repoLower) return false;
        if (entry.dependency !== name) return false;
        if (entry.ecosystem && entry.ecosystem !== eco) return false;
        if (!entry.directory || filePaths.length === 0) return true;
        return filePaths.some((p) => fileInDirectory(p, entry.directory));
      });
      if (policyMatch) reasons.push(`review-only:${name}`);
      if (eco === ACTIONS_ECOSYSTEM) {
        if (!parsedPolicy.publisherAllowlist.some((re) => re.test(name))) {
          reasons.push(`publisher-not-allowlisted:${name}`);
        }
      } else if (!PACKAGE_ECOSYSTEMS.has(eco)) {
        reasons.push(`unsupported-ecosystem:${eco}`);
      }
      if (!AUTO_UPDATE_TYPES.has(update.updateType)) {
        if (
          parsedPolicy.excludeSemverMajor ||
          update.updateType !== "version-update:semver-major"
        ) {
          reasons.push(`update-type:${update.updateType || "unknown"}:${name}`);
        }
      }
      const isOwn = parsedPolicy.ownPatterns.some((re) => re.test(name));
      if (breaksBelowOne(update, isOwn)) {
        reasons.push(`minor-below-one:${name}`);
      }
    }
  }

  const tier = reasons.length === 0 ? "auto" : "review";
  return Object.freeze({
    isDependabot: true,
    tier: /** @type {"auto" | "review"} */ (tier),
    skipAiReview: tier === "auto",
    reasons: Object.freeze([...new Set(reasons)]),
    updates,
    protectedFiles: Object.freeze(protectedFiles),
  });
}
