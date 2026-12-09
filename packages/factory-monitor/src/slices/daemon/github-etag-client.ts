/**
 * Conditional ETag (`If-None-Match` -> `304 Not Modified`) GitHub REST client with
 * `x-ratelimit-reset` and `retry-after` backoff tracking.
 */

import {
  isRetryableResponse,
  parseRateLimitDelayMs,
} from "@melodic-software/factory-core";
import type { RateLimitBudgetState } from "../../shared/types.ts";
import { createLruCache } from "./lru-cache.ts";
import {
  createRateLimitTracker,
  resolveQuotaPool,
} from "./rate-limit-tracker.ts";
import { scrubToken } from "./token-provider.ts";

function normalizeHeaders(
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

const DEFAULT_MAX_ETAG_CACHE_ENTRIES = 2000;

export interface GitHubEtagClientOptions {
  readonly apiBaseUrl?: string;
  readonly token?: string | null;
  readonly fetchImpl?: typeof fetch;
  readonly nowMs?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly maxRetries?: number;
  readonly maxRetryDelayMs?: number;
  readonly maxEtagCacheEntries?: number;
}

export interface GitHubEtagClient {
  readonly hasToken: boolean;
  readonly getJson: <T = unknown>(
    routePath: string,
  ) => Promise<{
    readonly data: T;
    readonly fromCache: boolean;
    readonly status: number;
  }>;
  readonly postGraphql: <T = unknown>(
    query: string,
    variables: Record<string, unknown>,
  ) => Promise<T>;
  readonly downloadBinary?: (routePath: string) => Promise<Uint8Array>;
  readonly getBudgetState: () => RateLimitBudgetState;
  readonly getEtagCacheSize?: () => number;
}

/**
 * Create a conditional ETag GitHub REST client that reuses cached bodies on `304 Not Modified`
 * and enforces rate-limit reset backoff.
 */
export function createGitHubEtagClient(
  options: GitHubEtagClientOptions = {},
): GitHubEtagClient {
  const apiBaseUrl = (options.apiBaseUrl ?? "https://api.github.com").replace(
    /\/+$/u,
    "",
  );
  const token = options.token ?? null;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const nowMs = options.nowMs ?? Date.now;
  const sleep =
    options.sleep ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
      }));
  const maxRetries = Math.max(0, options.maxRetries ?? 2);
  const maxRetryDelayMs = Math.max(1000, options.maxRetryDelayMs ?? 60_000);
  const rawMaxCacheEntries = options.maxEtagCacheEntries;
  const maxEtagCacheEntries =
    typeof rawMaxCacheEntries === "number" &&
    Number.isFinite(rawMaxCacheEntries)
      ? Math.max(1, Math.trunc(rawMaxCacheEntries))
      : DEFAULT_MAX_ETAG_CACHE_ENTRIES;

  const etagCache = createLruCache<string, { etag: string; body: unknown }>(
    maxEtagCacheEntries,
  );
  const quotaTracker = createRateLimitTracker();
  let requestsSent = 0;
  let notModifiedHits = 0;
  let blockedUntilMs = 0;

  async function sendRequest<T>(req: {
    readonly url: string;
    readonly routeLabel: string;
    readonly method: "GET" | "POST";
    readonly body?: string;
    readonly useEtagCache: boolean;
  }): Promise<{
    readonly data: T;
    readonly fromCache: boolean;
    readonly status: number;
  }> {
    const cached = req.useEtagCache ? etagCache.get(req.url) : undefined;

    for (let attempt = 1; attempt <= maxRetries + 1; attempt += 1) {
      const now = nowMs();
      if (blockedUntilMs > now) {
        const waitMs = blockedUntilMs - now;
        if (waitMs > maxRetryDelayMs) {
          throw new Error(
            `GitHub rate-limit backoff (${waitMs}ms) exceeds maxRetryDelayMs (${maxRetryDelayMs}ms)`,
          );
        }
        await sleep(waitMs);
      }

      const reqHeaders: Record<string, string> = {
        accept: "application/vnd.github+json",
        "user-agent": "factory-monitor/0.1.0",
      };
      if (req.body !== undefined) {
        reqHeaders["content-type"] = "application/json";
      }
      if (token) {
        reqHeaders.authorization = `Bearer ${token}`;
      }
      if (cached?.etag) {
        reqHeaders["if-none-match"] = cached.etag;
      }

      let response: Response;
      try {
        response = await fetchImpl(req.url, {
          method: req.method,
          headers: reqHeaders,
          ...(req.body !== undefined ? { body: req.body } : {}),
          signal: AbortSignal.timeout(10_000),
        });
      } catch (error) {
        if (attempt > maxRetries) {
          throw new Error(
            scrubToken(
              error instanceof Error ? error.message : String(error),
              token,
            ),
          );
        }
        await sleep(Math.min(maxRetryDelayMs, 1000 * 2 ** (attempt - 1)));
        continue;
      }

      const hdrs = normalizeHeaders(response.headers);
      quotaTracker.update(
        resolveQuotaPool(req.routeLabel, req.url, hdrs),
        hdrs,
        nowMs(),
      );

      if (response.status === 304 && cached) {
        notModifiedHits += 1;
        etagCache.set(req.url, cached);
        return {
          data: cached.body as T,
          fromCache: true,
          status: 304,
        };
      }

      if (response.ok) {
        requestsSent += 1;
        const body = (await response.json()) as T;
        if (req.useEtagCache && hdrs.etag) {
          etagCache.set(req.url, { etag: hdrs.etag, body });
        }
        return { data: body, fromCache: false, status: response.status };
      }

      requestsSent += 1;
      if (isRetryableResponse(response.status, hdrs) && attempt <= maxRetries) {
        const plan = parseRateLimitDelayMs(hdrs, {
          attempt,
          nowMs: nowMs(),
          maxDelayMs: maxRetryDelayMs,
        });
        if (plan.exceedsBudget) {
          blockedUntilMs = nowMs() + plan.delayMs;
          throw new Error(
            `GitHub API throttled (${response.status}, ${plan.source}); wait ${plan.delayMs}ms exceeds budget`,
          );
        }
        blockedUntilMs = nowMs() + plan.delayMs;
        await sleep(plan.delayMs);
        continue;
      }

      throw new Error(
        scrubToken(
          `GitHub API HTTP ${response.status} on ${req.routeLabel}`,
          token,
        ),
      );
    }

    throw new Error(
      `GitHub API request exhausted retries on ${req.routeLabel}`,
    );
  }

  async function getJson<T = unknown>(routePath: string) {
    const url = routePath.startsWith("https://")
      ? routePath
      : `${apiBaseUrl}${routePath.startsWith("/") ? routePath : `/${routePath}`}`;
    return sendRequest<T>({
      url,
      routeLabel: routePath,
      method: "GET",
      useEtagCache: true,
    });
  }

  async function postGraphql<T = unknown>(
    query: string,
    variables: Record<string, unknown>,
  ): Promise<T> {
    const res = await sendRequest<{
      data?: T;
      errors?: { message?: string }[];
    }>({
      url: `${apiBaseUrl}/graphql`,
      routeLabel: "/graphql",
      method: "POST",
      body: JSON.stringify({ query, variables }),
      useEtagCache: false,
    });
    const payload = res.data;
    if (
      Array.isArray(payload?.errors) &&
      payload.errors.length > 0 &&
      !payload.data
    ) {
      throw new Error(
        scrubToken(
          `GitHub GraphQL error: ${payload.errors.map((e) => e.message ?? "unknown").join("; ")}`,
          token,
        ),
      );
    }
    return (payload?.data ?? (res.data as unknown)) as T;
  }

  async function downloadBinary(routePath: string): Promise<Uint8Array> {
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
      response = await fetchImpl(url, {
        method: "GET",
        headers: reqHeaders,
        redirect: "manual",
        signal: AbortSignal.timeout(15_000),
      });
    } catch (error) {
      throw new Error(
        scrubToken(
          error instanceof Error ? error.message : String(error),
          token,
        ),
      );
    }

    const hdrs = normalizeHeaders(response.headers);
    quotaTracker.update(resolveQuotaPool(routePath, url, hdrs), hdrs, nowMs());
    requestsSent += 1;

    let finalResponse = response;
    if (response.status >= 300 && response.status < 400) {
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
        finalResponse = await fetchImpl(redirectUrl.toString(), {
          method: "GET",
          headers: { "user-agent": "factory-monitor/0.1.0" },
          redirect: "follow",
          signal: AbortSignal.timeout(15_000),
        });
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
      throw new Error(
        scrubToken(
          `GitHub API HTTP ${finalResponse.status} on ${routePath}`,
          token,
        ),
      );
    }

    const lenHeader = normalizeHeaders(finalResponse.headers)["content-length"];
    if (
      lenHeader !== undefined &&
      /^\d+$/u.test(lenHeader) &&
      Number(lenHeader) > MAX_BINARY_BYTES
    ) {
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

  function getBudgetState(): RateLimitBudgetState {
    return quotaTracker.getBudgetState(nowMs(), requestsSent, notModifiedHits);
  }

  return Object.freeze({
    hasToken: Boolean(token),
    getJson,
    postGraphql,
    downloadBinary,
    getBudgetState,
    getEtagCacheSize: () => etagCache.size(),
  });
}
