import type {
  MergeRiskAssessment,
  MergeRiskSignal,
  MergeRiskTier,
  PullFileIR,
  SpecVerifySkipDecision,
} from "#shared/kernel/index.ts";

import {
  BILLING_PATH_PATTERN,
  HOLD_PATH_FLOOR,
  isHardBillingInfraPath,
  isRoutineDocOrTestPath,
  matchHoldPathFloor,
  NEVER_SKIP_SPEC_PATTERNS,
  type PathMatcher,
  SECURITY_PATH_PATTERN,
} from "./merge-risk-patterns.ts";

export { HOLD_PATH_FLOOR, NEVER_SKIP_SPEC_PATTERNS, SECURITY_PATH_PATTERN };

const PATH_RISK_RULES: readonly {
  readonly id: string;
  readonly weight: number;
  readonly reason: string;
  readonly pattern: PathMatcher;
  readonly excludeRoutinePaths?: boolean;
}[] = Object.freeze([
  Object.freeze({
    id: "security-path",
    weight: 35,
    reason: "touches security, auth, permission, secret, or sandbox paths",
    pattern: SECURITY_PATH_PATTERN,
    excludeRoutinePaths: true,
  }),
  Object.freeze({
    id: "billing",
    weight: 30,
    reason: "touches infrastructure, runner, or billing-sensitive paths",
    pattern: BILLING_PATH_PATTERN,
    excludeRoutinePaths: true,
  }),
  Object.freeze({
    id: "migration",
    weight: 25,
    reason: "touches schema or data migration paths",
    pattern: /(?:^|\/)migrations?\/|\.sql$|schema|migrate|backfill/iu,
  }),
  Object.freeze({
    id: "concurrency",
    weight: 20,
    reason: "touches concurrency, queue, or locking paths",
    pattern: /concurren|lock|mutex|queue|race|atomic|slot/iu,
  }),
  Object.freeze({
    id: "ci-workflow",
    weight: 15,
    reason: "modifies CI workflows or reusable actions",
    pattern: /^\.github\/(?:workflows|actions)\//u,
  }),
]);

const LARGE_DIFF = "large-diff";
const MANY_COMMITS = "high-commit-count";
const TRUNCATED_DIFF = "truncated-diff";
export const MERGE_RISK_SIGNALS: readonly string[] = Object.freeze([
  ...PATH_RISK_RULES.map(({ id }) => id),
  LARGE_DIFF,
  MANY_COMMITS,
  TRUNCATED_DIFF,
]);

const MEDIUM_THRESHOLD = 25;
const HIGH_THRESHOLD = 55;
const CRITICAL_THRESHOLD = 80;
const LARGE_DIFF_LINES = 500;
const LARGE_DIFF_FILES = 20;
const HIGH_COMMIT_COUNT = 50;

type MergeRiskFileInput = Pick<PullFileIR, "filename" | "additions" | "deletions" | "changes"> & {
  readonly oldFilename?: string | null | undefined;
  readonly previousFilename?: string | null | undefined;
  readonly status?: string | null | undefined;
};

export interface ScoreMergeRiskParams {
  readonly files: readonly MergeRiskFileInput[];
  readonly commitsCount?: number;
  readonly filesTruncated?: boolean;
  readonly commitsTruncated?: boolean;
  readonly escalateOn?: readonly string[];
  readonly mergeRiskEnabled?: boolean;
}

function collectHoldFloorCandidatePaths(files: readonly MergeRiskFileInput[]): readonly string[] {
  const paths: string[] = [];
  for (const file of files) {
    if (typeof file?.filename === "string" && file.filename !== "") {
      paths.push(file.filename);
    }
    const status = String(file?.status ?? "").trim();
    const isCopy = /^c/iu.test(status);
    if (!isCopy) {
      if (typeof file?.oldFilename === "string" && file.oldFilename !== "") {
        paths.push(file.oldFilename);
      }
      if (typeof file?.previousFilename === "string" && file.previousFilename !== "") {
        paths.push(file.previousFilename);
      }
    }
  }
  return paths;
}

