/**
 * Pure wait/poll state machine for Codex App fallback reviews when review legs
 * are disabled or quota-exhausted.
 * Zero Node builtins, zero I/O, zero hardcoded numeric GitHub user IDs.
 */

import {
  CODEX_BOT_USER_ID,
  CODEX_BOT_USER_LOGIN,
} from "#shared/kernel/index.ts";

import {
  type CodexCommentInput,
  type CodexStageReviewState,
  extractCodexReviewStates,
  isAfterBaseChange,
} from "./codex-comment-parser.ts";

export const CODEX_CODE_REQUEST_MARKER_PREFIX =
  "<!-- automation-codex-code-request:";
export const CODEX_SECURITY_REQUEST_MARKER_PREFIX =
  "<!-- automation-codex-security-request:";
/** Account that the review workflow posts its Codex requests from. */
export const CODEX_REQUEST_AUTHOR_LOGIN = "github-actions[bot]";
export const DEFAULT_POLL_INTERVAL_MS = 15_000;
export const DEFAULT_MAX_WAIT_MS = 240_000;
export const DEFAULT_INITIAL_OPEN_GRACE_MS = 20_000;
export const DEFAULT_REQUEST_ACK_GRACE_MS = 45_000;

const HEX_40_REGEX = /^[0-9a-f]{40}$/iu;

export type CodexFallbackWaitStage = "code-review" | "security-review";

export interface EvaluateCodexFallbackWaitStepParams {
  readonly headSha: string;
  readonly comments: readonly CodexCommentInput[];
  readonly needCodeReview: boolean;
  readonly needSecurityReview: boolean;
  readonly elapsedMs: number;
  readonly requestPostedAtMs?: number | null | undefined;
  readonly maxWaitMs?: number | undefined;
  readonly pollIntervalMs?: number | undefined;
  readonly initialOpenGraceMs?: number | undefined;
  readonly requestAckGraceMs?: number | undefined;
  readonly expectedBotUserId?: number | undefined;
  readonly expectedBotLogin?: string | undefined;
  readonly baseChangedAt?: string | undefined;
}

export type CodexFallbackWaitDecision =
  | {
      readonly action: "done";
      readonly reason:
        | "no-codex-fallback-needed"
        | "invalid-head-sha"
        | "codex-stages-completed"
        | "max-wait-exceeded"
        | "codex-request-unacknowledged";
    }
  | {
      readonly action: "request";
      readonly stages: readonly [CodexFallbackWaitStage];
      readonly commentBody: string;
      readonly reason:
        | "request-codex-security-review"
        | "request-codex-code-review";
    }
  | {
      readonly action: "wait";
      readonly delayMs: number;
      readonly reason: "awaiting-codex-review";
    };

function nonNegativeNumber(
  value: number | undefined,
  fallback: number,
): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : fallback;
}

function positiveNumber(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : fallback;
}

function isStageAtShaWithStatus(
  stage: CodexStageReviewState | null | undefined,
  headSha: string,
  status: string,
): boolean {
  return (
    stage !== null &&
    stage !== undefined &&
    stage.commit_sha === headSha &&
    stage.status === status
  );
}

function hasPostedRequest(
  comments: readonly CodexCommentInput[],
  requestBody: string,
  baseChangedAt: string | undefined,
): boolean {
  return comments.some(
    (comment) =>
      comment?.user?.login === CODEX_REQUEST_AUTHOR_LOGIN &&
      isAfterBaseChange(comment, baseChangedAt) &&
      typeof comment.body === "string" &&
      comment.body.replace(/\r\n/gu, "\n").trim() === requestBody,
  );
}

function evaluateRequestedWaitAction(params: {
  readonly codeMissing: boolean;
  readonly secMissing: boolean;
  readonly codeRunning: boolean;
  readonly secRunning: boolean;
  readonly hasCodeMarker: boolean;
  readonly hasSecMarker: boolean;
  readonly elapsedMs: number;
  readonly requestPostedAtMs: number;
  readonly requestAckGraceMs: number;
  readonly pollIntervalMs: number;
  readonly maxWaitMs: number;
}): CodexFallbackWaitDecision {
  const anyRunning =
    (params.codeMissing && params.codeRunning) ||
    (params.secMissing && params.secRunning);
  const allRequested =
    (!params.codeMissing || params.hasCodeMarker) &&
    (!params.secMissing || params.hasSecMarker);
  if (
    allRequested &&
    !anyRunning &&
    params.elapsedMs - params.requestPostedAtMs >= params.requestAckGraceMs
  ) {
    return Object.freeze({
      action: "done",
      reason: "codex-request-unacknowledged",
    });
  }
  return Object.freeze({
    action: "wait",
    delayMs: Math.min(
      params.pollIntervalMs,
      Math.max(0, params.maxWaitMs - params.elapsedMs),
    ),
    reason: "awaiting-codex-review",
  });
}

/** `requestedAfter` is set only when Codex's finished review is older than it. */
interface WaitLaneInput {
  readonly review: CodexStageReviewState | null | undefined;
  readonly requestedAfter: string | undefined;
}

