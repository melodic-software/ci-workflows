/**
 * Pure fail-closed Codex App fallback evaluator for Claude `rate-limit` /
 * `credit-stop` / `CLAUDE_LANES_DISABLED` scenarios.
 * Zero Node builtins, zero I/O, zero hardcoded numeric GitHub user IDs.
 */

import {
  type CodexCommentInput,
  DEFAULT_CODEX_BOT_LOGIN,
  extractLatestCodexReviewState,
  hasTrustedCleanCodexSecurityReceipt,
  isTrustedCodexCommentAuthor,
  parseCodexReviewStateFromBody,
} from "./codex-comment-parser.ts";
import type {
  CodexFallbackInput,
  StageLegOutcomeInput,
} from "./verdict-types.ts";

export type {
  CodexBodyParseResult,
  CodexCommentAuthor,
  CodexCommentInput,
  CodexReviewState,
  CodexStageReviewState,
  CodexStateExtractionResult,
} from "./codex-comment-parser.ts";
export type { CodexFallbackInput, StageLegOutcomeInput };
export {
  DEFAULT_CODEX_BOT_LOGIN,
  extractLatestCodexReviewState,
  hasTrustedCleanCodexSecurityReceipt,
  isTrustedCodexCommentAuthor,
  parseCodexReviewStateFromBody,
};

export const CODEX_FALLBACK_PROVENANCE = "codex-fallback";

const CODEX_ELIGIBLE_FAILURE_CLASSES = new Set(["rate-limit", "credit-stop"]);
const HEX_40_REGEX = /^[0-9a-f]{40}$/iu;

export interface CodexFallbackEligibilityResult {
  readonly eligible: boolean;
  readonly trigger: string;
  readonly reason: string;
}

export interface EvaluateCodexFallbackParams {
  readonly lane: "code-review" | "security-review";
  readonly headSha: string;
  readonly comments: readonly CodexCommentInput[];
  readonly expectedBotUserId?: number | undefined;
  readonly expectedBotLogin?: string | undefined;
  readonly claudeDisabledByFlag?: boolean | undefined;
  readonly legOutcomes?: readonly StageLegOutcomeInput[] | undefined;
  readonly missingShardIds: readonly string[];
  readonly shardFailureClasses?:
    | Readonly<Record<string, string | null>>
    | undefined;
  readonly totalShardCount: number;
}

export interface CodexFallbackStageDecision {
  readonly satisfied: boolean;
  readonly eligible: boolean;
  readonly provenance: string;
  readonly trigger: string;
  readonly commentId: number | string | null;
  readonly reason: string;
}

function legFailureToken(leg: StageLegOutcomeInput): string {
  return String(leg.failureClass || leg.laneClass || "").trim();
}

/**
 * Determine whether missing Claude shard verdicts are strictly eligible for Codex fallback:
 * ONLY when Claude lanes were disabled via `CLAUDE_LANES_DISABLED` or every missing shard
 * failed strictly due to `rate-limit` or `credit-stop`.
 */
