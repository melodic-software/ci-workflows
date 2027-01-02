import { compareCodeUnits } from "#shared/kernel/index.ts";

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

const ORG_DEFAULTS_PATH = "standards/review/policy-defaults.md";
const REPO_POLICY_PATH = "docs/review/policy.md";
const FALLBACK_THREAT_MODEL_PATH = "docs/review/owner-threat-model.md";
const NESTED_POLICY_FILENAME = "REVIEW-POLICY.md";

const POLICY_SELF_EDIT_PATTERNS: readonly RegExp[] = Object.freeze([
  /^docs\/review\//iu,
  /^standards\/review\//iu,
  /^standards\/process\/autonomy-boundaries\.md$/iu,
  /(?:^|\/)REVIEW-POLICY\.md$/iu,
  /^REVIEW\.md$/iu,
  /^(?:\.github\/|docs\/)?CODEOWNERS$/iu,
  /^docs\/conventions\/source-control\.yaml$/iu,
]);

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

export function comparePathsByDepth(a: string, b: string): number {
  return a.split("/").length - b.split("/").length || a.localeCompare(b);
}

export function extractTouchedDirectories(changedFiles: readonly string[]): readonly string[] {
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

export function detectPolicySelfEdit(changedFiles: readonly string[]): PolicySelfEditResult {
  const matched: string[] = [];
  for (const rawFile of changedFiles) {
    const normalized = normalizePolicyPath(rawFile);
    if (normalized === "") continue;
    if (POLICY_SELF_EDIT_PATTERNS.some((re) => re.test(normalized))) {
      matched.push(normalized);
    }
  }
  const unique = [...new Set(matched)].sort(compareCodeUnits);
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

export function buildPolicyDiscoveryPlan(params: {
  readonly changedFiles: readonly string[];
}): PolicyDiscoveryPlan {
  const touchedDirectories = extractTouchedDirectories(params.changedFiles);
  const nestedCandidatePaths = Object.freeze(
    touchedDirectories.map((dir) => `${dir}/${NESTED_POLICY_FILENAME}`),
  );
  const selfEdit = detectPolicySelfEdit(params.changedFiles);

  return Object.freeze({
    orgDefaultsPath: ORG_DEFAULTS_PATH,
    repoPolicyPath: REPO_POLICY_PATH,
    fallbackThreatModelPath: FALLBACK_THREAT_MODEL_PATH,
    touchedDirectories,
    nestedCandidatePaths,
    selfEdit,
  });
}
