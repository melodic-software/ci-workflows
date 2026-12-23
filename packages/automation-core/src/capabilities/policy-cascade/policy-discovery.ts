/**
 * Pure hierarchical policy discovery, touched-directory resolution, fail-closed
 * policy-self-edit detection, and trusted break-glass eligibility evaluation.
 * Zero Node builtins, zero I/O.
 */

import type { PolicyCascadeConfig } from "#shared/kernel/index.ts";

export interface PolicySelfEditResult {
  readonly policySelfEdit: boolean;
  readonly matchedPaths: readonly string[];
  readonly reason: string;
}

export interface PolicyDiscoveryPlan {
  readonly orgDefaultsPath: string;
  readonly repoPolicyPath: string;
  readonly fallbackThreatModelPath: string;
  readonly touchedDirectories: readonly string[];
  readonly nestedCandidatePaths: readonly string[];
  readonly selfEdit: PolicySelfEditResult;
}

export interface BreakGlassEvaluationInput {
  readonly labels: readonly string[];
  readonly headRef?: string | undefined;
  readonly baseBranchHealth?: "green" | "red" | "unknown" | undefined;
  readonly policySelfEdit: boolean;
  readonly trustedBreakGlassLabels?: readonly string[] | undefined;
  readonly authorIsTrusted?: boolean | undefined;
}

export interface BreakGlassEvaluationResult {
  readonly eligible: boolean;
  readonly reason: string;
  readonly matchedSignals: readonly string[];
}

const DEFAULT_ORG_DEFAULTS_PATH = "standards/review/policy-defaults.md";
const DEFAULT_REPO_POLICY_PATH = "docs/review/policy.md";
const DEFAULT_FALLBACK_THREAT_MODEL_PATH = "docs/review/owner-threat-model.md";
const DEFAULT_NESTED_FILENAME = "REVIEW-POLICY.md";
const DEFAULT_BREAK_GLASS_LABELS: readonly string[] = Object.freeze([
  "break-glass",
  "auto-revert",
]);

const POLICY_SELF_EDIT_PATTERNS: readonly RegExp[] = Object.freeze([
  /^docs\/review\//iu,
  /^standards\/review\//iu,
  /(?:^|\/)REVIEW-POLICY\.md$/iu,
  /^REVIEW\.md$/iu,
  /^(?:\.github\/|docs\/)?CODEOWNERS$/iu,
]);

const RED_MAIN_REVERT_BRANCH_RE = /^red-main-revert\/[0-9a-f]{7,40}$/u;

/** Normalize a repository-relative path and reject absolute paths or traversal segments. */
export function normalizePolicyPath(rawPath: string): string {
  const cleaned = rawPath
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\.\//u, "")
    .replace(/\/+/gu, "/")
    .replace(/\/$/u, "");
  if (
    cleaned === "" ||
    cleaned.startsWith("/") ||
    /^[A-Za-z]:/u.test(cleaned) ||
    cleaned.includes("\0")
  ) {
    return "";
  }
  const segments = cleaned.split("/");
  if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) {
    return "";
  }
  return cleaned;
}

/** Order paths shallowest first, then alphabetically. */
export function comparePathsByDepth(a: string, b: string): number {
  return a.split("/").length - b.split("/").length || a.localeCompare(b);
}

/**
 * Extract sorted unique ancestor directories touched by PR diff paths.
 * Root directory is omitted because repository-level policy lives at `docs/review/policy.md`.
 */
export function extractTouchedDirectories(
  changedFiles: readonly string[],
): readonly string[] {
  const dirs = new Set<string>();
  for (const rawFile of changedFiles) {
    const normalized = normalizePolicyPath(rawFile);
    if (normalized === "") continue;
    const parts = normalized.split("/");
    for (let depth = 1; depth < parts.length; depth += 1) {
      dirs.add(parts.slice(0, depth).join("/"));
    }
  }
  return Object.freeze([...dirs].sort(comparePathsByDepth));
}

/**
 * Detect whether a PR modifies any review policy or ownership governance file.
 * Fail-closed: any match requires enforcing security/human review and forbids break-glass.
 */
