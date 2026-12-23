const NS_PER_MS = 1_000_000n;
const MS_PER_SECOND = 1000;
const RATE_LIMIT_SAFETY_BUFFER_MS = 1000;
const DEFAULT_MAX_ATTEMPTS = 4;
const DEFAULT_BASE_DELAY_MS = 1000;
const DEFAULT_MAX_DELAY_MS = 60_000;
const DEFAULT_JITTER_RATIO = 0.25;

const RETRYABLE_HTTP_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);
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

export type HeaderSource =
  | { get(name: string): string | null | undefined }
  | Readonly<Record<string, string | undefined>>;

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

export type RetryPredicate = (
  error: unknown,
  attempt: number,
) => boolean | RetryDecision;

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

function readHeader(
  headers: HeaderSource | undefined,
  targetName: string,
): string | undefined {
  if (headers === undefined) {
    return undefined;
  }
  if ("get" in headers && typeof headers.get === "function") {
    return headers.get(targetName) ?? undefined;
  }
  const lowerTarget = targetName.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lowerTarget && typeof value === "string") {
      return value;
    }
  }
  return undefined;
}

/** Parse Retry-After header (delta-seconds or HTTP-date) into delay milliseconds. */
export function parseRetryAfterMs(
  headers: HeaderSource | undefined,
  nowMs = Date.now(),
): number | undefined {
  const raw = readHeader(headers, "retry-after")?.trim();
  if (raw === undefined || raw.length === 0) {
    return undefined;
  }
  const numericSeconds = Number(raw);
  if (Number.isFinite(numericSeconds) && /^\d+(?:\.\d+)?$/.test(raw)) {
    return Math.max(0, Math.ceil(numericSeconds * MS_PER_SECOND));
  }
  const targetTimestamp = Date.parse(raw);
  if (Number.isFinite(targetTimestamp)) {
    return Math.max(0, targetTimestamp - nowMs);
  }
  return undefined;
}

/** Parse x-ratelimit-reset Unix epoch seconds into wait milliseconds plus buffer. */
export function parseRateLimitResetMs(
  headers: HeaderSource | undefined,
  nowMs = Date.now(),
): number | undefined {
  const raw = readHeader(headers, "x-ratelimit-reset")?.trim();
  if (raw === undefined || !/^\d+$/.test(raw)) {
    return undefined;
  }
  const resetEpochMs = Number(raw) * MS_PER_SECOND;
  if (!Number.isFinite(resetEpochMs)) {
    return undefined;
  }
  return Math.max(0, resetEpochMs - nowMs + RATE_LIMIT_SAFETY_BUFFER_MS);
}

/** Extract retry delay from Retry-After or rate-limit reset headers, capped by maxDelayMs. */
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

/** Compute bounded jittered exponential backoff milliseconds for 1-based attempt index. */
export function calculateBackoffMs(
  attempt: number,
  options: {
    readonly baseDelayMs?: number;
    readonly maxDelayMs?: number;
    readonly jitterRatio?: number;
    readonly random?: () => number;
  } = {},
): number {
  const baseDelayMs = Math.max(0, options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS);
  const maxDelayMs = Math.max(
    baseDelayMs,
    options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS,
  );
  const jitterRatio = Math.max(
    0,
    Math.min(1, options.jitterRatio ?? DEFAULT_JITTER_RATIO),
  );
  const randomFn = options.random ?? Math.random;

  const exponent = Math.max(0, attempt - 1);
  const exponential = Math.min(maxDelayMs, baseDelayMs * 2 ** exponent);
  if (jitterRatio === 0 || exponential === 0) {
    return Math.round(exponential);
  }
  const spread = exponential * jitterRatio;
  const offset = (randomFn() * 2 - 1) * spread;
  return Math.max(0, Math.min(maxDelayMs, Math.round(exponential + offset)));
}

/** Abort-aware timer delay that cleans up signal listeners on completion. */
export function abortableSleep(
  ms: number,
  signal?: AbortSignal,
): Promise<void> {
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

/** Determine whether an HTTP status code represents a transient retryable condition. */
export function isRetryableHttpStatus(status: number): boolean {
  return RETRYABLE_HTTP_STATUSES.has(status);
}

function hasTransientErrorCode(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const { code } = error as { readonly code?: unknown };
  return typeof code === "string" && TRANSIENT_ERROR_CODES.has(code);
}

/**
 * Determine whether a thrown error represents a transient network/socket failure.
 * Node's `fetch` rejects with a `TypeError` that has the socket error on `cause`,
 * so the cause counts too, unless the error has an HTTP status of its own.
 */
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

/** Execute an async operation with monotonic timing, AbortSignal support, and bounded retries. */
export async function withBoundedRetryDetailed<T>(
  operation: (context: RetryOperationContext) => Promise<T>,
  options: RetryOptions = {},
): Promise<RetryOutcome<T>> {
  const maxAttempts = Math.max(
    1,
    Math.trunc(options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS),
  );
  const maxDelayMs = Math.max(0, options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS);
  const monotonicNs = options.monotonicNs ?? (() => process.hrtime.bigint());
  const nowMs = options.nowMs ?? Date.now;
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
      if (attempt >= maxAttempts) {
        throw error;
      }
      const decision = evaluateRetryDecision(error, attempt, options);
      if (!decision.retry) {
        throw error;
      }
      const headerDelay = extractHeaderDelayMs(
        readHeadersFromError(error),
        maxDelayMs,
        nowMs(),
      );
      const delayMs =
        decision.delayMs ?? headerDelay ?? calculateBackoffMs(attempt, options);
      const elapsedMs = elapsedMsSince(startNs, monotonicNs);
      options.onRetry?.({
        attempt,
        maxAttempts,
        delayMs,
        elapsedMs,
        reason: decision.reason ?? "retry",
        error,
      });
      await sleep(delayMs, options.signal);
    }
  }
  throw new Error("Retry loop terminated unexpectedly");
}

/** Execute an async operation with bounded jittered retries and return its value. */
export async function withBoundedRetry<T>(
  operation: (context: RetryOperationContext) => Promise<T>,
  options: RetryOptions = {},
): Promise<T> {
  const outcome = await withBoundedRetryDetailed(operation, options);
  return outcome.value;
}
