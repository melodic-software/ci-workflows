/**
 * Pure Policy Pass: deterministic `merge-risk` scorer, `D3` `spec-verify` skip
 * evaluator (short-circuiting missing linked-issue structured criteria before
 * path matching), and fail-closed `security-review` skip evaluator.
 * Zero I/O, zero external imports.
 */

import type {
  MergeRiskAssessment,
  MergeRiskSignal,
  MergeRiskTier,
  PullFileIR,
  SpecVerifySkipDecision,
} from "#shared/kernel/index.ts";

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
    id: "ci-workflow",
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

function collectRiskSignals(params: {
  readonly files: readonly Pick<
    PullFileIR,
    "filename" | "additions" | "deletions" | "changes"
  >[];
  readonly commitsCount: number;
  readonly truncated: boolean;
}): {
  readonly signals: readonly MergeRiskSignal[];
  readonly totalChangedLines: number;
} {
  const signals: MergeRiskSignal[] = [];
  let totalChangedLines = 0;
  for (const file of params.files) {
    totalChangedLines +=
      typeof file.changes === "number"
        ? file.changes
        : (file.additions ?? 0) + (file.deletions ?? 0);
  }
  for (const rule of PATH_RISK_RULES) {
    const matchedPaths = params.files
      .map((f) => f.filename)
      .filter((name) => rule.pattern.test(name));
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
  if (
    totalChangedLines > LARGE_DIFF_LINES ||
    params.files.length > LARGE_DIFF_FILES
  ) {
    signals.push(
      Object.freeze({
        id: "large-diff",
        weight: 20,
        reason: `large diff (${params.files.length} files, ${totalChangedLines} lines)`,
        matchedPaths: Object.freeze([]),
      }),
    );
  }
  if (params.commitsCount > HIGH_COMMIT_COUNT) {
    signals.push(
      Object.freeze({
        id: "high-commit-count",
        weight: 10,
        reason: `high commit count (${params.commitsCount} commits)`,
        matchedPaths: Object.freeze([]),
      }),
    );
  }
  if (params.truncated) {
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
  return { signals: Object.freeze(signals), totalChangedLines };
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
  const truncated = Boolean(filesTruncated || commitsTruncated);
  const { signals, totalChangedLines } = collectRiskSignals({
    files,
    commitsCount,
    truncated,
  });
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
  const escalationReasons = signals
    .filter((signal) => escalateSet.has(signal.id))
    .map((signal) => `matched escalateOn rule '${signal.id}'`);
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
    signals,
    escalateToLlm: escalationReasons.length > 0,
    escalationReasons: Object.freeze(escalationReasons),
    filesAnalyzed: files.length,
    totalChangedLines,
    truncated,
  });
}

const SECURITY_SENSITIVE_RULE_IDS = new Set(["security-path", "ci-workflow"]);

export interface SecuritySensitiveFile {
  readonly filename: string;
  readonly oldFilename?: string | null | undefined;
  readonly previousFilename?: string | null | undefined;
}

/**
 * Whether a change touches workflows, permissions, trust gates or secret handling, by the
 * merge-risk path rules. A change whose files aren't all known counts as sensitive.
 */
export function isSecuritySensitiveChange(params: {
  readonly files: readonly SecuritySensitiveFile[];
  readonly filesTruncated: boolean;
}): boolean {
  if (params.filesTruncated || params.files.length === 0) return true;
  const rules = PATH_RISK_RULES.filter(({ id }) =>
    SECURITY_SENSITIVE_RULE_IDS.has(id),
  );
  return params.files
    .flatMap((file) => [
      file.filename,
      file.oldFilename ?? "",
      file.previousFilename ?? "",
    ])
    .some((name) => rules.some(({ pattern }) => pattern.test(name)));
}

export const NEVER_SKIP_SPEC_PATTERNS = Object.freeze([
  /^\.github\/prompts\//u,
  /^packages\/automation-core\/src\/capabilities\/[^/]+\/(?:[^/]+\.md|[^/]+\.(?:manifest|schema)\.json)$/u,
  /^\.github\/(?:workflows|actions)\//u,
  /^\.claude\//u,
  /(?:^|\/)(?:AGENTS|CLAUDE|SKILL)\.md$/u,
]);

export interface ShouldSkipSpecVerifyParams {
  readonly files: readonly Pick<PullFileIR, "filename">[];
  readonly skipPaths?: readonly string[];
  readonly filesTruncated?: boolean;
  readonly hasLinkedIssueCriteria?: boolean;
  readonly linkedIssueCriteriaCount?: number;
}

export interface SpecVerifyDecision extends SpecVerifySkipDecision {
  readonly verdict?: "skip" | undefined;
}

/**
 * Evaluate whether tiered `spec-verify` can deterministically skip.
 * Per D3, missing linked-issue structured acceptance criteria (`!hasLinkedIssueCriteria`
 * or `linkedIssueCriteriaCount === 0`) short-circuits BEFORE `NEVER_SKIP_SPEC_PATTERNS`.
 */
export function shouldSkipSpecVerify({
  files,
  skipPaths = ["**/*.md", ".changes/**"],
  filesTruncated = false,
  hasLinkedIssueCriteria,
  linkedIssueCriteriaCount,
}: ShouldSkipSpecVerifyParams): SpecVerifyDecision {
  const missingLinkedCriteria =
    (typeof hasLinkedIssueCriteria === "boolean" && !hasLinkedIssueCriteria) ||
    (typeof linkedIssueCriteriaCount === "number" &&
      linkedIssueCriteriaCount <= 0);
  if (missingLinkedCriteria) {
    return Object.freeze({
      skip: true,
      verdict: "skip" as const,
      reason:
        "missing linked-issue structured acceptance criteria; deterministic skip (0 LLM tokens)",
      unskippedPaths: Object.freeze([]),
    });
  }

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
      verdict: "skip" as const,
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
