import {
  CHECK_SETTINGS_PATTERN,
  isHardBillingInfraPath,
  isRoutineDocOrTestPath,
} from "#shared/kernel/index.ts";

import type { ChangedPath } from "./types.ts";

const PROTECTED_PATHS: readonly string[] = Object.freeze([
  "**/*.bicep",
  "**/*.bicepparam",
  "**/*.tf",
  "**/*.tf.json",
  "**/*.tfvars",
  "**/.gitmodules",
  "**/BrokerStack.cs",
  "**/CODEOWNERS",
  "**/OrgRulesets.cs",
  "**/Pulumi.*.yaml",
  "**/Pulumi.*.yml",
  "**/REVIEW-POLICY.md",
  "**/REVIEW.md",
  "**/github-bots.ts",
  "**/gitleaks*.toml",
  "**/lanes-token-broker/**",
  "**/org-rulesets.json",
  "**/policy-defaults.md",
  "**/policy.json",
  "**/switches.json",
  "**/tailscale/policy.hujson",
  "**/trusted-actors.json",
  "**/zizmor*.yaml",
  "**/zizmor*.yml",
  ".claude/**",
  ".github/actions/**",
  ".github/scripts/**",
  ".github/workflows/**",
  "docs/conventions/pr-pipeline.yaml",
  "docs/conventions/pr-pipeline.yml",
  "docs/review/**",
  "packages/automation-core/src/capabilities/merge-risk-classifier/**",
  "packages/automation-core/src/capabilities/merge-risk-policy/**",
  "packages/automation-core/src/capabilities/pull-request-review/codex-comment-parser.ts",
  "packages/automation-core/src/capabilities/pull-request-review/codex-fallback.ts",
  "packages/automation-core/src/capabilities/pull-request-review/degradation.ts",
  "packages/automation-core/src/capabilities/pull-request-review/merge-risk*",
  "packages/automation-core/src/capabilities/pull-request-review/owner-release-match.ts",
  "packages/automation-core/src/capabilities/pull-request-review/partition-verdict.ts",
  "packages/automation-core/src/capabilities/pull-request-review/review-stage-verdicts.ts",
  "packages/automation-core/src/capabilities/pull-request-review/review-wait.ts",
  "packages/automation-core/src/capabilities/pull-request-review/semantic-classifier-routing.ts",
  "packages/automation-core/src/capabilities/pull-request-review/verdict-reducer.ts",
  "packages/automation-core/src/shared/agent-execution/failure-classifier.ts",
  "packages/automation-core/src/shared/agent-execution/harnesses/claude-code/stream-claude.ts",
  "packages/automation-core/src/shared/agent-execution/middleware/canonical-outcome-writer.ts",
  "packages/automation-core/src/shared/kernel/hard-billing-paths.ts",
  "packages/automation-core/src/shared/kernel/limit-refusal.ts",
  "packages/automation-core/src/shared/kernel/routine-paths.ts",
  "standards/review/**",
  "vendor/playwright/**",
  "vendor/yaml.min.cjs",
]);

const PROTECTED_PATTERNS = [CHECK_SETTINGS_PATTERN, ...PROTECTED_PATHS.map(globToRegExp)];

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

function pathsOf({ filename, oldFilename, previousFilename, status }: ChangedPath): string[] {
  const isCopy = /^c/iu.test(String(status ?? "").trim());
  const names = isCopy ? [filename] : [filename, oldFilename, previousFilename];
  return names.filter((name) => typeof name === "string");
}

const isProtectedPath = (name: string): boolean =>
  PROTECTED_PATTERNS.some((re) => re.test(name)) ||
  (!isRoutineDocOrTestPath(name) && isHardBillingInfraPath(name));

export function touchesProtectedPath(files: readonly ChangedPath[]): boolean {
  return files.flatMap(pathsOf).some(isProtectedPath);
}