export function detectPolicySelfEdit(
  changedFiles: readonly string[],
): PolicySelfEditResult {
  const matched: string[] = [];
  for (const rawFile of changedFiles) {
    const normalized = normalizePolicyPath(rawFile);
    if (normalized === "") continue;
    if (POLICY_SELF_EDIT_PATTERNS.some((re) => re.test(normalized))) {
      matched.push(normalized);
    }
  }
  const unique = [...new Set(matched)].sort();
  if (unique.length === 0) {
    return Object.freeze({
      policySelfEdit: false,
      matchedPaths: Object.freeze([]),
      reason: "No review policy or CODEOWNERS files modified",
    });
  }
  return Object.freeze({
    policySelfEdit: true,
    matchedPaths: Object.freeze(unique),
    reason: `PR modifies review policy or ownership file(s): ${unique.join(", ")}`,
  });
}

function policyPathOrDefault(
  raw: string | undefined,
  fallback: string,
): string {
  return normalizePolicyPath(raw ?? "") || fallback;
}

/**
 * Build an ordered base-branch policy discovery plan scoped strictly to
 * directories touched by the PR diff.
 */
export function buildPolicyDiscoveryPlan(params: {
  readonly changedFiles: readonly string[];
  readonly config?: Partial<PolicyCascadeConfig> | undefined;
}): PolicyDiscoveryPlan {
  const orgDefaultsPath = policyPathOrDefault(
    params.config?.orgDefaultsPath,
    DEFAULT_ORG_DEFAULTS_PATH,
  );
  const repoPolicyPath = policyPathOrDefault(
    params.config?.repoPolicyPath,
    DEFAULT_REPO_POLICY_PATH,
  );
  const fallbackThreatModelPath = policyPathOrDefault(
    params.config?.fallbackThreatModelPath,
    DEFAULT_FALLBACK_THREAT_MODEL_PATH,
  );
  const rawNested = (
    params.config?.nestedFilename ?? DEFAULT_NESTED_FILENAME
  ).trim();
  const nestedFilename =
    rawNested !== "" &&
    !rawNested.includes("/") &&
    !rawNested.includes("\\") &&
    rawNested !== "." &&
    rawNested !== ".."
      ? rawNested
      : DEFAULT_NESTED_FILENAME;

  const touchedDirectories = extractTouchedDirectories(params.changedFiles);
  const nestedCandidatePaths = Object.freeze(
    touchedDirectories.map((dir) => `${dir}/${nestedFilename}`),
  );
  const selfEdit = detectPolicySelfEdit(params.changedFiles);

  return Object.freeze({
    orgDefaultsPath,
    repoPolicyPath,
    fallbackThreatModelPath,
    touchedDirectories,
    nestedCandidatePaths,
    selfEdit,
  });
}

/**
 * Evaluate trusted break-glass eligibility from base-branch policy signals.
 * Always fails closed when `policySelfEdit` is true.
 */
export function evaluateBreakGlassEligibility(
  input: BreakGlassEvaluationInput,
): BreakGlassEvaluationResult {
  if (input.policySelfEdit) {
    return Object.freeze({
      eligible: false,
      reason: "Break-glass is forbidden on PRs that edit review policy files",
      matchedSignals: Object.freeze([]),
    });
  }

  const trustedLabels = new Set(
    (input.trustedBreakGlassLabels ?? DEFAULT_BREAK_GLASS_LABELS).map((l) =>
      l.trim().toLowerCase(),
    ),
  );
  const matchedSignals: string[] = [];
  for (const label of input.labels) {
    const normalized = label.trim().toLowerCase();
    if (normalized !== "" && trustedLabels.has(normalized)) {
      matchedSignals.push(`label:${normalized}`);
    }
  }

  const headRef = (input.headRef ?? "").trim();
  const isRevertBranch = RED_MAIN_REVERT_BRANCH_RE.test(headRef);
  if (isRevertBranch && input.baseBranchHealth === "red") {
    matchedSignals.push(`branch:${headRef}`);
  }

  if (matchedSignals.length === 0) {
    return Object.freeze({
      eligible: false,
      reason: "No trusted break-glass label or active red-main revert signal",
      matchedSignals: Object.freeze([]),
    });
  }

  if (typeof input.authorIsTrusted === "boolean" && !input.authorIsTrusted) {
    return Object.freeze({
      eligible: false,
      reason: "Untrusted author cannot invoke break-glass relaxation",
      matchedSignals: Object.freeze([]),
    });
  }

  const healthContext =
    input.baseBranchHealth === "red"
      ? "during active red-main incident"
      : "via trusted base-branch break-glass rule";

  return Object.freeze({
    eligible: true,
    reason: `Break-glass eligible ${healthContext} (${matchedSignals.join(", ")})`,
    matchedSignals: Object.freeze(matchedSignals),
  });
}
