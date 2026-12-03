/**
 * Conditional ETag (`If-None-Match` -> `304 Not Modified`) GitHub REST client with
 * `x-ratelimit-reset` and `retry-after` backoff tracking.
 */

import {
  isRetryableResponse,
  parseRateLimitDelayMs,
} from "../../../../factory-core/src/index.mjs";
import { scrubToken } from "./token-provider.mjs";

/** @typedef {import("../../shared/types.js").RateLimitBudgetState} RateLimitBudgetState */

/**
 * Normalize headers from Fetch `Headers` or plain object to lowercase record.
 * @param {Headers | Readonly<Record<string, string | undefined>>} headers
 * @returns {Record<string, string>}
 */
function normalizeHeaders(headers) {
  /** @type {Record<string, string>} */
  const out = {};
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

/**
 * Create a conditional ETag GitHub REST client that reuses cached bodies on `304 Not Modified`
 * and enforces rate-limit reset backoff.
 * @param {{
 *   readonly apiBaseUrl?: string;
 *   readonly token?: string | null;
 *   readonly fetchImpl?: typeof fetch;
 *   readonly nowMs?: () => number;
 *   readonly sleep?: (ms: number) => Promise<void>;
 *   readonly maxRetries?: number;
 *   readonly maxRetryDelayMs?: number;
 * }} [options]
 */
export function createGitHubEtagClient(options = {}) {
  const apiBaseUrl = (options.apiBaseUrl ?? "https://api.github.com").replace(
    /\/+$/u,
    "",
  );
  const token = options.token ?? null;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const nowMs = options.nowMs ?? Date.now;
  const sleep =
    options.sleep ??
    ((ms) =>
      new Promise((resolve) => {
        setTimeout(resolve, ms);
      }));
  const maxRetries = Math.max(0, options.maxRetries ?? 2);
  const maxRetryDelayMs = Math.max(1000, options.maxRetryDelayMs ?? 60_000);

  /** @type {Map<string, { etag: string; body: unknown }>} */
  const etagCache = new Map();
  let requestsSent = 0;
  let notModifiedHits = 0;
  /** @type {number | null} */
  let remaining = null;
  /** @type {number | null} */
  let limit = null;
  /** @type {number | null} */
  let resetAtMs = null;
  let peakUtilizationRatio = 0;
  let blockedUntilMs = 0;

  /** @param {Record<string, string>} hdrs */
  function updateQuota(hdrs) {
    const remRaw = hdrs["x-ratelimit-remaining"];
    const limRaw = hdrs["x-ratelimit-limit"];
    const rstRaw = hdrs["x-ratelimit-reset"];
    if (remRaw !== undefined && /^\d+$/u.test(remRaw)) {
      remaining = Number(remRaw);
    }
    if (limRaw !== undefined && /^\d+$/u.test(limRaw)) {
      limit = Number(limRaw);
    }
    if (rstRaw !== undefined && /^\d+$/u.test(rstRaw)) {
      resetAtMs = Number(rstRaw) * 1000;
    }
    if (limit !== null && limit > 0 && remaining !== null) {
      const ratio = Math.round(((limit - remaining) / limit) * 10_000) / 10_000;
      if (ratio > peakUtilizationRatio) peakUtilizationRatio = ratio;
    }
  }

  /**
   * Execute a bounded-retry GitHub API request respecting rate-limit reset backoff.
   * @template T
   * @param {{
   *   readonly url: string;
   *   readonly routeLabel: string;
   *   readonly method: "GET" | "POST";
   *   readonly body?: string;
   *   readonly useEtagCache: boolean;
   * }} req
   * @returns {Promise<{ readonly data: T; readonly fromCache: boolean; readonly status: number }>}
   */
  async function sendRequest(req) {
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

      /** @type {Record<string, string>} */
      const reqHeaders = {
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

      let response;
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
      updateQuota(hdrs);

      if (response.status === 304 && cached) {
        notModifiedHits += 1;
        return {
          data: /** @type {T} */ (cached.body),
          fromCache: true,
          status: 304,
        };
      }

      if (response.ok) {
        requestsSent += 1;
        const body = /** @type {T} */ (await response.json());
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

  /**
   * Perform a conditional GET against GitHub REST API, reusing cached body on `304`.
   * @template T
   * @param {string} routePath
   * @returns {Promise<{ readonly data: T; readonly fromCache: boolean; readonly status: number }>}
   */
  async function getJson(routePath) {
    const url = routePath.startsWith("https://")
      ? routePath
      : `${apiBaseUrl}${routePath.startsWith("/") ? routePath : `/${routePath}`}`;
    return sendRequest({
      url,
      routeLabel: routePath,
      method: "GET",
      useEtagCache: true,
    });
  }

  /**
   * Execute a GitHub GraphQL query with bounded retry and rate-limit accounting.
   * @template T
   * @param {string} query
   * @param {Record<string, unknown>} variables
   * @returns {Promise<T>}
   */
  async function postGraphql(query, variables) {
    const res = await sendRequest({
      url: `${apiBaseUrl}/graphql`,
      routeLabel: "/graphql",
      method: "POST",
      body: JSON.stringify({ query, variables }),
      useEtagCache: false,
    });
    const payload =
      /** @type {{ data?: T; errors?: { message?: string }[] }} */ (res.data);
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
    return /** @type {T} */ (payload?.data ?? res.data);
  }

  /** @returns {RateLimitBudgetState} */
  function getBudgetState() {
    return Object.freeze({
      requestsSent,
      notModifiedHits,
      remaining,
      limit,
      resetAtIso: resetAtMs !== null ? new Date(resetAtMs).toISOString() : null,
      peakUtilizationRatio,
    });
  }

  return Object.freeze({
    hasToken: Boolean(token),
    getJson,
    postGraphql,
    getBudgetState,
  });
}
