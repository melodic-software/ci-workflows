/**
 * Bounded retry helper (`max_retries: 3`) keyed to `x-ratelimit-reset` and `retry-after`.
 * Never retries non-transient 4xx errors and fails closed when a reset window exceeds budget.
 */

import { err, ok } from "../ir/result.mjs";

/** @typedef {import("../policy-types.js").RateLimitDelay} RateLimitDelay */
/** @typedef {import("../policy-types.js").RetryAttemptError} RetryAttemptError */
/** @typedef {import("../policy-types.js").RetrySuccess<unknown>} RetrySuccessUnknown */

export const DEFAULT_MAX_RETRIES = 3;
export const DEFAULT_BASE_DELAY_MS = 1000;
export const DEFAULT_MAX_RETRY_DELAY_MS = 60_000;
const RATE_LIMIT_RESET_PADDING_MS = 1000;

/**
 * Case-insensitive header lookup.
 * @param {Readonly<Record<string, string | undefined>> | undefined} headers
 * @param {string} target
 * @returns {string | undefined}
 */
function readHeader(headers, target) {
  if (!headers) return undefined;
  const needle = target.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === needle && typeof value === "string") {
      return value.trim();
    }
  }
  return undefined;
}

/**
 * Determine whether an HTTP response status/headers pair is safely retryable.
 * Retries 429, 5xx, and 403 strictly when rate-limit headers confirm throttling.
 * @param {number | undefined} status
 * @param {Readonly<Record<string, string | undefined>> | undefined} [headers]
 * @returns {boolean}
 */
export function isRetryableResponse(status, headers) {
  if (typeof status !== "number") return false;
  if (status === 429) return true;
  if (status >= 500 && status <= 599) return true;
  if (status === 403) {
    const remaining = readHeader(headers, "x-ratelimit-remaining");
    const retryAfter = readHeader(headers, "retry-after");
    return remaining === "0" || (retryAfter !== undefined && retryAfter !== "");
  }
  return false;
}

/**
 * Compute retry delay from `retry-after` or `x-ratelimit-reset`, falling back to
 * bounded exponential backoff. Flags `exceedsBudget: true` when the server asks
 * to wait longer than `maxDelayMs`.
 * @param {Readonly<Record<string, string | undefined>> | undefined} headers
 * @param {{
 *   readonly attempt: number;
 *   readonly nowMs?: number;
 *   readonly baseDelayMs?: number;
 *   readonly maxDelayMs?: number;
 * }} options
 * @returns {RateLimitDelay}
 */
export function parseRateLimitDelayMs(
  headers,
  {
    attempt,
    nowMs = Date.now(),
    baseDelayMs = DEFAULT_BASE_DELAY_MS,
    maxDelayMs = DEFAULT_MAX_RETRY_DELAY_MS,
  },
) {
  const retryAfter = readHeader(headers, "retry-after");
  if (retryAfter !== undefined && retryAfter !== "") {
    if (/^\d+$/u.test(retryAfter)) {
      const delayMs = Number(retryAfter) * 1000;
      return Object.freeze({
        delayMs,
        source: "retry-after",
        resetAtIso: new Date(nowMs + delayMs).toISOString(),
        exceedsBudget: delayMs > maxDelayMs,
      });
    }
    const parsedDateMs = Date.parse(retryAfter);
    if (Number.isFinite(parsedDateMs)) {
      const delayMs = Math.max(0, parsedDateMs - nowMs);
      return Object.freeze({
        delayMs,
        source: "retry-after",
        resetAtIso: new Date(parsedDateMs).toISOString(),
        exceedsBudget: delayMs > maxDelayMs,
      });
    }
  }

  const resetHeader = readHeader(headers, "x-ratelimit-reset");
  const remaining = readHeader(headers, "x-ratelimit-remaining");
  if (
    resetHeader !== undefined &&
    /^\d+$/u.test(resetHeader) &&
    (remaining === undefined || remaining === "0")
  ) {
    const resetMs = Number(resetHeader) * 1000;
    const delayMs = Math.max(0, resetMs - nowMs) + RATE_LIMIT_RESET_PADDING_MS;
    return Object.freeze({
      delayMs,
      source: "x-ratelimit-reset",
      resetAtIso: new Date(resetMs).toISOString(),
      exceedsBudget: delayMs > maxDelayMs,
    });
  }

  const expDelay = Math.min(
    maxDelayMs,
    baseDelayMs * 2 ** Math.max(0, attempt - 1),
  );
  return Object.freeze({
    delayMs: expDelay,
    source: "backoff",
    exceedsBudget: false,
  });
}

