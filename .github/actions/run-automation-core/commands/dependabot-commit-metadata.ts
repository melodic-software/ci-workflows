/**
 * Parse signed Dependabot commit metadata and evaluate v3 standards trust tiers.
 */

import { DEPENDABOT_USER_ID, WEB_FLOW_USER_ID } from "#automation-core";

export interface DependabotCommit {
  readonly sha: string;
  readonly authorId?: number;
  readonly committerId?: number;
  readonly verified: boolean;
  readonly verificationReason: string;
  readonly message: string;
}

export interface ParsedDependabotUpdate {
  readonly dependencyName: string;
  readonly dependencyType?: string;
  readonly updateType?: string;
  readonly prevVersion?: string;
  readonly newVersion?: string;
}

export interface PolicyTrustTier {
  readonly autoMergeUpdates?: readonly string[];
  readonly skipAiReview?: boolean;
  readonly ecosystems?: Readonly<Record<string, readonly string[]>>;
}

export interface StandardsDependabotPolicy {
  readonly reviewOnly: readonly string[];
  readonly trustTiers?: Readonly<Record<string, PolicyTrustTier>>;
  readonly ecosystems?: readonly string[];
}

const TRUST_TIER_ORDER = ["own", "platform", "ecosystem"] as const;
const VALID_UPDATE_TYPES = new Set([
  "version-update:semver-patch",
  "version-update:semver-minor",
  "version-update:semver-major",
]);
const ECOSYSTEM_ALIASES: Readonly<Record<string, string>> = {
  npm_and_yarn: "npm",
  npm: "npm",
  github_actions: "github-actions",
  "github-actions": "github-actions",
  pip: "pip",
  uv: "uv",
  nuget: "nuget",
  dotnet_sdk: "dotnet-sdk",
  "dotnet-sdk": "dotnet-sdk",
  gomod: "gomod",
  go_modules: "gomod",
  docker: "docker",
};

function stripMatchingQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function parseVersionLinks(
  message: string,
): Map<string, { prevVersion: string; newVersion: string }[]> {
  const linked = new Map<
    string,
    { prevVersion: string; newVersion: string }[]
  >();
  for (const match of message.matchAll(
    /^Updates `(\S+)` (?:from (\S+) )?to (\S+)$/gmu,
  )) {
    const name = String(match[1]);
    const list = linked.get(name) ?? [];
    list.push({ prevVersion: match[2] ?? "", newVersion: String(match[3]) });
    linked.set(name, list);
  }
  return linked;
}

function parseMessageEntries(message: string): ParsedDependabotUpdate[] {
  const block = /^-{3}\r?\n([\s\S]*?)\r?\n^\.{3}$/mu.exec(message);
  const body = block ? block[1] : message;
  const entries: Record<string, string>[] = [];
  for (const rawLine of body.split(/\r?\n/u)) {
    const line = rawLine.replace(/\r$/u, "");
    const itemMatch = /^- ([a-z-]+): *(.*)$/u.exec(line);
    if (itemMatch) {
      entries.push({ [itemMatch[1]]: stripMatchingQuotes(itemMatch[2]) });
      continue;
    }
    const fieldMatch = /^ {2}([a-z-]+): *(.*)$/u.exec(line);
    if (fieldMatch && entries.length > 0) {
      const current = entries.at(-1);
      if (current && !(fieldMatch[1] in current)) {
        current[fieldMatch[1]] = stripMatchingQuotes(fieldMatch[2]);
      }
    }
  }
  const linked = parseVersionLinks(message);
  const bump = /^Bumps .* from (v?\d[^ ]*) to (v?\d[^ ]*)\.$/mu.exec(message);
  const seen = new Map<string, number>();
  const parsed: ParsedDependabotUpdate[] = [];
  for (const [index, entry] of entries.entries()) {
    const dependencyName = entry["dependency-name"] ?? "";
    if (!dependencyName) continue;
    const nth = seen.get(dependencyName) ?? 0;
    seen.set(dependencyName, nth + 1);
    const link = linked.get(dependencyName)?.[nth];
    const prevVersion =
      link?.prevVersion || (index === 0 ? (bump?.[1] ?? "") : "");
    const newVersion =
      entry["dependency-version"] ||
      link?.newVersion ||
      (index === 0 ? (bump?.[2] ?? "") : "");
    parsed.push({
      dependencyName,
      ...(entry["dependency-type"]
        ? { dependencyType: entry["dependency-type"] }
        : {}),
      ...(entry["update-type"] && VALID_UPDATE_TYPES.has(entry["update-type"])
        ? { updateType: entry["update-type"] }
        : {}),
      ...(prevVersion ? { prevVersion } : {}),
      ...(newVersion ? { newVersion } : {}),
    });
  }
  return parsed;
}

