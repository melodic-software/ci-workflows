/**
 * Pure fail-closed verdict reducer for `factory-pr-pipeline`.
 * Validates per-shard structured verdicts (`head_sha`, `coverage_mode`, `files_reviewed`)
 * without `Read`-transcript regexes and never reports green when a review leg failed/exhausted.
 * Zero Node builtins, zero I/O.
 */

import { resolveStageWithCodexFallback } from "./codex-fallback.ts";
import type {
  CoverageMode,
  IndexedShardContract,
  ReducedFindingSummary,
  ReducedPipelineVerdicts,
  ReducePrPipelineVerdictsParams,
  ReviewFindingRecord,
  ShardValidationResult,
  ShardVerdictEntry,
  ValidateShardReviewParams,
} from "./verdict-types.ts";

export type * from "./verdict-types.ts";

const CODE_VERDICT_PRIORITY = Object.freeze({
  fail: 4,
  "changes-requested": 3,
  escalate: 2,
  pass: 1,
});

const SECURITY_VERDICT_PRIORITY = Object.freeze({
  fail: 3,
  escalate: 2,
  pass: 1,
});

/** Normalize a repository-relative path for set comparison. */
export function normalizeReviewedPath(p: unknown): string {
  return String(p ?? "")
    .trim()
    .replace(/^\.\//u, "")
    .replaceAll("\\", "/");
}

function failShard(reason: string): ShardValidationResult {
  return { ok: false, verdict: "fail", reason, findings: [] };
}

/** Validate a single shard's structured review JSON against its manifest contract. */
export function validateShardReviewOutput({
  lane,
  shard,
  entry,
  headSha,
  expectedCoverageMode,
}: ValidateShardReviewParams): ShardValidationResult {
  const shardLabel = `${lane} ${shard.shardId}`;
  if (!entry?.data || typeof entry.data !== "object") {
    return failShard(
      `${shardLabel}: missing structured verdict artifact (credential legs failed or exhausted)`,
    );
  }
  const data = entry.data;
  if (data.head_sha !== headSha) {
    return failShard(
      `${shardLabel}: head_sha mismatch (${String(data.head_sha)} != ${headSha})`,
    );
  }
  if (data.coverage_mode !== expectedCoverageMode) {
    return failShard(
      `${shardLabel}: coverage_mode mismatch (${String(data.coverage_mode)} != ${expectedCoverageMode})`,
    );
  }

  const reviewedSet = new Set(
    Array.isArray(data.files_reviewed)
      ? data.files_reviewed.map(normalizeReviewedPath).filter(Boolean)
      : [],
  );
  const missing = (shard.requiredFilesReviewed ?? [])
    .map(normalizeReviewedPath)
    .filter((f) => Boolean(f) && !reviewedSet.has(f));
  if (missing.length > 0) {
    return failShard(
      `${shardLabel}: files_reviewed omitted ${missing.length} required file(s) (${missing.slice(0, 3).join(", ")})`,
    );
  }

  const allowed =
    lane === "code-review" ? CODE_VERDICT_PRIORITY : SECURITY_VERDICT_PRIORITY;
  const verdict = String(data.verdict ?? "");
  const findings = Array.isArray(data.findings) ? data.findings : [];
  if (!Object.hasOwn(allowed, verdict) || verdict === "fail") {
    if (lane === "security-review" && verdict === "fail") {
      return {
        ok: true,
        verdict: "fail",
        reason: `${shardLabel}: security review reported fail`,
        findings,
      };
    }
    return failShard(`${shardLabel}: unexpected verdict '${verdict}'`);
  }
  return { ok: true, verdict, reason: "", findings };
}

interface ReduceShardLaneResult {
  readonly verdict: string;
  readonly missingShardIds: readonly string[];
  readonly hasNonMissingFailure: boolean;
}

function reduceShardLane(params: {
  readonly lane: "code-review" | "security-review";
  readonly shards: readonly IndexedShardContract[];
  readonly verdictsByShard: Readonly<Record<string, ShardVerdictEntry | null>>;
  readonly priorityTable: Readonly<Record<string, number>>;
  readonly headSha: string;
  readonly expectedCoverageMode: CoverageMode;
  readonly failureReasons: string[];
  readonly findingsOut: ReviewFindingRecord[];
}): ReduceShardLaneResult {
  const {
    lane,
    shards,
    verdictsByShard,
    priorityTable,
    headSha,
    expectedCoverageMode,
    failureReasons,
    findingsOut,
  } = params;
  if (shards.length === 0) {
    failureReasons.push(`${lane}: no shards present in partition summary`);
    return { verdict: "fail", missingShardIds: [], hasNonMissingFailure: true };
  }
  let worstPriority = 0;
  let laneVerdict = "skip";
  let hasNonMissingFailure = false;
  const missingShardIds: string[] = [];
  for (const shard of shards) {
    const entry =
      verdictsByShard[shard.shardId] ?? verdictsByShard[shard.id] ?? null;
    const isMissing = !entry?.data || typeof entry.data !== "object";
    if (isMissing) missingShardIds.push(shard.shardId);
    const res = validateShardReviewOutput({
      lane,
      shard,
      entry,
      headSha,
      expectedCoverageMode,
    });
    if (!isMissing && res.verdict !== "pass") {
      hasNonMissingFailure = true;
    }
    if (res.reason) failureReasons.push(res.reason);
    findingsOut.push(...res.findings);
    const p = priorityTable[res.verdict] ?? priorityTable.fail ?? 4;
    if (p > worstPriority) {
      worstPriority = p;
      laneVerdict = res.verdict;
    }
  }
  return { verdict: laneVerdict, missingShardIds, hasNonMissingFailure };
}

function summarizeFinding(
  lane: "security" | "code",
  finding: ReviewFindingRecord | null | undefined,
): ReducedFindingSummary {
  return {
    lane,
    severity: String(finding?.severity ?? "info"),
    path: String(finding?.path ?? ""),
    line:
      typeof finding?.line === "number" && Number.isFinite(finding.line)
        ? finding.line
        : 0,
    message: String(finding?.message ?? "").slice(0, 280),
    action: String(finding?.remediation ?? finding?.suggestion ?? "").slice(
      0,
      200,
    ),
  };
}

/** Reduce all shard and stage outputs into a fail-closed pipeline verdict. */
export function reducePrPipelineVerdicts({
  headSha,
  ctxResult,
  stage,
  runCodeReview,
  runSecurityReview,
  runSpecVerify,
  specEnabled,
  specSkip,
  securitySkipReason = "",
  shards,
  expectedCoverageMode,
  codeVerdictsByShard = {},
  securityVerdictsByShard = {},
  specResult = "skipped",
  specArtifactData = null,
  dependabotTier = "not-dependabot",
  codexFallback,
}: ReducePrPipelineVerdictsParams): ReducedPipelineVerdicts {
  const failureReasons: string[] = [];
  const holdReasons: string[] = [];
  let codeVerdict = "skip";
  let codeProvenance = "";
  let securityVerdict = "skip";
  let securityProvenance = "";
  const effectiveSecuritySkipReason =
    !runSecurityReview && securitySkipReason ? securitySkipReason : "";
  let specStatus = "skip";
  let verifyHold = false;
  const codeFindings: ReviewFindingRecord[] = [];
  const securityFindings: ReviewFindingRecord[] = [];

  if (ctxResult !== "success") {
    verifyHold = true;
    specStatus = "hold";
    failureReasons.push(`resolve-pr-context ended with '${ctxResult}'`);
  } else {
    if (runCodeReview) {
      const codeFailureReasons: string[] = [];
      const codeRes = reduceShardLane({
        lane: "code-review",
        shards,
        verdictsByShard: codeVerdictsByShard,
        priorityTable: CODE_VERDICT_PRIORITY,
        headSha,
        expectedCoverageMode,
        failureReasons: codeFailureReasons,
        findingsOut: codeFindings,
      });
      const resolvedCode = resolveStageWithCodexFallback({
        lane: "code-review",
        headSha,
        totalShardCount: shards.length,
        laneResult: codeRes,
        laneFailureReasons: codeFailureReasons,
        failureReasons,
        codexFallback,
      });
      codeVerdict = resolvedCode.verdict;
      codeProvenance = resolvedCode.provenance;
      if (codeVerdict === "changes-requested") {
        failureReasons.push(
          `code-review requested changes (${codeFindings.length} finding(s))`,
        );
      }
    }
    if (runSecurityReview) {
      const secFailureReasons: string[] = [];
      const secRes = reduceShardLane({
        lane: "security-review",
        shards,
        verdictsByShard: securityVerdictsByShard,
        priorityTable: SECURITY_VERDICT_PRIORITY,
        headSha,
        expectedCoverageMode,
        failureReasons: secFailureReasons,
        findingsOut: securityFindings,
      });
      const resolvedSec = resolveStageWithCodexFallback({
        lane: "security-review",
        headSha,
        totalShardCount: shards.length,
        laneResult: secRes,
        laneFailureReasons: secFailureReasons,
        failureReasons,
        codexFallback,
      });
      securityVerdict = resolvedSec.verdict;
      securityProvenance = resolvedSec.provenance;
    }

    if ((stage === "all" || stage === "spec-verify") && specEnabled) {
      if (specSkip && !runSpecVerify) {
        specStatus = "skip";
        verifyHold = false;
      } else {
        verifyHold = true;
        specStatus = "hold";
        if (
          specResult === "success" &&
          specArtifactData?.head_sha === headSha
        ) {
          const criteria = Array.isArray(specArtifactData.criteria_checked)
            ? specArtifactData.criteria_checked
            : [];
          const allPassed =
            criteria.length > 0 &&
            criteria.every(
              (c) =>
                c.status === "pass" &&
                c.exit_code === 0 &&
                typeof c.proof_command === "string" &&
                c.proof_command.trim() !== "",
            );
          if (allPassed && specArtifactData.verdict === "pass") {
            specStatus = "pass";
            verifyHold = false;
          } else if (
            specArtifactData.verdict === "fail" ||
            criteria.some((c) => c.status === "fail")
          ) {
            specStatus = "fail";
            verifyHold = true;
            failureReasons.push("spec-verify failed criteria check");
          }
        }
      }
    }
  }

  const isDependabotAutoSkip =
    dependabotTier === "auto" && !runCodeReview && !runSecurityReview;
  if (expectedCoverageMode === "risk-prioritized" && !isDependabotAutoSkip) {
    verifyHold = true;
    holdReasons.push(
      "risk-prioritized coverage mode inspected bulk files via stat/sampled hunks",
    );
  }

  const hasFail =
    ctxResult !== "success" ||
    codeVerdict === "changes-requested" ||
    codeVerdict === "fail" ||
    securityVerdict === "fail" ||
    specStatus === "fail";
  const hasHold =
    verifyHold || codeVerdict === "escalate" || securityVerdict === "escalate";
  const pipelineOutcome = hasFail ? "fail" : hasHold ? "hold" : "pass";

  const sevRank: Record<string, number> = { error: 0, warning: 1, info: 2 };
  const findingsSummary = [
    ...securityFindings.map((f) => summarizeFinding("security", f)),
    ...codeFindings.map((f) => summarizeFinding("code", f)),
  ]
    .sort((a, b) => {
      const sDiff = (sevRank[a.severity] ?? 3) - (sevRank[b.severity] ?? 3);
      return sDiff !== 0
        ? sDiff
        : a.lane === b.lane
          ? 0
          : a.lane === "security"
            ? -1
            : 1;
    })
    .slice(0, 25);

  return {
    codeVerdict,
    codeProvenance,
    securityVerdict,
    securityProvenance,
    securitySkipReason: effectiveSecuritySkipReason,
    specStatus,
    verifyHold,
    pipelineOutcome,
    shouldSetFailed: pipelineOutcome === "fail",
    failureReasons,
    holdReasons,
    codeFindingsCount: codeFindings.length,
    securityFindingsCount: securityFindings.length,
    findingsSummary,
    shardsEvaluated: shards.length,
  };
}