/**
 * Default async sleep helper.
 * @param {number} ms
 * @returns {Promise<void>}
 */
function defaultSleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Extract structured error metadata from a thrown error object.
 * @param {unknown} error
 * @returns {RetryAttemptError}
 */
function extractAttemptError(error) {
  if (error !== null && typeof error === "object") {
    const rec = /** @type {Record<string, unknown>} */ (error);
    const response =
      rec.response && typeof rec.response === "object"
        ? /** @type {Record<string, unknown>} */ (rec.response)
        : null;
    const status =
      typeof rec.status === "number"
        ? rec.status
        : typeof response?.status === "number"
          ? response.status
          : undefined;
    const rawHeaders =
      rec.headers && typeof rec.headers === "object"
        ? rec.headers
        : response?.headers && typeof response.headers === "object"
          ? response.headers
          : undefined;
    const headers = rawHeaders
      ? /** @type {Readonly<Record<string, string | undefined>>} */ (rawHeaders)
      : undefined;
    const message =
      error instanceof Error
        ? error.message
        : typeof rec.message === "string"
          ? rec.message
          : String(error);
    const retryable =
      typeof rec.retryable === "boolean" ? rec.retryable : undefined;
    return {
      ...(status !== undefined ? { status } : {}),
      ...(headers !== undefined ? { headers } : {}),
      message,
      ...(retryable !== undefined ? { retryable } : {}),
    };
  }
  return { message: String(error) };
}

/**
 * Run an async operation with bounded retries (`maxRetries = 3` default) keyed to
 * `x-ratelimit-reset` and `retry-after`. Returns a typed `Result`.
 * @template T
 * @param {(attempt: number) => Promise<T>} operation
 * @param {{
 *   readonly maxRetries?: number;
 *   readonly baseDelayMs?: number;
 *   readonly maxDelayMs?: number;
 *   readonly now?: () => number;
 *   readonly sleep?: (ms: number) => Promise<void>;
 * }} [options]
 * @returns {Promise<import("../types.js").Result<import("../policy-types.js").RetrySuccess<T>>>}
 */
export async function withBoundedRetry(operation, options = {}) {
  const maxRetries = Math.max(
    0,
    Math.min(
      DEFAULT_MAX_RETRIES,
      Math.trunc(options.maxRetries ?? DEFAULT_MAX_RETRIES),
    ),
  );
  const baseDelayMs = Math.max(
    1,
    Math.trunc(options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS),
  );
  const maxDelayMs = Math.max(
    baseDelayMs,
    Math.trunc(options.maxDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS),
  );
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;

  let totalDelayMs = 0;
  for (let attempt = 1; attempt <= maxRetries + 1; attempt += 1) {
    try {
      const value = await operation(attempt);
      return ok(Object.freeze({ value, attempts: attempt, totalDelayMs }));
    } catch (thrown) {
      const detail = extractAttemptError(thrown);
      const canRetry =
        detail.retryable === true ||
        isRetryableResponse(detail.status, detail.headers);
      const isRateLimited =
        detail.status === 429 ||
        (detail.status === 403 &&
          isRetryableResponse(detail.status, detail.headers));

      if (!canRetry) {
        return err({
          code:
            detail.status === 401 || detail.status === 403 ? "auth" : "infra",
          message: detail.message ?? "non-retryable operation error",
          retryable: false,
        });
      }

      if (attempt > maxRetries) {
        return err({
          code: isRateLimited ? "rate-limit" : "infra",
          message: `exhausted ${maxRetries} retries: ${detail.message ?? "transient error"}`,
          retryable: true,
        });
      }

      const plan = parseRateLimitDelayMs(detail.headers, {
        attempt,
        nowMs: now(),
        baseDelayMs,
        maxDelayMs,
      });
      if (plan.exceedsBudget) {
        return err({
          code: "rate-limit",
          message: `rate-limit reset delay ${plan.delayMs}ms (${plan.source}) exceeds budget ${maxDelayMs}ms${plan.resetAtIso ? ` (resets at ${plan.resetAtIso})` : ""}`,
          retryable: true,
        });
      }
      await sleep(plan.delayMs);
      totalDelayMs += plan.delayMs;
    }
  }

  return err({
    code: "infra",
    message: "retry loop terminated unexpectedly",
    retryable: false,
  });
}
