import {
  calculateBackoffMs,
  DEFAULT_MAX_DELAY_MS,
  type HeaderSource,
  isRetryableHttpStatus,
  parseRateLimitResetMs,
  parseRetryAfterMs,
  readHeader,
} from "./retry-policy.ts";

export {
  calculateBackoffMs,
  type HeaderSource,
  isRetryableHttpStatus,
  parseRateLimitResetMs,
  parseRetryAfterMs,
};

const NS_PER_MS = 1_000_000n;
const DEFAULT_MAX_ATTEMPTS = 4;

const TRANSIENT_ERROR_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "ENOTFOUND",
  "EPIPE",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
]);

export interface RetryDecision {
  readonly retry: boolean;
  readonly delayMs?: number;
  readonly reason?: string;
}

export interface RetryAttemptEvent {
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly delayMs: number;
  readonly elapsedMs: number;
  readonly reason: string;
  readonly error: unknown;
}

type RetryPredicate = (error: unknown, attempt: number) => boolean | RetryDecision;

export interface RetryOptions {
  readonly maxAttempts?: number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly jitterRatio?: number;
  readonly signal?: AbortSignal;
  readonly random?: () => number;
  readonly nowMs?: () => number;
  readonly monotonicNs?: () => bigint;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly shouldRetry?: RetryPredicate;
  readonly onRetry?: (event: RetryAttemptEvent) => void;
}

export interface RetryOutcome<T> {
  readonly value: T;
  readonly attempts: number;
  readonly elapsedMs: number;
}

export function extractHeaderDelayMs(
  headers: HeaderSource | undefined,
  maxDelayMs = DEFAULT_MAX_DELAY_MS,
  nowMs = Date.now(),
): number | undefined {
  const retryAfter = parseRetryAfterMs(headers, nowMs);
  if (retryAfter !== undefined) {
    return Math.min(maxDelayMs, retryAfter);
  }
  const remaining = readHeader(headers, "x-ratelimit-remaining")?.trim();
  if (remaining !== undefined && remaining !== "0") {
    return undefined;
  }
  const resetDelay = parseRateLimitResetMs(headers, nowMs);
  if (resetDelay !== undefined) {
    return Math.min(maxDelayMs, resetDelay);
  }
  return undefined;
}

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason);
  }
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function hasTransientErrorCode(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const { code } = error as { readonly code?: unknown };
  return typeof code === "string" && TRANSIENT_ERROR_CODES.has(code);
}

export function isTransientNetworkError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const candidate = error as {
    readonly status?: unknown;
    readonly cause?: unknown;
  };
  if (hasTransientErrorCode(error)) {
    return true;
  }
  return typeof candidate.status === "number"
    ? isRetryableHttpStatus(candidate.status)
    : hasTransientErrorCode(candidate.cause);
}

function readHeadersFromError(error: unknown): HeaderSource | undefined {
  if (typeof error !== "object" || error === null) {
    return undefined;
  }
  const candidate = error as { readonly headers?: unknown };
  if (typeof candidate.headers === "object" && candidate.headers !== null) {
    return candidate.headers as HeaderSource;
  }
  return undefined;
}

function evaluateRetryDecision(
  error: unknown,
  attempt: number,
  options: RetryOptions,
): RetryDecision {
  if (options.shouldRetry !== undefined) {
    const custom = options.shouldRetry(error, attempt);
    if (typeof custom === "boolean") {
      return { retry: custom };
    }
    return custom;
  }
  if (isTransientNetworkError(error)) {
    return { retry: true, reason: "transient-error" };
  }
  return { retry: false };
}

interface RetryOperationContext {
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly elapsedMs: number;
  readonly signal?: AbortSignal;
}

function elapsedMsSince(startNs: bigint, monotonicNs: () => bigint): number {
  const deltaNs = monotonicNs() - startNs;
  return Number(deltaNs / NS_PER_MS);
}

interface FailedAttempt {
  readonly error: unknown;
  readonly attempt: number;
  readonly maxDelayMs: number;
}

function planRetry(
  { error, attempt, maxDelayMs }: FailedAttempt,
  options: RetryOptions,
): { readonly delayMs: number; readonly reason: string } | undefined {
  const decision = evaluateRetryDecision(error, attempt, options);
  if (!decision.retry) return undefined;
  const nowMs = (options.nowMs ?? Date.now)();
  const headerDelay = extractHeaderDelayMs(readHeadersFromError(error), maxDelayMs, nowMs);
  return {
    delayMs: decision.delayMs ?? headerDelay ?? calculateBackoffMs(attempt, options),
    reason: decision.reason ?? "retry",
  };
}

export async function withBoundedRetryDetailed<T>(
  operation: (context: RetryOperationContext) => Promise<T>,
  options: RetryOptions = {},
): Promise<RetryOutcome<T>> {
  const maxAttempts = Math.max(1, Math.trunc(options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS));
  const maxDelayMs = Math.max(0, options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS);
  const monotonicNs = options.monotonicNs ?? (() => process.hrtime.bigint());
  const sleep = options.sleep ?? abortableSleep;
  const startNs = monotonicNs();

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    options.signal?.throwIfAborted();
    try {
      const value = await operation({
        attempt,
        maxAttempts,
        elapsedMs: elapsedMsSince(startNs, monotonicNs),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      });
      return {
        value,
        attempts: attempt,
        elapsedMs: elapsedMsSince(startNs, monotonicNs),
      };
    } catch (error) {
      options.signal?.throwIfAborted();
      const plan =
        attempt >= maxAttempts ? undefined : planRetry({ error, attempt, maxDelayMs }, options);
      if (plan === undefined) {
        throw error;
      }
      const elapsedMs = elapsedMsSince(startNs, monotonicNs);
      options.onRetry?.({
        attempt,
        maxAttempts,
        delayMs: plan.delayMs,
        elapsedMs,
        reason: plan.reason,
        error,
      });
      await sleep(plan.delayMs, options.signal);
    }
  }
  throw new Error("Retry loop terminated unexpectedly");
}

export async function withBoundedRetry<T>(
  operation: (context: RetryOperationContext) => Promise<T>,
  options: RetryOptions = {},
): Promise<T> {
  const outcome = await withBoundedRetryDetailed(operation, options);
  return outcome.value;
}
