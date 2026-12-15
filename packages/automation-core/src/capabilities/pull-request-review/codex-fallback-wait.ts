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
  type CodexReviewState,
  type CodexStageReviewState,
  extractCodexReviewStates,
} from "./codex-comment-parser.ts";

export const CODEX_CODE_REQUEST_MARKER_PREFIX =
  "<!-- automation-codex-code-request:";
export const CODEX_SECURITY_REQUEST_MARKER_PREFIX =
  "<!-- automation-codex-security-request:";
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

function decidePendingWaitAction(params: {
  readonly headSha: string;
  readonly comments: readonly CodexCommentInput[];
  readonly state: CodexStageReviewState | null | undefined;
  readonly codeState: CodexStageReviewState | null | undefined;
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
    !isStageAtShaWithStatus(params.codeState, params.headSha, "completed");
  const secMissing =
    params.needSecurityReview &&
    !isStageAtShaWithStatus(params.state, params.headSha, "completed");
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
    params.codeState,
    params.headSha,
    "running",
  );
  const secRunning = isStageAtShaWithStatus(
    params.state,
    params.headSha,
    "running",
  );
  const secMarker = `${CODEX_SECURITY_REQUEST_MARKER_PREFIX}${params.headSha} -->`;
  const hasSecMarker = hasCommentMarker(params.comments, secMarker);
  if (secMissing && !secRunning && !hasSecMarker) {
    return Object.freeze({
      action: "request",
      stages: Object.freeze(["security-review"] as const),
      commentBody: `@codex security review\n${secMarker}`,
      reason: "request-codex-security-review",
    });
  }

  const codeMarker = `${CODEX_CODE_REQUEST_MARKER_PREFIX}${params.headSha} -->`;
  const hasCodeMarker = hasCommentMarker(params.comments, codeMarker);
  if (
    codeMissing &&
    !codeRunning &&
    params.elapsedMs >= params.initialOpenGraceMs &&
    !hasCodeMarker
  ) {
    return Object.freeze({
      action: "request",
      stages: Object.freeze(["code-review"] as const),
      commentBody: `@codex review\n${codeMarker}`,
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
  });
  const needed = [
    ...(params.needCodeReview ? (["code_review"] as const) : []),
    ...(params.needSecurityReview ? (["security_review"] as const) : []),
  ];
  const isCompleted = (state: CodexReviewState | null | undefined) =>
    needed.every((stage) =>
      isStageAtShaWithStatus(state?.[stage], headSha, "completed"),
    );
  const newest = states[0]?.state;
  const newestIsClean =
    isCompleted(newest) &&
    needed.every(
      (stage) => !(newest?.[stage]?.has_unresolved_findings ?? true),
    );
  const unfinished = states.find(({ state }) => !isCompleted(state));
  const state = newestIsClean && unfinished ? unfinished.state : newest;
  return decidePendingWaitAction({
    headSha,
    comments,
    state: state?.security_review,
    codeState: state?.code_review,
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
