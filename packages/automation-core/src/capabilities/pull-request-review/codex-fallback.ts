/**
 * Pure fail-closed Codex App fallback evaluator for disabled or rate-limited
 * / credit-stopped provider legs.
 * Zero Node builtins, zero I/O, zero hardcoded numeric GitHub user IDs.
 */

import {
  type CodexCommentInput,
  type CodexStateExtractionResult,
  DEFAULT_CODEX_BOT_LOGIN,
  extractCodexReviewStates,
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
  extractCodexReviewStates,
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
  readonly missingPartitionIds: readonly string[];
  readonly partitionFailureClasses?:
    | Readonly<Record<string, string | null>>
    | undefined;
  readonly totalPartitionCount: number;
}

export interface CodexFallbackStageDecision {
  readonly satisfied: boolean;
  readonly eligible: boolean;
  readonly hasUnresolvedFindings: boolean;
  readonly provenance: string;
  readonly trigger: string;
  readonly commentId: number | string | null;
  readonly reason: string;
}

function legFailureToken(leg: StageLegOutcomeInput): string {
  return String(leg.failureClass || leg.laneClass || "").trim();
}

function isStrictFalse(value: boolean | null | undefined): boolean {
  return typeof value === "boolean" && !value;
}

function isStrictTrue(value: boolean | null | undefined): boolean {
  return typeof value === "boolean" && value;
}

function checkDisabledEligibility(
  executedLegs: readonly StageLegOutcomeInput[],
): CodexFallbackEligibilityResult {
  const nonQuota = executedLegs.find(
    (leg) =>
      leg.result === "failure" &&
      !CODEX_ELIGIBLE_FAILURE_CLASSES.has(legFailureToken(leg)),
  );
  if (nonQuota) {
    return Object.freeze({
      eligible: false,
      trigger: "",
      reason: `non-quota leg failure '${legFailureToken(nonQuota) || "unknown"}'`,
    });
  }
  return Object.freeze({
    eligible: true,
    trigger: "claude-lanes-disabled",
    reason: "Claude review skipped by automation/provider switch",
  });
}

function checkMultiPartitionEligibility(
  missingPartitionIds: readonly string[],
  partitionFailureClasses: Readonly<Record<string, string | null>>,
): CodexFallbackEligibilityResult {
  const triggers = new Set<string>();
  for (const partitionId of missingPartitionIds) {
    const token = String(partitionFailureClasses[partitionId] ?? "").trim();
    if (!CODEX_ELIGIBLE_FAILURE_CLASSES.has(token)) {
      return Object.freeze({
        eligible: false,
        trigger: "",
        reason: `partition ${partitionId} failure class '${token || "unknown"}' is not rate-limit/credit-stop`,
      });
    }
    triggers.add(token);
  }
  const sorted = [...triggers].sort((a, b) => a.localeCompare(b));
  return Object.freeze({
    eligible: true,
    trigger: sorted.join("+"),
    reason: `all ${missingPartitionIds.length} missing partition(s) hit ${sorted.join("/")}`,
  });
}

function checkFailedLegsEligibility(
  failedLegs: readonly StageLegOutcomeInput[],
): CodexFallbackEligibilityResult {
  const tokens = failedLegs.map(legFailureToken);
  if (tokens.some((t) => !CODEX_ELIGIBLE_FAILURE_CLASSES.has(t))) {
    const bad = tokens.find((t) => !CODEX_ELIGIBLE_FAILURE_CLASSES.has(t));
    return Object.freeze({
      eligible: false,
      trigger: "",
      reason: `Claude leg failure class '${bad || "unknown"}' is not rate-limit/credit-stop`,
    });
  }
  const unique = [...new Set(tokens)].sort((a, b) => a.localeCompare(b));
  return Object.freeze({
    eligible: true,
    trigger: unique.join("+"),
    reason: `Claude hit ${unique.join("/")}`,
  });
}

/**
 * Determine whether missing Claude partition verdicts are strictly eligible for Codex fallback:
 * ONLY when Claude review was disabled by switch or every missing partition
 * failed strictly due to `rate-limit` or `credit-stop`.
 */
