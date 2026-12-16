/**
 * Pure HTTP retry status checks, Retry-After / rate-limit header parsers, and
 * bounded exponential backoff calculation. Zero Node builtins, zero I/O.
 */

const MS_PER_SECOND = 1000;
const RATE_LIMIT_SAFETY_BUFFER_MS = 1000;
const DEFAULT_BASE_DELAY_MS = 1000;
const DEFAULT_MAX_DELAY_MS = 60_000;
const DEFAULT_JITTER_RATIO = 0.25;

const RETRYABLE_HTTP_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);

export type HeaderSource =
  | { get(name: string): string | null | undefined }
  | Readonly<Record<string, string | undefined>>;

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
  if (Number.isFinite(numericSeconds) && /^\d+(?:\.\d+)?$/u.test(raw)) {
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
  if (raw === undefined || !/^\d+$/u.test(raw)) {
    return undefined;
  }
  const resetEpochMs = Number(raw) * MS_PER_SECOND;
  if (!Number.isFinite(resetEpochMs)) {
    return undefined;
  }
  return Math.max(0, resetEpochMs - nowMs + RATE_LIMIT_SAFETY_BUFFER_MS);
}

/** Compute bounded jittered exponential backoff milliseconds for 1-based attempt index. */
export function calculateBackoffMs(
  attempt: number,
  options: {
    readonly baseDelayMs?: number | undefined;
    readonly maxDelayMs?: number | undefined;
    readonly jitterRatio?: number | undefined;
    readonly random?: (() => number) | undefined;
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

/** Determine whether an HTTP status code represents a transient retryable condition. */
export function isRetryableHttpStatus(status: number): boolean {
  return RETRYABLE_HTTP_STATUSES.has(status);
}
