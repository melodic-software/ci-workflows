import { DEPENDABOT_USER_ID, matchesDependencyName, WEB_FLOW_USER_ID } from "#automation-core";
import {
  breaksBelowOne,
  readDependabotUpdates,
} from "#scripts/dependabot-policy/dependabot-policy-core.mjs";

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

function parseMessageUpdates(message: string): ParsedDependabotUpdate[] {
  const parsed = readDependabotUpdates(message) ?? [];
  return parsed.map(
    ({ dependencyName, dependencyType, declaredUpdateType, prevVersion, newVersion }) => ({
      dependencyName,
      ...(dependencyType ? { dependencyType } : {}),
      ...(VALID_UPDATE_TYPES.has(declaredUpdateType) ? { updateType: declaredUpdateType } : {}),
      ...(prevVersion ? { prevVersion } : {}),
      ...(newVersion ? { newVersion } : {}),
    }),
  );
}

export function readVerifiedCommitUpdates(
  payload: Record<string, unknown>,
  headSha: unknown,
): ParsedDependabotUpdate[] {
  const commits = (payload.commits ?? []) as readonly DependabotCommit[];
  if (payload.commitsTruncated || commits.length === 0 || commits.at(-1)?.sha !== headSha) {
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
  const perCommit = commits.map((commit) => parseMessageUpdates(commit.message));
  if (perCommit.some((list) => list.length === 0)) return [];
  return perCommit.flat();
}

export function extractDependabotEcosystem(headRef: unknown): string {
  const ref = String(headRef ?? "");
  const sep = ref[10];
  if (!ref.startsWith("dependabot") || !sep) return "";
  return canonicalEcosystem(ref.split(sep)[1]);
}

export function canonicalEcosystem(name = ""): string {
  return ECOSYSTEM_ALIASES[name.toLowerCase()] ?? "";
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
    return nextMinor === prev[2] ? "patch" : "zero-minor";
  }
  if (breaksBelowOne({ prevVersion, newVersion }, false)) return "zero-minor";
  return updateType === "version-update:semver-minor" ? "minor" : "patch";
}

function resolveMatchedTrustTier(
  trustTiers: Readonly<Record<string, PolicyTrustTier>>,
  ecosystem: string,
  dependencyName: string,
): string {
  for (const tierName of TRUST_TIER_ORDER) {
    const patterns = trustTiers[tierName]?.ecosystems?.[ecosystem] ?? [];
    if (patterns.some((glob) => matchesDependencyName(glob, dependencyName))) {
      return tierName;
    }
  }
  return "community";
}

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
      reason: "Dependabot branch ref does not identify a recognized package ecosystem",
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
  const kind = classifyVersionKind(resolvedUpdateType, update.prevVersion, update.newVersion);
  if (kind === "major" || kind === "") {
    return {
      eligible: false,
      tier: "manual-review",
      reason: "Major or unrecognized semver bump requires manual human review",
    };
  }
  const matchedTier = resolveMatchedTrustTier(policy.trustTiers, ecosystem, update.dependencyName);
  const tierConfig = policy.trustTiers[matchedTier];
  const allowedKinds = tierConfig?.autoMergeUpdates ?? [];
  if (tierConfig?.skipAiReview && allowedKinds.includes(kind)) {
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
