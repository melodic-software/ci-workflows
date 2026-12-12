/**
 * Bounded binary artifact downloader with same-origin initial auth check,
 * safe redirect handling, response body cancellation, and 10 MiB size cap.
 */

import { cancelResponseBody, fetchWithManagedTimeout } from "./lru-cache.ts";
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
  readonly onRequestSent: () => void;
}): Promise<Uint8Array> {
  const {
    apiBaseUrl,
    routePath,
    token,
    fetchImpl,
    quotaTracker,
    nowMs,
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
    "user-agent": "factory-monitor/0.1.0",
  };
  if (token) {
    reqHeaders.authorization = `Bearer ${token}`;
  }

  let response: Response;
  try {
    response = await fetchWithManagedTimeout(
      fetchImpl,
      url,
      {
        method: "GET",
        headers: reqHeaders,
        redirect: "manual",
      },
      15_000,
    );
  } catch (error) {
    throw new Error(
      scrubToken(error instanceof Error ? error.message : String(error), token),
    );
  }

  const hdrs = normalizeResponseHeaders(response.headers);
  quotaTracker.update(resolveQuotaPool(routePath, url, hdrs), hdrs, nowMs());
  onRequestSent();

  let finalResponse = response;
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
    const redirectUrl = new URL(location, url);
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
      finalResponse = await fetchWithManagedTimeout(
        fetchImpl,
        redirectUrl.toString(),
        {
          method: "GET",
          headers: { "user-agent": "factory-monitor/0.1.0" },
          redirect: "follow",
        },
        15_000,
      );
    } catch (error) {
      throw new Error(
        scrubToken(
          error instanceof Error ? error.message : String(error),
          token,
        ),
      );
    }
  }

  if (!finalResponse.ok) {
    cancelResponseBody(finalResponse);
    throw new Error(
      scrubToken(
        `GitHub API HTTP ${finalResponse.status} on ${routePath}`,
        token,
      ),
    );
  }

  const lenHeader = normalizeResponseHeaders(finalResponse.headers)[
    "content-length"
  ];
  if (
    lenHeader !== undefined &&
    /^\d+$/u.test(lenHeader) &&
    Number(lenHeader) > MAX_BINARY_BYTES
  ) {
    cancelResponseBody(finalResponse);
    throw new Error(
      `Artifact download exceeds maximum size (${MAX_BINARY_BYTES} bytes)`,
    );
  }

  const bytes = new Uint8Array(await finalResponse.arrayBuffer());
  if (bytes.byteLength > MAX_BINARY_BYTES) {
    throw new Error(
      `Artifact download exceeds maximum size (${MAX_BINARY_BYTES} bytes)`,
    );
  }
  return bytes;
}
