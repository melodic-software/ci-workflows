/**
 * Bounded binary artifact downloader with same-origin initial auth check,
 * safe redirect handling, response body cancellation, and 10 MiB size cap.
 */

import {
  calculateBackoffMs,
  isRetryableHttpStatus,
  parseRateLimitResetMs,
  parseRetryAfterMs,
} from "@melodic-software/automation-core";
import { cancelResponseBody, withManagedTimeout } from "./lru-cache.ts";

export function isRetryableGitHubResponse(
  status: number,
  headers: Readonly<Record<string, string | undefined>>,
): boolean {
  if (isRetryableHttpStatus(status)) return true;
  if (status !== 403) return false;
  return (
    headers["retry-after"] !== undefined ||
    headers["x-ratelimit-remaining"]?.trim() === "0"
  );
}

export function resolveGitHubRetryPlan(
  headers: Readonly<Record<string, string | undefined>>,
  attempt: number,
  currentNowMs: number,
  maxRetryDelayMs: number,
): {
  readonly delayMs: number;
  readonly exceedsBudget: boolean;
  readonly source: string;
} {
  const retryAfter = parseRetryAfterMs(headers, currentNowMs);
  if (retryAfter !== undefined) {
    return {
      delayMs: retryAfter,
      exceedsBudget: retryAfter > maxRetryDelayMs,
      source: "retry-after",
    };
  }
  const remaining = headers["x-ratelimit-remaining"]?.trim();
  if (remaining === undefined || remaining === "0") {
    const resetMs = parseRateLimitResetMs(headers, currentNowMs);
    if (resetMs !== undefined) {
      return {
        delayMs: resetMs,
        exceedsBudget: resetMs > maxRetryDelayMs,
        source: "x-ratelimit-reset",
      };
    }
  }
  const delayMs = calculateBackoffMs(attempt, {
    baseDelayMs: 1000,
    maxDelayMs: maxRetryDelayMs,
    jitterRatio: 0,
  });
  return {
    delayMs: Math.min(maxRetryDelayMs, delayMs),
    exceedsBudget: false,
    source: "exponential-backoff",
  };
}

import {
  type RateLimitTracker,
  resolveQuotaPool,
} from "./rate-limit-tracker.ts";
import { scrubToken } from "./token-provider.ts";

export function normalizeResponseHeaders(
  headers: Headers | Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (headers instanceof Headers) {
    headers.forEach((value, key) => {
      out[key.toLowerCase()] = value;
    });
    return out;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (typeof value === "string") {
      out[key.toLowerCase()] = value;
    }
  }
  return out;
}

export async function downloadGitHubBinary(params: {
  readonly apiBaseUrl: string;
  readonly routePath: string;
  readonly token: string | null;
  readonly fetchImpl: typeof fetch;
  readonly quotaTracker: RateLimitTracker;
  readonly nowMs: () => number;
  readonly timeoutMs?: number;
  readonly onRequestSent: () => void;
}): Promise<Uint8Array> {
  const {
    apiBaseUrl,
    routePath,
    token,
    fetchImpl,
    quotaTracker,
    nowMs,
    timeoutMs = 15_000,
    onRequestSent,
  } = params;
  const MAX_BINARY_BYTES = 10 * 1024 * 1024;
  const baseOrigin = new URL(apiBaseUrl).origin;
  const isAbsolute =
    /^[a-z][a-z0-9+.-]*:/iu.test(routePath) || routePath.startsWith("//");
  const resolvedUrl = isAbsolute
    ? new URL(routePath, `${apiBaseUrl}/`)
    : new URL(
        `${apiBaseUrl}${routePath.startsWith("/") ? routePath : `/${routePath}`}`,
      );
  if (resolvedUrl.origin !== baseOrigin) {
    throw new Error(
      `Refused binary download for untrusted origin "${resolvedUrl.origin}"`,
    );
  }
  const url = resolvedUrl.toString();
  const reqHeaders: Record<string, string> = {
    accept: "application/vnd.github+json",
    "user-agent": "automation-console/0.1.0",
  };
  if (token) {
    reqHeaders.authorization = `Bearer ${token}`;
  }

  async function readBoundedBinary(response: Response): Promise<Uint8Array> {
    if (!response.ok) {
      cancelResponseBody(response);
      throw new Error(
        scrubToken(`GitHub API HTTP ${response.status} on ${routePath}`, token),
      );
    }
    const lenHeader = normalizeResponseHeaders(response.headers)[
      "content-length"
    ];
    if (
      lenHeader !== undefined &&
      /^\d+$/u.test(lenHeader) &&
      Number(lenHeader) > MAX_BINARY_BYTES
    ) {
      cancelResponseBody(response);
      throw new Error(
        `Artifact download exceeds maximum size (${MAX_BINARY_BYTES} bytes)`,
      );
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > MAX_BINARY_BYTES) {
      throw new Error(
        `Artifact download exceeds maximum size (${MAX_BINARY_BYTES} bytes)`,
      );
    }
    return bytes;
  }

  let initialResult:
    | { readonly kind: "bytes"; readonly bytes: Uint8Array }
    | { readonly kind: "redirect"; readonly location: string };
  try {
    initialResult = await withManagedTimeout(timeoutMs, async (signal) => {
      const response = await fetchImpl(url, {
        method: "GET",
        headers: reqHeaders,
        redirect: "manual",
        signal,
      });
      const hdrs = normalizeResponseHeaders(response.headers);
      quotaTracker.update(
        resolveQuotaPool(routePath, url, hdrs),
        hdrs,
        nowMs(),
      );
      onRequestSent();
      if (response.status >= 300 && response.status < 400) {
        cancelResponseBody(response);
        const location = hdrs.location;
        if (!location) {
          throw new Error(
            scrubToken(
              `GitHub API HTTP ${response.status} redirect missing Location on ${routePath}`,
              token,
            ),
          );
        }
        return { kind: "redirect" as const, location };
      }
      return {
        kind: "bytes" as const,
        bytes: await readBoundedBinary(response),
      };
    });
  } catch (error) {
    throw new Error(
      scrubToken(error instanceof Error ? error.message : String(error), token),
    );
  }

  if (initialResult.kind === "bytes") {
    return initialResult.bytes;
  }

  const redirectUrl = new URL(initialResult.location, url);
  const isLoopbackHttp =
    redirectUrl.protocol === "http:" &&
    (redirectUrl.hostname === "127.0.0.1" ||
      redirectUrl.hostname === "localhost");
  if (redirectUrl.protocol !== "https:" && !isLoopbackHttp) {
    throw new Error(
      `Refused artifact redirect to unsupported protocol "${redirectUrl.protocol}"`,
    );
  }
  try {
    return await withManagedTimeout(timeoutMs, async (signal) => {
      const finalResponse = await fetchImpl(redirectUrl.toString(), {
        method: "GET",
        headers: { "user-agent": "automation-console/0.1.0" },
        redirect: "follow",
        signal,
      });
      return readBoundedBinary(finalResponse);
    });
  } catch (error) {
    throw new Error(
      scrubToken(error instanceof Error ? error.message : String(error), token),
    );
  }
}
