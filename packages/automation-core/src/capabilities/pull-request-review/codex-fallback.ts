import { SHA_PATTERN } from "#shared/kernel/index.ts";

import {
  type CodexCommentInput,
  type CodexStateExtractionResult,
  DEFAULT_CODEX_BOT_LOGIN,
  extractCodexReviewStates,
  hasTrustedCleanCodexSecurityReceipt,
  isTrustedCodexCommentAuthor,
  parseCodexReviewStateFromBody,
} from "./codex-comment-parser.ts";
import type { CodexFallbackInput, StageLegOutcomeInput } from "./verdict-types.ts";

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

const LANE_DISABLED_TRIGGER = "review-lane-disabled";

export const CODEX_ELIGIBLE_FAILURE_CLASSES: ReadonlySet<string> = new Set([
  "rate-limit",
  "credit-stop",
]);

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
  readonly baseChangedAt?: string | null | undefined;
  readonly disabledByFlag?: boolean | undefined;
  readonly legOutcomes?: readonly StageLegOutcomeInput[] | undefined;
  readonly missingPartitionIds: readonly string[];
  readonly partitionFailureClasses?: Readonly<Record<string, string | null>> | undefined;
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

export function legFailureToken(leg: StageLegOutcomeInput): string {
  return String(leg.failureClass || leg.laneClass || "").trim();
}

export function isFailedLeg(leg: StageLegOutcomeInput): boolean {
  return leg.result === "failure" || leg.result === "cancelled";
}

function isStrictFalse(value: boolean | null | undefined): boolean {
  return typeof value === "boolean" && !value;
}

function isStrictTrue(value: boolean | null | undefined): boolean {
  return typeof value === "boolean" && value;
}

function ineligible(reason: string): CodexFallbackEligibilityResult {
  return Object.freeze({ eligible: false, trigger: "", reason });
}

function eligible(trigger: string, reason: string): CodexFallbackEligibilityResult {
  return Object.freeze({ eligible: true, trigger, reason });
}

function quotaReached(...tokens: string[]): CodexFallbackEligibilityResult {
  return eligible(tokens.join("+"), `review hit ${tokens.join("/")}`);
}

function checkDisabledEligibility(
  executedLegs: readonly StageLegOutcomeInput[],
): CodexFallbackEligibilityResult {
  const nonQuota = executedLegs.find(
    (leg) => isFailedLeg(leg) && !CODEX_ELIGIBLE_FAILURE_CLASSES.has(legFailureToken(leg)),
  );
  if (nonQuota) {
    return ineligible(`non-quota leg failure '${legFailureToken(nonQuota) || "unknown"}'`);
  }
  return eligible(LANE_DISABLED_TRIGGER, "review skipped by automation/provider switch");
}

function checkMultiPartitionEligibility(
  missingPartitionIds: readonly string[],
  partitionFailureClasses: Readonly<Record<string, string | null>>,
): CodexFallbackEligibilityResult {
  const triggers = new Set<string>();
  for (const partitionId of missingPartitionIds) {
    const token = String(partitionFailureClasses[partitionId] ?? "").trim();
    if (!CODEX_ELIGIBLE_FAILURE_CLASSES.has(token)) {
      return ineligible(
        `partition ${partitionId} failure class '${token || "unknown"}' is not rate-limit/credit-stop`,
      );
    }
    triggers.add(token);
  }
  const sorted = [...triggers].sort((a, b) => a.localeCompare(b));
  return eligible(
    sorted.join("+"),
    `all ${missingPartitionIds.length} missing partition(s) hit ${sorted.join("/")}`,
  );
}

function checkFailedLegsEligibility(
  failedLegs: readonly StageLegOutcomeInput[],
): CodexFallbackEligibilityResult {
  const tokens = failedLegs.map(legFailureToken);
  const bad = tokens.find((t) => !CODEX_ELIGIBLE_FAILURE_CLASSES.has(t));
  if (bad !== undefined) {
    return ineligible(
      `review leg failure class '${bad || "unknown"}' is not rate-limit/credit-stop`,
    );
  }
  const unique = [...new Set(tokens)].sort((a, b) => a.localeCompare(b));
  return quotaReached(...unique);
}

function checkSinglePartitionEligibility(
  partitionId: string,
  partitionFailureClasses: Readonly<Record<string, string | null>>,
  executedLegs: readonly StageLegOutcomeInput[],
): CodexFallbackEligibilityResult {
  if (Object.hasOwn(partitionFailureClasses, partitionId)) {
    const token = String(partitionFailureClasses[partitionId] ?? "").trim();
    if (token !== "" && !CODEX_ELIGIBLE_FAILURE_CLASSES.has(token)) {
      return ineligible(
        `partition ${partitionId} failure class '${token}' is not rate-limit/credit-stop`,
      );
    }
    if (CODEX_ELIGIBLE_FAILURE_CLASSES.has(token)) {
      return quotaReached(token);
    }
  }

  const failedLegs = executedLegs.filter(isFailedLeg);
  if (failedLegs.length > 0) return checkFailedLegsEligibility(failedLegs);

  const lastExecuted = executedLegs[executedLegs.length - 1];
  const lastToken = lastExecuted ? legFailureToken(lastExecuted) : "";
  if (CODEX_ELIGIBLE_FAILURE_CLASSES.has(lastToken)) {
    return quotaReached(lastToken);
  }

  return ineligible(
    `review failure class '${lastToken || "unknown"}' is not rate-limit/credit-stop`,
  );
}

