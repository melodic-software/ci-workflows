import {
  type AuthMode,
  type FailureClass,
  type HandoffReason,
  LIMIT_FAILURE_CLASSES,
} from "#shared/kernel/index.ts";

import {
  classifyExecutionFile,
  creditStopResetsAt,
  isoSeconds,
  readMessages,
} from "./execution-classifier.mts";

export const HANDOFF_REASONS: Readonly<
  Record<"key" | "subscription" | "fallback", readonly string[]>
> = Object.freeze({
  key: Object.freeze(["credit-stop", "auth"]),
  subscription: Object.freeze(["limit-stop", "credit-stop", "auth"]),
  fallback: Object.freeze([]),
});

const REFUSED_STATUSES: readonly number[] = Object.freeze([401, 402]);
const LIMIT_MASKED_CLASSES: ReadonlySet<string> = new Set(["timeout", "other"]);
const WINDOW_PATTERN = /^[a-z0-9_]{1,40}$/u;

export interface HandoffLegDescriptor {
  readonly leg: "api-key" | "subscription" | "fallback" | string;
}

export interface HandoffReasonOptions {
  readonly fallbackReady?: boolean | undefined;
  readonly limitStop?: boolean | undefined;
  readonly creditStop?: boolean | undefined;
}

export function handoffReason(
  leg: HandoffLegDescriptor,
  failureClass: string,
  errorStatus: number | null | undefined,
  { fallbackReady = false, limitStop = false, creditStop = false }: HandoffReasonOptions = {},
): HandoffReason | "" {
  const refused =
    failureClass === "auth" &&
    typeof errorStatus === "number" &&
    REFUSED_STATUSES.includes(errorStatus);
  if (leg.leg === "api-key") {
    if (failureClass === "credit-stop") return "credit-stop";
    return refused ? "auth" : "";
  }
  if (leg.leg !== "subscription" || !fallbackReady || failureClass === "") {
    return "";
  }
  if (creditStop) return "credit-stop";
  if (refused) return "auth";
  return failureClass === "rate-limit" && limitStop ? "limit-stop" : "";
}

export function linesToMessages(text: string): Record<string, unknown>[] {
  const messages: Record<string, unknown>[] = [];
  for (const line of text.split(/\r?\n/u)) {
    if (line.trim() === "") continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        messages.push(parsed as Record<string, unknown>);
      }
    } catch {}
  }
  return messages;
}

function isoFromEpoch(value: unknown): string | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return null;
  }
  return isoSeconds(new Date(value < 1e12 ? value * 1000 : value));
}

interface RateLimitDetails {
  readonly status: unknown;
  readonly resetsAt: unknown;
  readonly rateLimitType: unknown;
}

function extractRateLimitDetails(
  message: Record<string, unknown> | undefined,
): RateLimitDetails | null {
  const info = message?.type === "rate_limit_event" ? message.rate_limit_info : undefined;
  if (info === null || info === undefined || typeof info !== "object" || Array.isArray(info)) {
    return null;
  }
  const rec = info as Record<string, unknown>;
  return {
    status: rec.status,
    resetsAt: rec.resetsAt ?? rec.resets_at,
    rateLimitType: rec.rateLimitType ?? rec.rate_limit_type,
  };
}

function limitStopFromMessages(messages: readonly Record<string, unknown>[]): {
  readonly resetsAt: string | null;
  readonly resetsWindow: string | null;
} {
  const info = messages
    .map(extractRateLimitDetails)
    .findLast((event) => event?.status === "rejected" && isoFromEpoch(event.resetsAt) !== null);
  if (info === undefined || info === null) {
    return { resetsAt: null, resetsWindow: null };
  }
  const windowName = typeof info.rateLimitType === "string" ? info.rateLimitType : "";
  return {
    resetsAt: isoFromEpoch(info.resetsAt),
    resetsWindow: WINDOW_PATTERN.test(windowName) ? windowName : null,
  };
}

function rejectionInForce(messages: readonly Record<string, unknown>[]): boolean {
  const at = messages.findLastIndex((message) => message?.type === "rate_limit_event");
  if (at === -1) return false;
  const info = extractRateLimitDetails(messages[at]);
  if (info?.status !== "rejected") return false;
  return !messages
    .slice(at + 1)
    .some((message) => message?.type === "assistant" || message?.type === "user");
}

