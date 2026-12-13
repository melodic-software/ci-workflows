/**
 * Conditional ETag (`If-None-Match` -> `304 Not Modified`) GitHub REST client with
 * `x-ratelimit-reset` and `retry-after` backoff tracking.
 */

import {
  isRetryableResponse,
  parseRateLimitDelayMs,
} from "@melodic-software/factory-core";
import type { RateLimitBudgetState } from "../../shared/types.ts";
import {
  createEtagDiskStore,
  type EtagCacheEntry,
  etagEntryBytes,
} from "./etag-disk-cache.ts";
import {
  downloadGitHubBinary,
  normalizeResponseHeaders,
} from "./github-binary-download.ts";
import {
  cancelResponseBody,
  createLruCache,
  withManagedTimeout,
} from "./lru-cache.ts";
import {
  type BudgetReserveBreach,
  createRateLimitTracker,
  describeReserveBreach,
  type PoolBudget,
  type QuotaPoolName,
  resolveQuotaPool,
} from "./rate-limit-tracker.ts";
import { scrubToken } from "./token-provider.ts";

const DEFAULT_MAX_ETAG_CACHE_ENTRIES = 512;
const DEFAULT_MAX_ETAG_CACHE_BYTES = 16 * 1024 * 1024;

export interface GitHubEtagClientOptions {
  readonly apiBaseUrl?: string;
  readonly token?: string | null;
  readonly fetchImpl?: typeof fetch;
  readonly nowMs?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly maxRetries?: number;
  readonly maxRetryDelayMs?: number;
  readonly maxEtagCacheEntries?: number;
  readonly maxEtagCacheBytes?: number;
  readonly requestTimeoutMs?: number;
  readonly binaryTimeoutMs?: number;
  /** Refuse requests while a pool's known remaining budget is below this count (0 disables). */
  readonly budgetReserve?: number;
  readonly etagCacheFilePath?: string | null;
  readonly onWarning?: (repository: string, message: string) => void;
}

export interface GetJsonOptions<T> {
  readonly project?: (raw: unknown) => T;
}

export interface GitHubEtagClient {
  readonly hasToken: boolean;
  readonly getJson: <T = unknown>(
    routePath: string,
    options?: GetJsonOptions<T>,
  ) => Promise<{
    readonly data: T;
    readonly hasNextPage?: boolean;
    readonly fromCache: boolean;
    readonly status: number;
  }>;
  readonly postGraphql: <T = unknown>(
    query: string,
    variables: Record<string, unknown>,
  ) => Promise<T>;
  readonly downloadBinary?: (routePath: string) => Promise<Uint8Array>;
  readonly getBudgetState: () => RateLimitBudgetState;
  readonly getPoolBudgets?: () => readonly PoolBudget[];
  readonly getReserveBreach?: () => BudgetReserveBreach | null;
  readonly persistEtagCache?: () => boolean;
  readonly getEtagCacheSize?: () => number;
  readonly getEtagCacheBytes?: () => number;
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
  const requestTimeoutMs =
    typeof options.requestTimeoutMs === "number" &&
    Number.isFinite(options.requestTimeoutMs) &&
    options.requestTimeoutMs > 0
      ? Math.trunc(options.requestTimeoutMs)
      : 10_000;
  const binaryTimeoutMs =
    typeof options.binaryTimeoutMs === "number" &&
    Number.isFinite(options.binaryTimeoutMs) &&
    options.binaryTimeoutMs > 0
      ? Math.trunc(options.binaryTimeoutMs)
      : 15_000;
  const rawMaxCacheEntries = options.maxEtagCacheEntries;
  const maxEtagCacheEntries =
    typeof rawMaxCacheEntries === "number" &&
    Number.isFinite(rawMaxCacheEntries)
      ? Math.max(1, Math.trunc(rawMaxCacheEntries))
      : DEFAULT_MAX_ETAG_CACHE_ENTRIES;

  const rawMaxCacheBytes = options.maxEtagCacheBytes;
  const maxEtagCacheBytes =
    typeof rawMaxCacheBytes === "number" && Number.isFinite(rawMaxCacheBytes)
      ? Math.max(1024, Math.trunc(rawMaxCacheBytes))
      : DEFAULT_MAX_ETAG_CACHE_BYTES;

  const etagCache = createLruCache<string, EtagCacheEntry>(
    maxEtagCacheEntries,
    maxEtagCacheBytes,
  );
  const etagStore = createEtagDiskStore(
    options.etagCacheFilePath?.trim() || null,
    options.onWarning,
  );
  etagStore.hydrate(etagCache);
  const budgetReserve = Math.max(0, Math.trunc(options.budgetReserve ?? 0));
  const quotaTracker = createRateLimitTracker();
  const findBreach = (pool: QuotaPoolName) =>
    quotaTracker.findReserveBreach(pool, nowMs(), budgetReserve);
  let requestsSent = 0;
  let notModifiedHits = 0;
  let blockedUntilMs = 0;