export function evaluateCodexFallbackEligibility(
  params: Pick<
    EvaluateCodexFallbackParams,
    | "disabledByFlag"
    | "legOutcomes"
    | "missingPartitionIds"
    | "partitionFailureClasses"
    | "totalPartitionCount"
  >,
): CodexFallbackEligibilityResult {
  const {
    disabledByFlag = false,
    legOutcomes = [],
    missingPartitionIds,
    partitionFailureClasses = {},
    totalPartitionCount,
  } = params;

  if (missingPartitionIds.length === 0) {
    return ineligible("no missing partition verdicts");
  }

  const executedLegs = legOutcomes.filter(
    (leg) =>
      leg &&
      leg.result !== "skipped" &&
      (isFailedLeg(leg) || isStrictTrue(leg.handoff) || legFailureToken(leg) !== ""),
  );

  if (disabledByFlag) return checkDisabledEligibility(executedLegs);
  if (executedLegs.some((leg) => isFailedLeg(leg) && legFailureToken(leg) === "")) {
    return ineligible("a review leg failed without a failure class");
  }
  if (totalPartitionCount > 1) {
    return checkMultiPartitionEligibility(missingPartitionIds, partitionFailureClasses);
  }

  return checkSinglePartitionEligibility(
    missingPartitionIds[0] ?? "",
    partitionFailureClasses,
    executedLegs,
  );
}

export function codexReviewFoundNothing(
  lane: "code-review" | "security-review",
  codexFallback: CodexFallbackInput | undefined,
): boolean {
  return extractCodexReviewStates({
    comments: codexFallback?.comments ?? [],
    expectedBotUserId: codexFallback?.expectedBotUserId,
    expectedBotLogin: codexFallback?.expectedBotLogin,
  }).every(({ state }) => {
    const review = lane === "code-review" ? state?.code_review : state?.security_review;
    if (!review) return false;
    return (
      isStrictFalse(review.has_any_findings) ||
      (review.has_any_findings === null && review.has_unresolved_findings === null)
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
  const reject = (cause: string, hasUnresolvedFindings = false) =>
    rejectFallback(
      true,
      trigger,
      extracted.commentId,
      `${params.lane} codex-fallback rejected: ${cause}`,
      hasUnresolvedFindings,
    );
  if (!extracted.ok || extracted.state === null) {
    return reject(extracted.reason);
  }

  const stageState =
    params.lane === "code-review" ? extracted.state.code_review : extracted.state.security_review;
  if (stageState === null) return reject("stage state is null");
  if (stageState.commit_sha !== headSha) {
    return reject(`commit_sha mismatch (${String(stageState.commit_sha)} != ${headSha})`);
  }
  const unresolved = stageState.has_unresolved_findings;
  if (stageState.status !== "completed") {
    return reject(
      `status '${String(stageState.status)}' is not completed`,
      isStrictTrue(unresolved),
    );
  }
  if (!isStrictFalse(unresolved)) {
    const cleanSecurityReceipt =
      params.lane === "security-review" &&
      unresolved === null &&
      hasTrustedCleanCodexSecurityReceipt({
        comments: params.comments,
        headSha,
        expectedBotUserId: params.expectedBotUserId,
        expectedBotLogin: params.expectedBotLogin,
        baseChangedAt: params.baseChangedAt,
      });
    if (!cleanSecurityReceipt) {
      return reject(`has_unresolved_findings is ${String(unresolved)}`, isStrictTrue(unresolved));
    }
  }
  return extracted.outdated?.includes(params.lane)
    ? reject("older than the base change")
    : undefined;
}

export function evaluateCodexFallbackForStage(
  params: EvaluateCodexFallbackParams,
): CodexFallbackStageDecision {
  const headSha = params.headSha.trim().toLowerCase();
  if (!SHA_PATTERN.test(headSha)) {
    return rejectFallback(false, "", null, "invalid headSha for codex-fallback");
  }

  const eligibility = evaluateCodexFallbackEligibility(params);
  if (!eligibility.eligible) {
    return rejectFallback(false, "", null, eligibility.reason);
  }

  const states = extractCodexReviewStates({
    comments: params.comments,
    expectedBotUserId: params.expectedBotUserId,
    expectedBotLogin: params.expectedBotLogin,
    baseChangedAt: params.baseChangedAt,
  });
  const rejections = states.flatMap(
    (extracted) => rejectReviewState(params, headSha, eligibility.trigger, extracted) ?? [],
  );
  const rejection = rejections.find((decision) => decision.hasUnresolvedFindings) ?? rejections[0];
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
