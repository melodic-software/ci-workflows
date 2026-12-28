import { isDependabotActor } from "#shared/code-hosting/index.ts";
import type { ResolvedAutomationConfig } from "#shared/kernel/index.ts";

export type DependabotTierDecision =
  "auto-merge-candidate" | "review-required" | "manual-review" | "not-dependabot";

export interface DependabotMetadataInput {
  readonly authorLogin: string;
  readonly authorId?: number | string;
  readonly dependencyName: string;
  readonly dependencyType: "direct:development" | "direct:production" | "indirect" | string;
  readonly updateType:
    | "version-update:semver-patch"
    | "version-update:semver-minor"
    | "version-update:semver-major"
    | string;
  readonly changedPaths: readonly string[];
}

export interface DependabotClassificationResult {
  readonly tier: DependabotTierDecision;
  readonly reason: string;
  readonly touchedProtectedPaths: readonly string[];
}

export function matchesDependencyName(pattern: string, name: string): boolean {
  const escaped = pattern
    .trim()
    .replace(/[.+?^${}()|[\]\\]/gu, "\\$&")
    .replaceAll("*", ".*");
  return new RegExp(`^${escaped}$`, "iu").test(name.trim());
}

export function classifyDependabotPr(
  input: DependabotMetadataInput,
  policy: ResolvedAutomationConfig["dependabot"],
): DependabotClassificationResult {
  if (
    !isDependabotActor({
      login: input.authorLogin,
      ...(input.authorId === undefined ? {} : { id: input.authorId }),
    })
  ) {
    return {
      tier: "not-dependabot",
      reason: "PR author is not Dependabot",
      touchedProtectedPaths: [],
    };
  }
  const touchedProtectedPaths = input.changedPaths.filter((path) =>
    policy.protectedPathPrefixes.some((prefix) => path.startsWith(prefix)),
  );
  if (touchedProtectedPaths.length > 0) {
    return {
      tier: "manual-review",
      reason: "Dependabot update touches protected workflow or schema paths",
      touchedProtectedPaths,
    };
  }
  if (
    policy.reviewOnlyDependencies.some((pattern) =>
      matchesDependencyName(pattern, input.dependencyName),
    )
  ) {
    return {
      tier: "review-required",
      reason: `Dependency "${input.dependencyName}" is configured in reviewOnlyDependencies`,
      touchedProtectedPaths: [],
    };
  }
  if (!policy.autoTierEnabled) {
    return {
      tier: "review-required",
      reason: "Automated Dependabot tiering is disabled in config",
      touchedProtectedPaths: [],
    };
  }
  if (input.updateType.includes("semver-major")) {
    return {
      tier: "manual-review",
      reason: "Major semver bump requires manual human review",
      touchedProtectedPaths: [],
    };
  }
  if (
    input.updateType.includes("semver-patch") ||
    (input.updateType.includes("semver-minor") && input.dependencyType === "direct:development")
  ) {
    return {
      tier: "auto-merge-candidate",
      reason: "Safe patch or direct development minor dependency bump",
      touchedProtectedPaths: [],
    };
  }
  return {
    tier: "review-required",
    reason: "Production minor update requires review pass before merge",
    touchedProtectedPaths: [],
  };
}