function collectRiskSignals(params: {
  readonly files: readonly MergeRiskFileInput[];
  readonly commitsCount: number;
  readonly truncated: boolean;
}): { readonly signals: readonly MergeRiskSignal[]; readonly totalChangedLines: number } {
  const signals: MergeRiskSignal[] = [];
  let totalChangedLines = 0;
  for (const file of params.files) {
    totalChangedLines +=
      typeof file.changes === "number"
        ? file.changes
        : (file.additions ?? 0) + (file.deletions ?? 0);
  }
  const candidatePaths = [...new Set(collectHoldFloorCandidatePaths(params.files))];
  for (const rule of PATH_RISK_RULES) {
    const matchedPaths = candidatePaths.filter(
      (name) =>
        !(rule.excludeRoutinePaths && isRoutineDocOrTestPath(name)) && rule.pattern.test(name),
    );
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
  if (totalChangedLines > LARGE_DIFF_LINES || params.files.length > LARGE_DIFF_FILES) {
    signals.push(
      Object.freeze({
        id: LARGE_DIFF,
        weight: 20,
        reason: `large diff (${params.files.length} files, ${totalChangedLines} lines)`,
        matchedPaths: Object.freeze([]),
      }),
    );
  }
  if (params.commitsCount > HIGH_COMMIT_COUNT) {
    signals.push(
      Object.freeze({
        id: MANY_COMMITS,
        weight: 10,
        reason: `high commit count (${params.commitsCount} commits)`,
        matchedPaths: Object.freeze([]),
      }),
    );
  }
  if (params.truncated) {
    signals.push(
      Object.freeze({
        id: TRUNCATED_DIFF,
        weight: 60,
        reason: "diff or commit pagination hit GitHub API ceiling (fail-closed escalation)",
        matchedPaths: Object.freeze([]),
      }),
    );
  }
  return { signals: Object.freeze(signals), totalChangedLines };
}

function buildEscalationReasons(params: {
  readonly files: readonly MergeRiskFileInput[];
  readonly signals: readonly MergeRiskSignal[];
  readonly escalateOn: readonly string[];
  readonly truncated: boolean;
  readonly score: number;
  readonly tier: MergeRiskTier;
  readonly mergeRiskEnabled: boolean;
}): readonly string[] {
  const reasons: string[] = [];
  const candidatePaths = [...new Set(collectHoldFloorCandidatePaths(params.files))];
  const holdFloorPaths = matchHoldPathFloor(candidatePaths);
  if (holdFloorPaths.length > 0) {
    const extra = holdFloorPaths.length > 5 ? `, +${holdFloorPaths.length - 5} more` : "";
    reasons.push(`matched HOLD_PATH_FLOOR (${holdFloorPaths.slice(0, 5).join(", ")}${extra})`);
  }
  if (!params.mergeRiskEnabled) return Object.freeze(reasons);
  const escalateSet = new Set(params.escalateOn);
  for (const signal of params.signals) {
    if (escalateSet.has(signal.id)) reasons.push(`matched escalateOn rule '${signal.id}'`);
  }
  if (escalateSet.has("billing")) {
    const hardIacPaths = candidatePaths.filter(
      (p) => !isRoutineDocOrTestPath(p) && isHardBillingInfraPath(p),
    );
    if (hardIacPaths.length > 0) {
      const extra = hardIacPaths.length > 5 ? `, +${hardIacPaths.length - 5} more` : "";
      reasons.push(
        `matched hard-IaC billing path (${hardIacPaths.slice(0, 5).join(", ")}${extra})`,
      );
    }
  }
  if (params.truncated) reasons.push("truncated pull request metadata requires LLM review");
  if (params.tier === "critical") {
    reasons.push(`deterministic risk score ${params.score} reached critical tier`);
  }
  return Object.freeze(reasons);
}

export function scoreMergeRisk({
  files,
  commitsCount = 1,
  filesTruncated = false,
  commitsTruncated = false,
  escalateOn = ["security-path", "billing"],
  mergeRiskEnabled = true,
}: ScoreMergeRiskParams): MergeRiskAssessment {
  const truncated = Boolean(filesTruncated || commitsTruncated);
  const { signals, totalChangedLines } = collectRiskSignals({ files, commitsCount, truncated });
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
  const escalationReasons = buildEscalationReasons({
    files,
    signals,
    escalateOn,
    truncated,
    score,
    tier,
    mergeRiskEnabled,
  });

  return Object.freeze({
    score,
    tier,
    signals,
    escalateToLlm: escalationReasons.length > 0,
    escalationReasons,
    filesAnalyzed: files.length,
    totalChangedLines,
    truncated,
  });
}

export interface ShouldSkipSpecVerifyParams {
  readonly hasLinkedIssueCriteria?: boolean;
  readonly linkedIssueCriteriaCount?: number;
}

export function shouldSkipSpecVerify({
  hasLinkedIssueCriteria,
  linkedIssueCriteriaCount,
}: ShouldSkipSpecVerifyParams): SpecVerifySkipDecision {
  const skip = hasLinkedIssueCriteria === false || (linkedIssueCriteriaCount ?? 1) <= 0;
  return Object.freeze({
    skip,
    reason: skip
      ? "missing linked-issue structured acceptance criteria; deterministic skip (0 LLM tokens)"
      : "acceptance criteria need a check, whatever files the change touches",
  });
}