  async function sendRequest<T>(req: {
    readonly url: string;
    readonly routeLabel: string;
    readonly method: "GET" | "POST";
    readonly body?: string;
    readonly useEtagCache: boolean;
    readonly project?: (raw: unknown) => T;
  }): Promise<{
    readonly data: T;
    readonly hasNextPage?: boolean;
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
      const breach = findBreach(resolveQuotaPool(req.routeLabel, req.url, {}));
      if (breach) throw new Error(describeReserveBreach(breach));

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

      let outcome:
        | {
            readonly kind: "ok";
            readonly body: T;
            readonly status: number;
            readonly hdrs: Record<string, string>;
          }
        | {
            readonly kind: "304";
            readonly hdrs: Record<string, string>;
            readonly cached: {
              etag: string;
              body: unknown;
              bytes: number;
              hasNextPage: boolean;
            };
          }
        | {
            readonly kind: "err";
            readonly status: number;
            readonly hdrs: Record<string, string>;
          };
      try {
        outcome = await withManagedTimeout(requestTimeoutMs, async (signal) => {
          const response = await fetchImpl(req.url, {
            method: req.method,
            headers: reqHeaders,
            ...(req.body !== undefined ? { body: req.body } : {}),
            signal,
          });
          const hdrs = normalizeResponseHeaders(response.headers);
          quotaTracker.update(
            resolveQuotaPool(req.routeLabel, req.url, hdrs),
            hdrs,
            nowMs(),
          );
          if (response.status === 304 && cached) {
            cancelResponseBody(response);
            return { kind: "304" as const, hdrs, cached };
          }
          requestsSent += 1;
          if (response.ok) {
            const rawBody = await response.json();
            const body = req.project ? req.project(rawBody) : (rawBody as T);
            return { kind: "ok" as const, body, status: response.status, hdrs };
          }
          cancelResponseBody(response);
          return { kind: "err" as const, status: response.status, hdrs };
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

      const { hdrs } = outcome;

      if (outcome.kind === "304") {
        notModifiedHits += 1;
        etagCache.set(req.url, outcome.cached, outcome.cached.bytes);
        return {
          data: outcome.cached.body as T,
          hasNextPage: outcome.cached.hasNextPage,
          fromCache: true,
          status: 304,
        };
      }

      if (outcome.kind === "ok") {
        const hasNextPage = /\brel="next"/iu.test(hdrs.link ?? "");
        if (req.useEtagCache && hdrs.etag) {
          const bytes = etagEntryBytes(req.url, hdrs.etag, outcome.body);
          etagCache.set(
            req.url,
            { etag: hdrs.etag, body: outcome.body, bytes, hasNextPage },
            bytes,
          );
          etagStore.markDirty();
        }
        return {
          data: outcome.body,
          hasNextPage,
          fromCache: false,
          status: outcome.status,
        };
      }

      if (isRetryableResponse(outcome.status, hdrs) && attempt <= maxRetries) {
        const plan = parseRateLimitDelayMs(hdrs, {
          attempt,
          nowMs: nowMs(),
          maxDelayMs: maxRetryDelayMs,
        });
        if (plan.exceedsBudget) {
          blockedUntilMs = nowMs() + plan.delayMs;
          throw new Error(
            `GitHub API throttled (${outcome.status}, ${plan.source}); wait ${plan.delayMs}ms exceeds budget`,
          );
        }
        blockedUntilMs = nowMs() + plan.delayMs;
        await sleep(plan.delayMs);
        continue;
      }

      throw new Error(
        scrubToken(
          `GitHub API HTTP ${outcome.status} on ${req.routeLabel}`,
          token,
        ),
      );
    }

    throw new Error(
      `GitHub API request exhausted retries on ${req.routeLabel}`,
    );
  }

  async function getJson<T = unknown>(
    routePath: string,
    getOpts?: GetJsonOptions<T>,
  ) {
    const url = routePath.startsWith("https://")
      ? routePath
      : `${apiBaseUrl}${routePath.startsWith("/") ? routePath : `/${routePath}`}`;
    return sendRequest<T>({
      url,
      routeLabel: routePath,
      method: "GET",
      useEtagCache: true,
      ...(getOpts?.project ? { project: getOpts.project } : {}),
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
    if (Array.isArray(payload?.errors) && payload.errors.length > 0) {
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
    const breach = findBreach("rest");
    if (breach) throw new Error(describeReserveBreach(breach));
    return downloadGitHubBinary({
      apiBaseUrl,
      routePath,
      token,
      fetchImpl,
      quotaTracker,
      nowMs,
      timeoutMs: binaryTimeoutMs,
      onRequestSent: () => {
        requestsSent += 1;
      },
    });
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
    getPoolBudgets: () =>
      Object.freeze([
        quotaTracker.getPoolBudget("rest", nowMs()),
        quotaTracker.getPoolBudget("graphql", nowMs()),
      ]),
    getReserveBreach: () => findBreach("rest") ?? findBreach("graphql"),
    persistEtagCache: () => etagStore.persist(etagCache),
    getEtagCacheSize: () => etagCache.size(),
    getEtagCacheBytes: () => etagCache.bytes(),
  });
}