export function evaluateCodexFallbackEligibility(params: {
  readonly claudeDisabledByFlag?: boolean | undefined;
  readonly legOutcomes?: readonly StageLegOutcomeInput[] | undefined;
  readonly missingShardIds: readonly string[];
  readonly shardFailureClasses?:
    | Readonly<Record<string, string | null>>
    | undefined;
  readonly totalShardCount: number;
}): CodexFallbackEligibilityResult {
  const {
    claudeDisabledByFlag = false,
    legOutcomes = [],
    missingShardIds,
    shardFailureClasses = {},
    totalShardCount,
  } = params;

  if (missingShardIds.length === 0) {
    return Object.freeze({
      eligible: false,
      trigger: "",
      reason: "no missing shard verdicts",
    });
  }

  const executedLegs = legOutcomes.filter(
    (leg) =>
      leg &&
      leg.result !== "skipped" &&
      (leg.result === "failure" ||
        leg.handoff === true ||
        legFailureToken(leg) !== ""),
  );

  if (claudeDisabledByFlag) {
    const nonQuotaFailure = executedLegs.find(
      (leg) =>
        leg.result === "failure" &&
        !CODEX_ELIGIBLE_FAILURE_CLASSES.has(legFailureToken(leg)),
    );
    if (nonQuotaFailure) {
      return Object.freeze({
        eligible: false,
        trigger: "",
        reason: `non-quota leg failure '${legFailureToken(nonQuotaFailure) || "unknown"}'`,
      });
    }
    return Object.freeze({
      eligible: true,
      trigger: "claude-lanes-disabled",
      reason: "Claude review skipped by CLAUDE_LANES_DISABLED",
    });
  }

  if (totalShardCount > 1) {
    const triggers = new Set<string>();
    for (const shardId of missingShardIds) {
      const token = String(shardFailureClasses[shardId] ?? "").trim();
      if (!CODEX_ELIGIBLE_FAILURE_CLASSES.has(token)) {
        return Object.freeze({
          eligible: false,
          trigger: "",
          reason: `shard ${shardId} failure class '${token || "unknown"}' is not rate-limit/credit-stop`,
        });
      }
      triggers.add(token);
    }
    return Object.freeze({
      eligible: true,
      trigger: [...triggers].sort().join("+"),
      reason: `all ${missingShardIds.length} missing shard(s) hit ${[...triggers].sort().join("/")}`,
    });
  }

  const singleShardId = missingShardIds[0] ?? "";
  if (Object.hasOwn(shardFailureClasses, singleShardId)) {
    const shardToken = String(shardFailureClasses[singleShardId] ?? "").trim();
    if (shardToken !== "" && !CODEX_ELIGIBLE_FAILURE_CLASSES.has(shardToken)) {
      return Object.freeze({
        eligible: false,
        trigger: "",
        reason: `shard ${singleShardId} failure class '${shardToken}' is not rate-limit/credit-stop`,
      });
    }
    if (CODEX_ELIGIBLE_FAILURE_CLASSES.has(shardToken)) {
      return Object.freeze({
        eligible: true,
        trigger: shardToken,
        reason: `Claude hit ${shardToken}`,
      });
    }
  }

  const failedLegs = executedLegs.filter((leg) => leg.result === "failure");
  if (failedLegs.length > 0) {
    const tokens = failedLegs.map(legFailureToken);
    if (tokens.some((t) => !CODEX_ELIGIBLE_FAILURE_CLASSES.has(t))) {
      const bad = tokens.find((t) => !CODEX_ELIGIBLE_FAILURE_CLASSES.has(t));
      return Object.freeze({
        eligible: false,
        trigger: "",
        reason: `Claude leg failure class '${bad || "unknown"}' is not rate-limit/credit-stop`,
      });
    }
    const unique = [...new Set(tokens)].sort();
    return Object.freeze({
      eligible: true,
      trigger: unique.join("+"),
      reason: `Claude hit ${unique.join("/")}`,
    });
  }

  const lastExecuted = executedLegs[executedLegs.length - 1];
  const lastToken = lastExecuted ? legFailureToken(lastExecuted) : "";
  if (CODEX_ELIGIBLE_FAILURE_CLASSES.has(lastToken)) {
    return Object.freeze({
      eligible: true,
      trigger: lastToken,
      reason: `Claude hit ${lastToken}`,
    });
  }

  return Object.freeze({
    eligible: false,
    trigger: "",
    reason: `Claude failure class '${lastToken || "unknown"}' is not rate-limit/credit-stop`,
  });
}

function rejectFallback(
  eligible: boolean,
  trigger: string,
  commentId: number | string | null,
  reason: string,
): CodexFallbackStageDecision {
  return Object.freeze({
    satisfied: false,
    eligible,
    provenance: "",
    trigger,
    commentId,
    reason,
  });
}

/**
 * Evaluate whether a trusted Codex App review comment satisfies a missing review stage
 * at exact `headSha` with `status === "completed"` and `has_unresolved_findings === false`.
 */