function finalResultMessage(
  messages: readonly Record<string, unknown>[],
): Record<string, unknown> | undefined {
  return messages.findLast((message) => message?.type === "result");
}

export interface JudgeLegInput {
  readonly leg: HandoffLegDescriptor;
  readonly executionFile: string;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly limitResets?: string | null | undefined;
}

export interface JudgeLegResult {
  readonly failureClass: FailureClass | "";
  readonly resets: string | null;
  readonly messages: readonly Record<string, unknown>[];
}

export function judgeLeg({
  leg,
  executionFile,
  exitCode,
  timedOut,
  limitResets = null,
}: JudgeLegInput): JudgeLegResult {
  const messages = readMessages(executionFile) ?? [];
  if (limitResets !== null) {
    return { failureClass: "rate-limit", resets: limitResets, messages };
  }
  const result = finalResultMessage(messages);
  if (
    !timedOut &&
    exitCode === 0 &&
    result !== undefined &&
    typeof result.is_error === "boolean" &&
    !result.is_error
  ) {
    return { failureClass: "", resets: null, messages };
  }
  let { failureClass } = classifyExecutionFile(executionFile, {
    timedOut,
    detectCreditStop: leg.leg === "api-key",
    exitCode,
  });
  if (failureClass === "credit-stop") {
    return { failureClass, resets: creditStopResetsAt(messages), messages };
  }
  const { resetsAt } = limitStopFromMessages(messages);
  if (
    leg.leg !== "api-key" &&
    resetsAt !== null &&
    LIMIT_MASKED_CLASSES.has(failureClass) &&
    rejectionInForce(messages)
  ) {
    failureClass = "rate-limit";
  }
  return { failureClass, resets: failureClass === "rate-limit" ? resetsAt : null, messages };
}

/** Null when no limit refused the run, or the harness named no time. */
export function refusalResetsAt(run: {
  readonly failureClass: FailureClass | undefined;
  readonly limitRejected?: boolean | undefined;
  readonly resetsAt?: string | null | undefined;
}): string | null {
  const refused = run.limitRejected && LIMIT_FAILURE_CLASSES.has(run.failureClass ?? "");
  return refused ? (run.resetsAt ?? null) : null;
}

export interface AdapterHandoffInput {
  readonly authMode: AuthMode;
  readonly credentialKind?: string | undefined;
  readonly fallbackReady: boolean;
  readonly failureClass: FailureClass | undefined;
  readonly rawHandoffReason: HandoffReason | "" | undefined;
  readonly apiErrorStatus?: number | undefined;
  readonly limitRejected?: boolean | undefined;
}

export interface AdapterHandoffDecision {
  readonly handoff: boolean;
  readonly handoffReason: HandoffReason | "";
}

const NO_HANDOFF: AdapterHandoffDecision = Object.freeze({ handoff: false, handoffReason: "" });

function isRefusedAuthFailure(input: AdapterHandoffInput, raw: HandoffReason | ""): boolean {
  return (
    input.failureClass === "auth" &&
    raw === "auth" &&
    input.apiErrorStatus !== 403 &&
    (input.apiErrorStatus === undefined || REFUSED_STATUSES.includes(input.apiErrorStatus))
  );
}

export function resolveAdapterHandoff(input: AdapterHandoffInput): AdapterHandoffDecision {
  if ((input.credentialKind ?? "").trim().toLowerCase() === "fallback") {
    return NO_HANDOFF;
  }
  const raw = input.rawHandoffReason ?? "";
  const isCredit = input.failureClass === "credit-stop" || raw === "credit-stop";
  const refusedAuth = isRefusedAuthFailure(input, raw);

  if (isCredit) {
    return Object.freeze({ handoff: input.fallbackReady, handoffReason: "credit-stop" });
  }
  if (refusedAuth) {
    return Object.freeze({ handoff: input.fallbackReady, handoffReason: "auth" });
  }
  const isTransientNumeric429 = input.apiErrorStatus === 429 && !input.limitRejected;
  if (
    input.authMode !== "metered-api-key" &&
    input.failureClass !== "overloaded" &&
    raw === "limit-stop" &&
    !isTransientNumeric429
  ) {
    return Object.freeze({ handoff: input.fallbackReady, handoffReason: "limit-stop" });
  }
  return NO_HANDOFF;
}
