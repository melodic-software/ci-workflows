/**
 * Parse signed Dependabot commit metadata and evaluate v3 standards trust tiers.
 */

import { DEPENDABOT_USER_ID, WEB_FLOW_USER_ID } from "#automation-core";

interface DependabotCommit {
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

interface VersionLink {
  readonly prevVersion: string;
  readonly newVersion: string;
}

interface V3TierEvaluation {
  readonly eligible: boolean;
  readonly tier: "auto-merge-candidate" | "review-required" | "manual-review";
  readonly reason: string;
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
  if (trimmed.length < 2) return trimmed;
  const first = trimmed[0];
  const last = trimmed.at(-1);
  const quoted =
    (first === '"' && last === '"') || (first === "'" && last === "'");
  return quoted ? trimmed.slice(1, -1).trim() : trimmed;
}

function parseVersionLinks(message: string): Map<string, VersionLink[]> {
  const linked = new Map<string, VersionLink[]>();
  for (const match of message.matchAll(
    /^Updates `(\S+)` (?:from (\S+) )?to (\S+)$/gmu,
  )) {
    const name = match[1];
    const newVersion = match[3];
    if (!name || !newVersion) continue;
    const list = linked.get(name) ?? [];
    list.push({ prevVersion: match[2] ?? "", newVersion });
    linked.set(name, list);
  }
  return linked;
}

function parseYamlEntryLine(
  entries: Record<string, string>[],
  rawLine: string,
): void {
  const line = rawLine.replace(/\r$/u, "");
  const itemMatch = /^- ([a-z-]+): *(.*)$/u.exec(line);
  if (itemMatch?.[1] !== undefined && itemMatch[2] !== undefined) {
    entries.push({ [itemMatch[1]]: stripMatchingQuotes(itemMatch[2]) });
    return;
  }
  const fieldMatch = /^ {2}([a-z-]+): *(.*)$/u.exec(line);
  const current = entries.at(-1);
  if (
    current &&
    fieldMatch?.[1] !== undefined &&
    fieldMatch[2] !== undefined &&
    !(fieldMatch[1] in current)
  ) {
    current[fieldMatch[1]] = stripMatchingQuotes(fieldMatch[2]);
  }
}

function parseYamlEntries(message: string): Record<string, string>[] {
  const block = /^-{3}\r?\n([\s\S]*?)\r?\n^\.{3}$/mu.exec(message);
  const body = block?.[1] ?? message;
  const entries: Record<string, string>[] = [];
  for (const rawLine of body.split(/\r?\n/u)) {
    parseYamlEntryLine(entries, rawLine);
  }
  return entries;
}

function buildUpdateFromEntry(
  entry: Record<string, string>,
  link: VersionLink | undefined,
  fallbackPrev: string,
  fallbackNew: string,
): ParsedDependabotUpdate | null {
  const dependencyName = entry["dependency-name"] ?? "";
  if (!dependencyName) return null;
  const prevVersion = link?.prevVersion || fallbackPrev;
  const newVersion =
    entry["dependency-version"] || link?.newVersion || fallbackNew;
  const dependencyType = entry["dependency-type"];
  const rawUpdateType = entry["update-type"];
  const updateType =
    rawUpdateType && VALID_UPDATE_TYPES.has(rawUpdateType)
      ? rawUpdateType
      : undefined;
  return {
    dependencyName,
    ...(dependencyType ? { dependencyType } : {}),
    ...(updateType ? { updateType } : {}),
    ...(prevVersion ? { prevVersion } : {}),
    ...(newVersion ? { newVersion } : {}),
  };
}

function parseMessageEntries(message: string): ParsedDependabotUpdate[] {
  const entries = parseYamlEntries(message);
  const linked = parseVersionLinks(message);
  const bump = /^Bumps .* from (v?\d[^ ]*) to (v?\d[^ ]*)\.$/mu.exec(message);
  const seen = new Map<string, number>();
  const parsed: ParsedDependabotUpdate[] = [];
  for (const [index, entry] of entries.entries()) {
    const name = entry["dependency-name"] ?? "";
    const nth = seen.get(name) ?? 0;
    seen.set(name, nth + 1);
    const update = buildUpdateFromEntry(
      entry,
      linked.get(name)?.[nth],
      index === 0 ? (bump?.[1] ?? "") : "",
      index === 0 ? (bump?.[2] ?? "") : "",
    );
    if (update) parsed.push(update);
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
  const sep = ref[10];
  if (!ref.startsWith("dependabot") || !sep) return "";
  const raw = ref.split(sep)[1] ?? "";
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

function resolveMatchedTrustTier(
  trustTiers: Readonly<Record<string, PolicyTrustTier>>,
  ecosystem: string,
  dependencyName: string,
): string {
  for (const tierName of TRUST_TIER_ORDER) {
    const patterns = trustTiers[tierName]?.ecosystems?.[ecosystem] ?? [];
    if (patterns.some((glob) => globMatches(glob, dependencyName))) {
      return tierName;
    }
  }
  return "community";
}

/**
 * Evaluate a single Dependabot update against v3 trustTiers when present.
 * Returns null if the policy lacks v3 trustTiers.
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
  const matchedTier = resolveMatchedTrustTier(
    policy.trustTiers,
    ecosystem,
    update.dependencyName,
  );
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
