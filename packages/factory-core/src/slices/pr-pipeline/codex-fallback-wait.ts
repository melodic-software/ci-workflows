/**
 * Pure wait/poll state machine for Codex App fallback reviews when Claude review
 * legs are disabled or quota-exhausted.
 * Zero Node builtins, zero I/O, zero hardcoded numeric GitHub user IDs.
 */

import {
  CODEX_BOT_USER_ID,
  CODEX_BOT_USER_LOGIN,
} from "../../shared/github-bots.ts";
import {
  type CodexCommentInput,
  type CodexStageReviewState,
  extractLatestCodexReviewState,
} from "./codex-comment-parser.ts";

export const CODEX_CODE_REQUEST_MARKER_PREFIX =
  "<!-- factory-codex-code-request:";
export const CODEX_SECURITY_REQUEST_MARKER_PREFIX =
  "<!-- factory-codex-security-request:";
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

function hasCommentMarker(
  comments: readonly CodexCommentInput[],
  marker: string,
): boolean {
  return comments.some(
    (comment) =>
      typeof comment?.body === "string" && comment.body.includes(marker),
  );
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
  const elapsedMs = nonNegativeNumber(params.elapsedMs, 0);
  const maxWaitMs = nonNegativeNumber(params.maxWaitMs, DEFAULT_MAX_WAIT_MS);
  const pollIntervalMs = positiveNumber(
    params.pollIntervalMs,
    DEFAULT_POLL_INTERVAL_MS,
  );
  const initialOpenGraceMs = nonNegativeNumber(
    params.initialOpenGraceMs,
    DEFAULT_INITIAL_OPEN_GRACE_MS,
  );
  const requestAckGraceMs = nonNegativeNumber(
    params.requestAckGraceMs,
    DEFAULT_REQUEST_ACK_GRACE_MS,
  );

  const extracted = extractLatestCodexReviewState({
    comments,
    expectedBotUserId: params.expectedBotUserId ?? CODEX_BOT_USER_ID,
    expectedBotLogin: params.expectedBotLogin ?? CODEX_BOT_USER_LOGIN,
  });
  const state = extracted.ok ? extracted.state : null;

  const codeCompleted = isStageAtShaWithStatus(
    state?.code_review,
    headSha,
    "completed",
  );
  const secCompleted = isStageAtShaWithStatus(
    state?.security_review,
    headSha,
    "completed",
  );
  const codeMissing = params.needCodeReview && !codeCompleted;
  const secMissing = params.needSecurityReview && !secCompleted;

  if (!codeMissing && !secMissing) {
    return Object.freeze({
      action: "done",
      reason: "codex-stages-completed",
    });
  }

  if (elapsedMs >= maxWaitMs) {
    return Object.freeze({ action: "done", reason: "max-wait-exceeded" });
  }

  const codeRunning = isStageAtShaWithStatus(
    state?.code_review,
    headSha,
    "running",
  );
  const secRunning = isStageAtShaWithStatus(
    state?.security_review,
    headSha,
    "running",
  );

  const secRequestMarker = `${CODEX_SECURITY_REQUEST_MARKER_PREFIX}${headSha} -->`;
  const hasSecMarker = hasCommentMarker(comments, secRequestMarker);
  if (secMissing && !secRunning && !hasSecMarker) {
    return Object.freeze({
      action: "request",
      stages: Object.freeze(["security-review"] as const),
      commentBody: `@codex security review\n${secRequestMarker}`,
      reason: "request-codex-security-review",
    });
  }

  const codeRequestMarker = `${CODEX_CODE_REQUEST_MARKER_PREFIX}${headSha} -->`;
  const hasCodeMarker = hasCommentMarker(comments, codeRequestMarker);
  if (
    codeMissing &&
    !codeRunning &&
    elapsedMs >= initialOpenGraceMs &&
    !hasCodeMarker
  ) {
    return Object.freeze({
      action: "request",
      stages: Object.freeze(["code-review"] as const),
      commentBody: `@codex review\n${codeRequestMarker}`,
      reason: "request-codex-code-review",
    });
  }

  const anyMissingRunning =
    (codeMissing && codeRunning) || (secMissing && secRunning);
  const allMissingRequested =
    (!codeMissing || hasCodeMarker) && (!secMissing || hasSecMarker);
  if (allMissingRequested && !anyMissingRunning) {
    const postedAt =
      typeof params.requestPostedAtMs === "number" &&
      Number.isFinite(params.requestPostedAtMs)
        ? params.requestPostedAtMs
        : 0;
    if (elapsedMs - postedAt >= requestAckGraceMs) {
      return Object.freeze({
        action: "done",
        reason: "codex-request-unacknowledged",
      });
    }
  }

  return Object.freeze({
    action: "wait",
    delayMs: Math.min(pollIntervalMs, Math.max(0, maxWaitMs - elapsedMs)),
    reason: "awaiting-codex-review",
  });
}