function decidePendingWaitAction(params: {
  readonly headSha: string;
  readonly comments: readonly CodexCommentInput[];
  readonly security: WaitLaneInput;
  readonly code: WaitLaneInput;
  readonly needCodeReview: boolean;
  readonly needSecurityReview: boolean;
  readonly elapsedMs: number;
  readonly maxWaitMs: number;
  readonly pollIntervalMs: number;
  readonly initialOpenGraceMs: number;
  readonly requestAckGraceMs: number;
  readonly requestPostedAtMs: number;
}): CodexFallbackWaitDecision {
  const codeMissing =
    params.needCodeReview &&
    !isStageAtShaWithStatus(params.code.review, params.headSha, "completed");
  const secMissing =
    params.needSecurityReview &&
    !isStageAtShaWithStatus(
      params.security.review,
      params.headSha,
      "completed",
    );
  if (!codeMissing && !secMissing) {
    return Object.freeze({
      action: "done",
      reason: "codex-stages-completed",
    });
  }
  if (params.elapsedMs >= params.maxWaitMs) {
    return Object.freeze({ action: "done", reason: "max-wait-exceeded" });
  }

  const codeRunning = isStageAtShaWithStatus(
    params.code.review,
    params.headSha,
    "running",
  );
  const secRunning = isStageAtShaWithStatus(
    params.security.review,
    params.headSha,
    "running",
  );
  const secRequest = `@codex security review\n${CODEX_SECURITY_REQUEST_MARKER_PREFIX}${params.headSha} -->`;
  const hasSecMarker = hasPostedRequest(
    params.comments,
    secRequest,
    params.security.requestedAfter,
  );
  if (secMissing && !secRunning && !hasSecMarker) {
    return Object.freeze({
      action: "request",
      stages: Object.freeze(["security-review"] as const),
      commentBody: secRequest,
      reason: "request-codex-security-review",
    });
  }

  const codeRequest = `@codex review\n${CODEX_CODE_REQUEST_MARKER_PREFIX}${params.headSha} -->`;
  const hasCodeMarker = hasPostedRequest(
    params.comments,
    codeRequest,
    params.code.requestedAfter,
  );
  if (
    codeMissing &&
    !codeRunning &&
    params.elapsedMs >= params.initialOpenGraceMs &&
    !hasCodeMarker
  ) {
    return Object.freeze({
      action: "request",
      stages: Object.freeze(["code-review"] as const),
      commentBody: codeRequest,
      reason: "request-codex-code-review",
    });
  }

  return evaluateRequestedWaitAction({
    codeMissing,
    secMissing,
    codeRunning,
    secRunning,
    hasCodeMarker,
    hasSecMarker,
    elapsedMs: params.elapsedMs,
    requestPostedAtMs: params.requestPostedAtMs,
    requestAckGraceMs: params.requestAckGraceMs,
    pollIntervalMs: params.pollIntervalMs,
    maxWaitMs: params.maxWaitMs,
  });
}

/**
 * Evaluate the next pure wait/request/done action while polling PR comments for
 * `chatgpt-codex-connector[bot]` review completion at `headSha`.
 */
export function evaluateCodexFallbackWaitStep(
  params: EvaluateCodexFallbackWaitStepParams,
): CodexFallbackWaitDecision {
  if (!params.needCodeReview && !params.needSecurityReview) {
    return Object.freeze({
      action: "done",
      reason: "no-codex-fallback-needed",
    });
  }
  const headSha = String(params.headSha ?? "")
    .trim()
    .toLowerCase();
  if (!HEX_40_REGEX.test(headSha)) {
    return Object.freeze({ action: "done", reason: "invalid-head-sha" });
  }
  const comments = Array.isArray(params.comments) ? params.comments : [];
  const states = extractCodexReviewStates({
    comments,
    expectedBotUserId: params.expectedBotUserId ?? CODEX_BOT_USER_ID,
    expectedBotLogin: params.expectedBotLogin ?? CODEX_BOT_USER_LOGIN,
    baseChangedAt: params.baseChangedAt,
  });
  const hasOpenFinding = states.some(({ state }) =>
    [state?.code_review, state?.security_review].some(
      (review) => review?.has_unresolved_findings,
    ),
  );
  const baseChangedAt = hasOpenFinding ? undefined : params.baseChangedAt;
  const state = states[0]?.state;
  const laneInput = (
    lane: CodexFallbackWaitStage,
    review: CodexStageReviewState | null | undefined,
  ): WaitLaneInput =>
    baseChangedAt !== undefined &&
    isStageAtShaWithStatus(review, headSha, "completed") &&
    states[0]?.outdated?.includes(lane)
      ? { review: undefined, requestedAfter: baseChangedAt }
      : { review, requestedAfter: undefined };
  return decidePendingWaitAction({
    headSha,
    comments,
    security: laneInput("security-review", state?.security_review),
    code: laneInput("code-review", state?.code_review),
    needCodeReview: params.needCodeReview,
    needSecurityReview: params.needSecurityReview,
    elapsedMs: nonNegativeNumber(params.elapsedMs, 0),
    maxWaitMs: nonNegativeNumber(params.maxWaitMs, DEFAULT_MAX_WAIT_MS),
    pollIntervalMs: positiveNumber(
      params.pollIntervalMs,
      DEFAULT_POLL_INTERVAL_MS,
    ),
    initialOpenGraceMs: nonNegativeNumber(
      params.initialOpenGraceMs,
      DEFAULT_INITIAL_OPEN_GRACE_MS,
    ),
    requestAckGraceMs: nonNegativeNumber(
      params.requestAckGraceMs,
      DEFAULT_REQUEST_ACK_GRACE_MS,
    ),
    requestPostedAtMs: nonNegativeNumber(
      params.requestPostedAtMs ?? undefined,
      0,
    ),
  });
}
