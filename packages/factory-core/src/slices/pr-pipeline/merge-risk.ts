/**
 * Pure Policy Pass: deterministic `merge-risk` scorer (default mode with optional
 * LLM escalation on configured risk categories or truncated diffs) and tiered
 * `spec-verify` path-skip evaluator. Zero I/O, zero external imports.
 */

import type {
  MergeRiskAssessment,
  MergeRiskSignal,
  MergeRiskTier,
  PullFileIR,
  SecurityReviewSkipDecision,
  SpecVerifySkipDecision,
} from "../../shared/policy-types.ts";

const PATH_RISK_RULES: readonly {
  readonly id: string;
  readonly weight: number;
  readonly reason: string;
  readonly pattern: RegExp;
}[] = Object.freeze([
  Object.freeze({
    id: "security-path",
    weight: 35,
    reason: "touches security, auth, permission, secret, or sandbox paths",
    pattern:
      /(?:^|\/)(?:\.github\/workflows\/|.*(?:security|auth|rbac|oauth|token|secret|sandbox|permission|trust|zizmor|gitleaks))/iu,
  }),
  Object.freeze({
    id: "billing",
    weight: 30,
    reason: "touches infrastructure, runner, or billing-sensitive paths",
    pattern:
      /(?:^|\/)(?:.*(?:billing|cost|runner|pulumi|terraform|bicep|azure|iac|quota))/iu,
  }),
  Object.freeze({
    id: "migration",
    weight: 25,
    reason: "touches schema or data migration paths",
    pattern: /(?:^|\/)(?:migrations?\/|.*(?:\.sql$|schema|migrate|backfill))/iu,
  }),
  Object.freeze({
    id: "concurrency",
    weight: 20,
    reason: "touches concurrency, queue, or locking paths",
    pattern: /(?:^|\/).*(?:concurren|lock|mutex|queue|race|atomic|slot)/iu,
  }),
  Object.freeze({
    id: "workflow-or-ci",
    weight: 15,
    reason: "modifies CI workflows or reusable actions",
    pattern: /^\.github\/(?:workflows|actions)\//u,
  }),
]);

const MEDIUM_THRESHOLD = 25;
const HIGH_THRESHOLD = 55;
const CRITICAL_THRESHOLD = 80;
const LARGE_DIFF_LINES = 500;
const LARGE_DIFF_FILES = 20;
const HIGH_COMMIT_COUNT = 50;

function globToRegExp(glob: string): RegExp {
  const body = glob.replace(
    /(\*\*\/|\*\*|\*|\?|[.+^${}()|[\]\\])/gu,
    (token) => {
      if (token === "**/") return "(?:.+/)?";
      if (token === "**") return ".*";
      if (token === "*") return "[^/]*";
      if (token === "?") return "[^/]";
      return `\\${token}`;
    },
  );
  return new RegExp(`^${body}$`, "u");
}

export interface ScoreMergeRiskParams {
  readonly files: readonly Pick<
    PullFileIR,
    "filename" | "additions" | "deletions" | "changes"
  >[];
  readonly commitsCount?: number;
  readonly filesTruncated?: boolean;
  readonly commitsTruncated?: boolean;
  readonly escalateOn?: readonly string[];
}

/**
 * Compute a deterministic merge-risk score (`0..100`), tier, and optional LLM
 * escalation decision from pull-request file metadata.
 */
