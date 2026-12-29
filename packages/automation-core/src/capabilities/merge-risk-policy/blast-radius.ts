import { isHardBillingInfraPath, isRoutineDocOrTestPath } from "#shared/kernel/index.ts";

import type {
  BlastRadius,
  BlastRadiusAssessment,
  BlastRadiusFileInput,
  BlastRadiusInput,
} from "./types.ts";

export const DEFAULT_CRITICAL_LIVE_PROD_PATHS: readonly string[] = Object.freeze([
  "**/CODEOWNERS",
  "**/.gitmodules",
  "**/trusted-actors.json",
  "**/switches.json",
  "**/github-bots.ts",
  ".github/actions/check-trusted-trigger/**",
  ".github/actions/check-kill-switch/**",
  ".github/actions/check-merge-kill-switch/**",
  ".github/actions/mint-lane-token/**",
  ".github/actions/request-lane-token/**",
  ".github/actions/delete-lane-token/**",
  ".github/actions/setup-api-budget/**",
  ".github/workflows/verify-trigger.yml",
  ".github/workflows/merge-pull-request.yml",
  "packages/automation-core/src/capabilities/merge-risk-policy/**",
  "packages/automation-core/src/capabilities/pull-request-review/owner-release-match.ts",
  "packages/automation-core/src/capabilities/pull-request-review/verdict-reducer.ts",
  "packages/automation-core/src/capabilities/pull-request-review/partition-verdict.ts",
  "packages/automation-core/src/capabilities/pull-request-review/degradation.ts",
  "packages/automation-core/src/shared/kernel/routine-paths.ts",
  "packages/automation-core/src/shared/kernel/hard-billing-paths.ts",
  ".github/actions/run-automation-core/commands/pr-verdict-owner-release.ts",
  ".github/actions/run-automation-core/commands/pr-verdicts.ts",
  ".github/actions/run-automation-core/commands/pr-verdict-artifacts.ts",
  ".github/actions/_review-verdict/**",
  ".github/actions/require-review-verdict/**",
  ".github/actions/publish-pr-verdict/**",
  ".github/scripts/merge-action-options.mts",
  ".github/scripts/stage-policy-input.mjs",
  ".github/scripts/stage-pr-*.mjs",
  ".github/scripts/stage-default-branch.mjs",
  ".github/scripts/git-auth-env.mjs",
  ".github/scripts/pr-git.mjs",
  ".github/scripts/workflow-yaml.cjs",
  ".github/scripts/load-standards-module.cjs",
  ".github/scripts/standards-engines/github-actions-conventions/workflow-yaml.mjs",
  "vendor/yaml.min.cjs",
  ".github/scripts/automation-pr-review-holds.mjs",
  ".github/scripts/automation-pr-review-label-state.mjs",
  ".github/scripts/automation-pr-review-ops.mjs",
  ".github/scripts/automation-pr-review-verdict.mjs",
  ".github/scripts/collect-owner-release.mjs",
  ".github/scripts/dependabot-policy/**",
  ".github/scripts/github-api-client/**",
  ".github/scripts/trusted-actors/**",
  "tailscale/policy.hujson",
  "**/tailscale/policy.hujson",
  "**/OrgRulesets.cs",
  "**/org-rulesets.json",
  "**/lanes-token-broker/**",
  "**/*.tf",
  "**/*.tf.json",
  "**/*.tfvars",
  "**/*.bicep",
  "**/*.bicepparam",
  "**/Pulumi.*.yaml",
  "**/Pulumi.*.yml",
  "**/BrokerStack.cs",
]);

export const DEFAULT_TRUST_ROOT_PATHS: readonly string[] = Object.freeze([
  "docs/review/**",
  "standards/review/**",
  "REVIEW.md",
  "**/REVIEW.md",
  "**/REVIEW-POLICY.md",
]);

export const DEFAULT_DIGEST_CI_PATHS: readonly string[] = Object.freeze([
  ".github/workflows/**",
  ".github/actions/**",
  ".github/scripts/**",
  ".claude/**",
  "automation.json",
  ".github/automation.json",
  "docs/conventions/pr-pipeline.yaml",
  "docs/conventions/pr-pipeline.yml",
  "**/gitleaks*.toml",
  "**/zizmor*.yml",
  "**/zizmor*.yaml",
]);

function globToRegExp(glob: string): RegExp {
  const body = glob.replace(/(\*\*\/|\*\*|\*|\?|[.+^${}()|[\]\\])/gu, (token) => {
    if (token === "**/") return "(?:.+/)?";
    if (token === "**") return ".*";
    if (token === "*") return "[^/]*";
    if (token === "?") return "[^/]";
    return `\\${token}`;
  });
  return new RegExp(`^${body}$`, "iu");
}

function collectCandidatePaths(files: readonly BlastRadiusFileInput[]): readonly string[] {
  const paths: string[] = [];
  for (const file of files) {
    paths.push(file.filename);
    const isCopy = /^c/iu.test(String(file.status ?? "").trim());
    if (!isCopy) {
      if (file.oldFilename) paths.push(file.oldFilename);
      if (file.previousFilename) paths.push(file.previousFilename);
    }
  }
  return [...new Set(paths)];
}

function matchGlobs(paths: readonly string[], globs: readonly string[]): readonly string[] {
  const regexes = globs.map(globToRegExp);
  return Object.freeze(paths.filter((p) => regexes.some((re) => re.test(p))));
}

function matchCriticalPaths(
  candidates: readonly string[],
  customCriticalPaths?: readonly string[] | undefined,
): readonly string[] {
  if (customCriticalPaths !== undefined) {
    return matchGlobs(candidates, customCriticalPaths);
  }
  const globMatched = matchGlobs(candidates, DEFAULT_CRITICAL_LIVE_PROD_PATHS);
  const hardIacMatched = candidates.filter(
    (filePath) => !isRoutineDocOrTestPath(filePath) && isHardBillingInfraPath(filePath),
  );
  return Object.freeze([...new Set([...globMatched, ...hardIacMatched])]);
}

export function evaluateBlastRadius(input: BlastRadiusInput): BlastRadiusAssessment {
  const candidates = collectCandidatePaths(input.files);
  const matchedCriticalPaths = matchCriticalPaths(candidates, input.criticalPaths);
  const matchedTrustRootPaths = matchGlobs(
    candidates,
    input.trustRootPaths ?? DEFAULT_TRUST_ROOT_PATHS,
  );
  const matchedDigestPaths = matchGlobs(candidates, input.digestPaths ?? DEFAULT_DIGEST_CI_PATHS);

  let radius: BlastRadius = "reversible-local";
  let reason = "only locally reversible repository paths touched";

  if (matchedCriticalPaths.length > 0) {
    radius = "irreversible-live-prod";
    reason = `touches irreversible live-prod/takeover/IaC path(s): ${matchedCriticalPaths.slice(0, 5).join(", ")}`;
  } else if (matchedTrustRootPaths.length > 0) {
    radius = "trust-root-control-plane";
    reason = `touches trust-root/control-plane path(s): ${matchedTrustRootPaths.slice(0, 5).join(", ")}`;
  } else if (matchedDigestPaths.length > 0) {
    radius = "reversible-ci";
    reason = `touches reversible CI/config path(s): ${matchedDigestPaths.slice(0, 5).join(", ")}`;
  }

  return Object.freeze({
    radius,
    matchedCriticalPaths,
    matchedTrustRootPaths,
    matchedDigestPaths,
    reason,
  });
}

export function touchesProtectedPath(files: BlastRadiusInput["files"]): boolean {
  return evaluateBlastRadius({ files }).radius !== "reversible-local";
}