export function evaluateCodexFallbackForStage(
  params: EvaluateCodexFallbackParams,
): CodexFallbackStageDecision {
  const headSha = String(params.headSha ?? "")
    .trim()
    .toLowerCase();
  if (!HEX_40_REGEX.test(headSha)) {
    return rejectFallback(
      false,
      "",
      null,
      "invalid headSha for codex-fallback",
    );
  }

  const eligibility = evaluateCodexFallbackEligibility({
    claudeDisabledByFlag: params.claudeDisabledByFlag,
    legOutcomes: params.legOutcomes,
    missingShardIds: params.missingShardIds,
    shardFailureClasses: params.shardFailureClasses,
    totalShardCount: params.totalShardCount,
  });
  if (!eligibility.eligible) {
    return rejectFallback(false, "", null, eligibility.reason);
  }

  const extracted = extractLatestCodexReviewState({
    comments: params.comments,
    expectedBotUserId: params.expectedBotUserId,
    expectedBotLogin: params.expectedBotLogin,
  });
  if (!extracted.ok || extracted.state === null) {
    return rejectFallback(
      true,
      eligibility.trigger,
      extracted.commentId,
      `${params.lane} codex-fallback rejected: ${extracted.reason}`,
    );
  }

  const stageState =
    params.lane === "code-review"
      ? extracted.state.code_review
      : extracted.state.security_review;
  if (stageState === null) {
    return rejectFallback(
      true,
      eligibility.trigger,
      extracted.commentId,
      `${params.lane} codex-fallback rejected: stage state is null`,
    );
  }
  if (stageState.commit_sha !== headSha) {
    return rejectFallback(
      true,
      eligibility.trigger,
      extracted.commentId,
      `${params.lane} codex-fallback rejected: commit_sha mismatch (${String(stageState.commit_sha)} != ${headSha})`,
    );
  }
  if (stageState.status !== "completed") {
    return rejectFallback(
      true,
      eligibility.trigger,
      extracted.commentId,
      `${params.lane} codex-fallback rejected: status '${String(stageState.status)}' is not completed`,
    );
  }
  if (stageState.has_unresolved_findings !== false) {
    const cleanSecurityReceipt =
      params.lane === "security-review" &&
      stageState.has_unresolved_findings === null &&
      hasTrustedCleanCodexSecurityReceipt({
        comments: params.comments,
        headSha,
        expectedBotUserId: params.expectedBotUserId,
        expectedBotLogin: params.expectedBotLogin,
      });
    if (!cleanSecurityReceipt) {
      return rejectFallback(
        true,
        eligibility.trigger,
        extracted.commentId,
        `${params.lane} codex-fallback rejected: has_unresolved_findings is ${String(stageState.has_unresolved_findings)}`,
      );
    }
  }

  return Object.freeze({
    satisfied: true,
    eligible: true,
    provenance: CODEX_FALLBACK_PROVENANCE,
    trigger: eligibility.trigger,
    commentId: extracted.commentId,
    reason: `${params.lane} passed via ${CODEX_FALLBACK_PROVENANCE} (${eligibility.trigger})`,
  });
}

/**
 * Reconcile a reduced review lane with optional Codex App fallback and commit failure reasons.
 */
export function resolveStageWithCodexFallback(params: {
  readonly lane: "code-review" | "security-review";
  readonly headSha: string;
  readonly totalShardCount: number;
  readonly laneResult: {
    readonly verdict: string;
    readonly missingShardIds: readonly string[];
    readonly hasNonMissingFailure: boolean;
  };
  readonly laneFailureReasons: readonly string[];
  readonly failureReasons: string[];
  readonly codexFallback?: CodexFallbackInput | undefined;
}): { readonly verdict: string; readonly provenance: string } {
  const {
    lane,
    headSha,
    totalShardCount,
    laneResult,
    laneFailureReasons,
    failureReasons,
    codexFallback,
  } = params;
  if (
    codexFallback &&
    laneResult.verdict === "fail" &&
    !laneResult.hasNonMissingFailure &&
    laneResult.missingShardIds.length > 0
  ) {
    const isCode = lane === "code-review";
    const decision = evaluateCodexFallbackForStage({
      lane,
      headSha,
      comments: codexFallback.comments ?? [],
      expectedBotUserId: codexFallback.expectedBotUserId,
      expectedBotLogin: codexFallback.expectedBotLogin,
      claudeDisabledByFlag: isCode
        ? codexFallback.codeClaudeDisabled
        : codexFallback.securityClaudeDisabled,
      legOutcomes: isCode
        ? codexFallback.codeLegOutcomes
        : codexFallback.securityLegOutcomes,
      missingShardIds: laneResult.missingShardIds,
      shardFailureClasses: isCode
        ? codexFallback.codeShardFailureClasses
        : codexFallback.securityShardFailureClasses,
      totalShardCount,
    });
    if (decision.satisfied) {
      return { verdict: "pass", provenance: decision.provenance };
    }
    failureReasons.push(...laneFailureReasons);
    if (decision.eligible && decision.reason) {
      failureReasons.push(decision.reason);
    }
    return { verdict: laneResult.verdict, provenance: "" };
  }
  failureReasons.push(...laneFailureReasons);
  return { verdict: laneResult.verdict, provenance: "" };
}