export function scoreMergeRisk({
  files,
  commitsCount = 1,
  filesTruncated = false,
  commitsTruncated = false,
  escalateOn = ["security-path", "billing"],
}: ScoreMergeRiskParams): MergeRiskAssessment {
  const signals: MergeRiskSignal[] = [];
  let totalChangedLines = 0;

  for (const file of files) {
    totalChangedLines +=
      typeof file.changes === "number"
        ? file.changes
        : (file.additions ?? 0) + (file.deletions ?? 0);
  }

  for (const rule of PATH_RISK_RULES) {
    const matchedPaths = files
      .map((f) => f.filename)
      .filter((filename) => rule.pattern.test(filename));
    if (matchedPaths.length > 0) {
      signals.push(
        Object.freeze({
          id: rule.id,
          weight: rule.weight,
          reason: rule.reason,
          matchedPaths: Object.freeze(matchedPaths),
        }),
      );
    }
  }

  if (totalChangedLines > LARGE_DIFF_LINES || files.length > LARGE_DIFF_FILES) {
    signals.push(
      Object.freeze({
        id: "large-diff",
        weight: 20,
        reason: `large diff (${files.length} files, ${totalChangedLines} lines)`,
        matchedPaths: Object.freeze([]),
      }),
    );
  }

  if (commitsCount > HIGH_COMMIT_COUNT) {
    signals.push(
      Object.freeze({
        id: "high-commit-count",
        weight: 10,
        reason: `high commit count (${commitsCount} commits)`,
        matchedPaths: Object.freeze([]),
      }),
    );
  }

  const truncated = Boolean(filesTruncated || commitsTruncated);
  if (truncated) {
    signals.push(
      Object.freeze({
        id: "truncated-diff",
        weight: 60,
        reason:
          "diff or commit pagination hit GitHub API ceiling (fail-closed escalation)",
        matchedPaths: Object.freeze([]),
      }),
    );
  }

  const rawScore = signals.reduce((sum, signal) => sum + signal.weight, 0);
  const score = Math.min(100, rawScore);
  const tier: MergeRiskTier =
    score >= CRITICAL_THRESHOLD
      ? "critical"
      : score >= HIGH_THRESHOLD
        ? "high"
        : score >= MEDIUM_THRESHOLD
          ? "medium"
          : "low";

  const escalateSet = new Set(escalateOn);
  const escalationReasons: string[] = [];
  for (const signal of signals) {
    if (escalateSet.has(signal.id)) {
      escalationReasons.push(`matched escalateOn rule '${signal.id}'`);
    }
  }
  if (truncated) {
    escalationReasons.push(
      "truncated pull request metadata requires LLM review",
    );
  }
  if (tier === "critical") {
    escalationReasons.push(
      `deterministic risk score ${score} reached critical tier`,
    );
  }

  return Object.freeze({
    score,
    tier,
    signals: Object.freeze(signals),
    escalateToLlm: escalationReasons.length > 0,
    escalationReasons: Object.freeze(escalationReasons),
    filesAnalyzed: files.length,
    totalChangedLines,
    truncated,
  });
}

const NEVER_SKIP_SPEC_PATTERNS = Object.freeze([
  /^\.github\/prompts\//u,
  /^packages\/factory-core\/src\/slices\/[^/]+\/(?:[^/]+\.md|[^/]+\.(?:manifest|schema)\.json)$/u,
  /^\.github\/(?:workflows|actions)\//u,
  /^\.claude\//u,
  /(?:^|\/)(?:AGENTS|CLAUDE|SKILL)\.md$/u,
]);

export interface ShouldSkipSpecVerifyParams {
  readonly files: readonly Pick<PullFileIR, "filename">[];
  readonly skipPaths?: readonly string[];
  readonly filesTruncated?: boolean;
}

/**
 * Evaluate whether tiered `spec-verify` can cleanly skip (for example docs-only diffs).
 */
export function shouldSkipSpecVerify({
  files,
  skipPaths = ["**/*.md", ".changes/**"],
  filesTruncated = false,
}: ShouldSkipSpecVerifyParams): SpecVerifySkipDecision {
  if (filesTruncated) {
    return Object.freeze({
      skip: false,
      reason: "file list truncated; fail-closed requires spec-verify",
      unskippedPaths: Object.freeze([]),
    });
  }
  if (files.length === 0 || skipPaths.length === 0) {
    return Object.freeze({
      skip: false,
      reason:
        files.length === 0 ? "no files supplied" : "no skipPaths configured",
      unskippedPaths: Object.freeze(files.map((f) => f.filename)),
    });
  }
  const matchers = skipPaths.map(globToRegExp);
  const unskippedPaths = files
    .map((f) => f.filename)
    .filter(
      (filename) =>
        NEVER_SKIP_SPEC_PATTERNS.some((re) => re.test(filename)) ||
        !matchers.some((re) => re.test(filename)),
    );

  if (unskippedPaths.length === 0) {
    return Object.freeze({
      skip: true,
      reason: `all ${files.length} changed file(s) match configured skipPaths`,
      unskippedPaths: Object.freeze([]),
    });
  }
  return Object.freeze({
    skip: false,
    reason: `${unskippedPaths.length} file(s) outside skipPaths require SHA-bound spec-verify`,
    unskippedPaths: Object.freeze(unskippedPaths),
  });
}

export const DOCS_ONLY_LOW_RISK_REASON = "docs-only-low-risk";