export function evaluateCodexFallbackEligibility(params: {
  readonly claudeDisabledByFlag?: boolean | undefined;
  readonly legOutcomes?: readonly StageLegOutcomeInput[] | undefined;
  readonly missingPartitionIds: readonly string[];
  readonly partitionFailureClasses?:
    | Readonly<Record<string, string | null>>
    | undefined;
  readonly totalPartitionCount: number;
}): CodexFallbackEligibilityResult {
  const {
    claudeDisabledByFlag = false,
    legOutcomes = [],
    missingPartitionIds,
    partitionFailureClasses = {},
    totalPartitionCount,
  } = params;

  if (missingPartitionIds.length === 0) {
    return Object.freeze({
      eligible: false,
      trigger: "",
      reason: "no missing partition verdicts",
    });
  }

  const executedLegs = legOutcomes.filter(
    (leg) =>
      leg &&
      leg.result !== "skipped" &&
      (leg.result === "failure" ||
        isStrictTrue(leg.handoff) ||
        legFailureToken(leg) !== ""),
  );

  if (claudeDisabledByFlag) return checkDisabledEligibility(executedLegs);
  if (totalPartitionCount > 1) {
    return checkMultiPartitionEligibility(
      missingPartitionIds,
      partitionFailureClasses,
    );
  }

  const singleId = missingPartitionIds[0] ?? "";
  if (Object.hasOwn(partitionFailureClasses, singleId)) {
    const token = String(partitionFailureClasses[singleId] ?? "").trim();
    if (token !== "" && !CODEX_ELIGIBLE_FAILURE_CLASSES.has(token)) {
      return Object.freeze({
        eligible: false,
        trigger: "",
        reason: `partition ${singleId} failure class '${token}' is not rate-limit/credit-stop`,
      });
    }
    if (CODEX_ELIGIBLE_FAILURE_CLASSES.has(token)) {
      return Object.freeze({
        eligible: true,
        trigger: token,
        reason: `Claude hit ${token}`,
      });
    }
  }

  const failedLegs = executedLegs.filter((leg) => leg.result === "failure");
  if (failedLegs.length > 0) return checkFailedLegsEligibility(failedLegs);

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

/** True when the Codex review that stood in for a lane never reported a finding. */
export function codexReviewFoundNothing(
  lane: "code-review" | "security-review",
  codexFallback: CodexFallbackInput | undefined,
): boolean {
  return extractCodexReviewStates({
    comments: codexFallback?.comments ?? [],
    expectedBotUserId: codexFallback?.expectedBotUserId,
    expectedBotLogin: codexFallback?.expectedBotLogin,
  }).every(({ state }) => {
    const review =
      lane === "code-review" ? state?.code_review : state?.security_review;
    if (!review) return false;
    return (
      isStrictFalse(review.has_any_findings) ||
      (review.has_any_findings === null &&
        review.has_unresolved_findings === null)
    );
  });
}

function rejectFallback(
  eligible: boolean,
  trigger: string,
  commentId: number | string | null,
  reason: string,
  hasUnresolvedFindings = false,
): CodexFallbackStageDecision {
  return Object.freeze({
    satisfied: false,
    eligible,
    hasUnresolvedFindings,
    provenance: "",
    trigger,
    commentId,
    reason,
  });
}

function rejectReviewState(
  params: EvaluateCodexFallbackParams,
  headSha: string,
  trigger: string,
  extracted: CodexStateExtractionResult,
): CodexFallbackStageDecision | undefined {
  if (!extracted.ok || extracted.state === null) {
    return rejectFallback(
      true,
      trigger,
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
      trigger,
      extracted.commentId,
      `${params.lane} codex-fallback rejected: stage state is null`,
    );
  }
  if (stageState.commit_sha !== headSha) {
    return rejectFallback(
      true,
      trigger,
      extracted.commentId,
      `${params.lane} codex-fallback rejected: commit_sha mismatch (${String(stageState.commit_sha)} != ${headSha})`,
    );
  }
  if (stageState.status !== "completed") {
    return rejectFallback(
      true,
      trigger,
      extracted.commentId,
      `${params.lane} codex-fallback rejected: status '${String(stageState.status)}' is not completed`,
      isStrictTrue(stageState.has_unresolved_findings),
    );
  }
  if (!isStrictFalse(stageState.has_unresolved_findings)) {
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
        trigger,
        extracted.commentId,
        `${params.lane} codex-fallback rejected: has_unresolved_findings is ${String(stageState.has_unresolved_findings)}`,
        isStrictTrue(stageState.has_unresolved_findings),
      );
    }
  }
  return undefined;
}

/**
 * Evaluate whether trusted Codex App review comments satisfy a missing review stage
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
    missingPartitionIds: params.missingPartitionIds,
    partitionFailureClasses: params.partitionFailureClasses,
    totalPartitionCount: params.totalPartitionCount,
  });
  if (!eligibility.eligible) {
    return rejectFallback(false, "", null, eligibility.reason);
  }

  const states = extractCodexReviewStates({
    comments: params.comments,
    expectedBotUserId: params.expectedBotUserId,
    expectedBotLogin: params.expectedBotLogin,
  });
  const rejections = states.flatMap(
    (extracted) =>
      rejectReviewState(params, headSha, eligibility.trigger, extracted) ?? [],
  );
  const rejection =
    rejections.find((decision) => decision.hasUnresolvedFindings) ??
    rejections[0];
  if (rejection) return rejection;

  return Object.freeze({
    satisfied: true,
    eligible: true,
    hasUnresolvedFindings: false,
    provenance: CODEX_FALLBACK_PROVENANCE,
    trigger: eligibility.trigger,
    commentId: states[0]?.commentId ?? null,
    reason: `${params.lane} passed via ${CODEX_FALLBACK_PROVENANCE} (${eligibility.trigger})`,
  });
}