/**
 * Extract dependency updates from verified Dependabot commits ending at headSha.
 * Returns an empty list if commits are truncated, unverified, or lack names.
 */
export function readVerifiedCommitUpdates(
  payload: Record<string, unknown>,
  headSha: unknown,
): ParsedDependabotUpdate[] {
  const commits = (payload.commits ?? []) as readonly DependabotCommit[];
  if (
    payload.commitsTruncated ||
    commits.length === 0 ||
    commits.at(-1)?.sha !== headSha
  ) {
    return [];
  }
  const allVerified = commits.every(
    (commit) =>
      commit.authorId === DEPENDABOT_USER_ID &&
      commit.committerId === WEB_FLOW_USER_ID &&
      commit.verified &&
      commit.verificationReason === "valid",
  );
  if (!allVerified) return [];
  const perCommit = commits.map((commit) =>
    parseMessageEntries(commit.message),
  );
  if (perCommit.some((list) => list.length === 0)) return [];
  return perCommit.flat();
}

export function extractDependabotEcosystem(headRef: unknown): string {
  const ref = String(headRef ?? "");
  if (!ref.startsWith("dependabot") || ref.length < 11) return "";
  const raw = ref.split(ref[10])[1] ?? "";
  return ECOSYSTEM_ALIASES[raw.toLowerCase()] ?? "";
}

function globMatches(pattern: string, value: string): boolean {
  const escaped = pattern
    .split("*")
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"))
    .join(".*");
  return new RegExp(`^${escaped}$`, "u").test(value);
}

function classifyVersionKind(
  updateType: string,
  prevVersion?: string,
  newVersion?: string,
): "patch" | "minor" | "zero-minor" | "major" | "" {
  if (updateType === "version-update:semver-major") return "major";
  if (
    updateType !== "version-update:semver-patch" &&
    updateType !== "version-update:semver-minor"
  ) {
    return "";
  }
  const prev = /^v?(\d+)\.(\d+)/u.exec(String(prevVersion ?? ""));
  const next = /^v?(\d+)\.(\d+)/u.exec(String(newVersion ?? ""));
  if (prev?.[1] === "0") {
    const nextMinor = next?.[2];
    if (next?.[1] !== "0" || !nextMinor) return "major";
    return nextMinor !== prev[2] ? "zero-minor" : "patch";
  }
  return updateType === "version-update:semver-minor" ? "minor" : "patch";
}

export interface V3TierEvaluation {
  readonly eligible: boolean;
  readonly tier: "auto-merge-candidate" | "review-required" | "manual-review";
  readonly reason: string;
}

/**
 * Evaluate a single Dependabot update against v3 trustTiers when present.
 * Returns null if the policy lacks v3 trustTiers or the branch has no ecosystem.
 */
export function evaluateV3TrustTier(
  policy: StandardsDependabotPolicy,
  ecosystem: string,
  update: ParsedDependabotUpdate,
  resolvedUpdateType: string,
): V3TierEvaluation | null {
  if (!policy.trustTiers) return null;
  if (!ecosystem) {
    return {
      eligible: false,
      tier: "review-required",
      reason:
        "Dependabot branch ref does not identify a recognized package ecosystem",
    };
  }
  if (
    Array.isArray(policy.ecosystems) &&
    policy.ecosystems.length > 0 &&
    !policy.ecosystems.includes(ecosystem)
  ) {
    return {
      eligible: false,
      tier: "review-required",
      reason: `Ecosystem "${ecosystem}" is not in policy autoMerge.ecosystems`,
    };
  }
  const kind = classifyVersionKind(
    resolvedUpdateType,
    update.prevVersion,
    update.newVersion,
  );
  if (kind === "major" || kind === "") {
    return {
      eligible: false,
      tier: "manual-review",
      reason: "Major or unrecognized semver bump requires manual human review",
    };
  }
  let matchedTier = "community";
  for (const tierName of TRUST_TIER_ORDER) {
    const patterns = policy.trustTiers[tierName]?.ecosystems?.[ecosystem] ?? [];
    if (patterns.some((glob) => globMatches(glob, update.dependencyName))) {
      matchedTier = tierName;
      break;
    }
  }
  const tierConfig = policy.trustTiers[matchedTier];
  const allowedKinds = tierConfig?.autoMergeUpdates ?? [];
  if (tierConfig?.skipAiReview === true && allowedKinds.includes(kind)) {
    return {
      eligible: true,
      tier: "auto-merge-candidate",
      reason: `Trusted "${matchedTier}" tier ${kind} update with skipAiReview enabled`,
    };
  }
  return {
    eligible: false,
    tier: "review-required",
    reason: `Dependency "${update.dependencyName}" (${matchedTier} tier, ${kind}) requires AI review`,
  };
}