const DOC_ONLY_ALLOWLIST_PATTERNS = Object.freeze([
  /^docs\/(?:[^./][^/]*\/)*[^./][^/]*\.(?:md|mdx|txt)$/iu,
  /^(?:README|CHANGELOG)(?:[._-][A-Za-z0-9._-]+)?\.(?:md|mdx|txt)$/iu,
  /^\.changes(?:et)?\/[^./][^/]*\.md$/iu,
]);

const NEVER_SKIP_SECURITY_PATTERNS = Object.freeze([
  ...NEVER_SKIP_SPEC_PATTERNS,
  /^\.github\//iu,
  /^\.(?:claude|gemini|cursor|codex|agents|githooks)\//iu,
  /(?:^|\/)(?:AGENTS|CLAUDE|GEMINI|COPILOT|SKILL|REVIEW|SECURITY)\.md$/iu,
  /^docs\/review\/owner-threat-model\.md$/iu,
  /^docs\/conventions\//iu,
]);

const ALLOWED_DOC_FILE_MODES = new Set(["", "000000", "100644"]);

export interface SecurityReviewFileInput {
  readonly filename: string;
  readonly oldFilename?: string | null | undefined;
  readonly previousFilename?: string | null | undefined;
  readonly oldMode?: string | undefined;
  readonly newMode?: string | undefined;
  readonly isBinary?: boolean | undefined;
  readonly isSubmodule?: boolean | undefined;
}

export interface ShouldSkipSecurityReviewParams {
  readonly files: readonly SecurityReviewFileInput[];
  readonly mergeRiskTier: MergeRiskTier | string;
  readonly filesTruncated?: boolean;
  readonly commitsTruncated?: boolean;
}

function isAllowedDocPath(rawPath: string): boolean {
  if (typeof rawPath !== "string" || rawPath.trim() === "") return false;
  if (rawPath.includes("\0") || rawPath.includes("\\")) return false;
  if (rawPath.startsWith("/") || rawPath.startsWith("./")) return false;
  const segments = rawPath.split("/");
  if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) {
    return false;
  }
  if (NEVER_SKIP_SECURITY_PATTERNS.some((re) => re.test(rawPath))) {
    return false;
  }
  return DOC_ONLY_ALLOWLIST_PATTERNS.some((re) => re.test(rawPath));
}

function isStrictlyDocOnlyFile(file: SecurityReviewFileInput): boolean {
  if (!file || typeof file !== "object") return false;
  if (file.isBinary === true || file.isSubmodule === true) return false;
  const oldMode = String(file.oldMode ?? "").trim();
  const newMode = String(file.newMode ?? "").trim();
  if (!ALLOWED_DOC_FILE_MODES.has(oldMode)) return false;
  if (!ALLOWED_DOC_FILE_MODES.has(newMode)) return false;
  if (!isAllowedDocPath(file.filename)) return false;
  const prev = file.oldFilename ?? file.previousFilename ?? null;
  if (prev !== null && prev !== "" && !isAllowedDocPath(prev)) {
    return false;
  }
  return true;
}

/**
 * Strictly fail-closed check for skipping LLM `security-review` on low-risk docs-only diffs.
 */
export function shouldSkipSecurityReview({
  files,
  mergeRiskTier,
  filesTruncated = false,
  commitsTruncated = false,
}: ShouldSkipSecurityReviewParams): SecurityReviewSkipDecision {
  if (filesTruncated || commitsTruncated) {
    return Object.freeze({
      skip: false,
      reason: "metadata truncated; fail-closed requires security-review",
      unskippedPaths: Object.freeze([]),
    });
  }
  if (mergeRiskTier !== "low") {
    return Object.freeze({
      skip: false,
      reason: `merge-risk tier '${String(mergeRiskTier)}' is not low`,
      unskippedPaths: Object.freeze([]),
    });
  }
  if (!Array.isArray(files) || files.length === 0) {
    return Object.freeze({
      skip: false,
      reason: "no files supplied; fail-closed requires security-review",
      unskippedPaths: Object.freeze([]),
    });
  }
  const unskippedPaths = files
    .filter((f) => !isStrictlyDocOnlyFile(f))
    .map((f) => String(f?.filename ?? "<unknown>"));
  if (unskippedPaths.length === 0) {
    return Object.freeze({
      skip: true,
      reason: DOCS_ONLY_LOW_RISK_REASON,
      unskippedPaths: Object.freeze([]),
    });
  }
  return Object.freeze({
    skip: false,
    reason: `${unskippedPaths.length} file(s) outside strict docs-only allowlist require security-review`,
    unskippedPaths: Object.freeze(unskippedPaths),
  });
}
