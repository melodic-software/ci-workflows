import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import process from "node:process";

const require = createRequire(import.meta.url);
const apiBudget = require("../report-api-budget/api-budget.cjs");

export const { readingLine, routeOf, routeOk } = apiBudget;

export const SIGNALS = Object.freeze({
  statuses: Object.freeze([403, 429]),
  message: /rate limit|abuse detection/i,
  secondary: /secondary rate limit|abuse detection/i,
  graphqlErrorType: "RATE_LIMITED",
  fallbackSeconds: 60,
  primaryFallbackSeconds: 3600,
});

export const MAX_RESET = 999_999_999_999;
export const SERVER_RETRY_BUDGET_MS = 60_000;
const MAX_WAIT_BUDGET_SECONDS = 1200;

export const API_POOLS = Object.freeze([
  "github-token",
  "lanes-app",
  "graphql",
  "owner-token",
  "content-creation",
]);

const SHARES = {
  plan: 0.7,
  "writer-pause": 0.4,
  breaker: 0.2,
  "read-floor": 0.1,
  "stop-floor": 0.02,
};

export const BUILT_IN_LIMITS = Object.freeze({
  "github-token": SHARES,
  "lanes-app": SHARES,
  graphql: SHARES,
  "owner-token": SHARES,
  "content-creation": { ...SHARES, "per-minute": 80, "per-hour": 500 },
});

export function waitBudgetMs(value = process.env.API_BUDGET_WAIT_SECONDS) {
  const seconds = /^\d{1,4}$/.test(String(value ?? "")) ? Number(value) : 0;
  return seconds * 1000 > SERVER_RETRY_BUDGET_MS &&
    seconds <= MAX_WAIT_BUDGET_SECONDS
    ? seconds * 1000
    : SERVER_RETRY_BUDGET_MS;
}

export function apiLimits({ resolvedPath = process.env.RESOLVED_CONFIG } = {}) {
  let set = {};
  if (resolvedPath) {
    try {
      set = JSON.parse(readFileSync(resolvedPath, "utf8"))?.limits?.api ?? {};
    } catch {
      set = {};
    }
  }
  return Object.fromEntries(
    API_POOLS.map((name) => [
      name,
      { ...BUILT_IN_LIMITS[name], ...(set[name] ?? {}) },
    ]),
  );
}

export function poolOf(url) {
  const path = String(url).replace(/^[a-z]+:\/\/[^/]+/i, "");
  if (path.endsWith("/graphql") || path.includes("/graphql?")) return "graphql";
  if (/^(\/api\/v3)?\/search\/code([/?]|$)/.test(path)) return "code_search";
  return /^(\/api\/v3)?\/search\//.test(path) ? "search" : "core";
}

export const entryOf = (pool, token = process.env.API_BUDGET_TOKEN) =>
  pool === "graphql"
    ? "graphql"
    : API_POOLS.includes(token)
      ? token
      : "github-token";

function headerObject(headers) {
  if (!headers) return {};
  if (typeof headers.entries === "function") {
    const out = {};
    for (const [k, v] of headers.entries()) {
      out[k.toLowerCase()] = v;
    }
    return out;
  }
  return headers;
}

export function recordReading({
  token = process.env.API_BUDGET_TOKEN,
  dir = process.env.RUNNER_TEMP,
  status,
  headers,
  route,
}) {
  apiBudget.recordReading({
    token,
    dir,
    status,
    headers: headerObject(headers),
    route,
  });
}

const bearerOf = (headers) => {
  const value =
    typeof headers?.get === "function"
      ? headers.get("authorization")
      : Object.entries(headers ?? {}).find(
          ([name]) => name.toLowerCase() === "authorization",
        )?.[1];
  return String(value ?? "").replace(/^(bearer|token)\s+/i, "");
};

export function budgetToken(init, { token, env = process.env } = {}) {
  if (token) return token;
  const own = env.GH_TOKEN || env.GITHUB_TOKEN;
  const bearer = bearerOf(init?.headers);
  return env.API_BUDGET_OVERRIDE_TOKEN && own && bearer && bearer !== own
    ? env.API_BUDGET_OVERRIDE_TOKEN
    : env.API_BUDGET_TOKEN;
}

export const COUNTED = Symbol.for("api-budget.counted");
export const countsRequests = (fetchImpl) =>
  Object.assign(fetchImpl, { [COUNTED]: true });

export function countRequests(fetchImpl, { token } = {}) {
  if (fetchImpl?.[COUNTED]) return fetchImpl;
  return countsRequests(async function counted(url, init = {}) {
    const response = await fetchImpl(url, init);
    recordReading({
      token: budgetToken(init, { token }),
      status: response.status,
      headers: response.headers,
      route: routeOf(url),
    });
    return response;
  });
}

const headerReader = (headers) =>
  typeof headers?.get === "function"
    ? (name) => headers.get(name)
    : (name) => headers?.[name];

const intHeader = (get, name) => {
  const value = String(get(name) ?? "");
  return /^\d{1,12}$/.test(value) ? Number(value) : null;
};

const parseBody = (body) => {
  if (typeof body !== "string") return body;
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
};

export function classify(
  { url, status, headers, body },
  {
    now = Date.now(),
    readFloor = null,
    stopFloor = null,
    floorGraceMs = 0,
    secondaryOn429 = false,
  } = {},
) {
  const get = headerReader(headers);
  const graphqlPool = poolOf(url) === "graphql";
  const parsed = parseBody(body);
  const remaining = intHeader(get, "x-ratelimit-remaining");
  const limit = intHeader(get, "x-ratelimit-limit");
  const reset = intHeader(get, "x-ratelimit-reset");
  const retryAfter = intHeader(get, "retry-after");
  const errors = Array.isArray(parsed?.errors) ? parsed.errors : [];
  const messages = [
    parsed?.message,
    ...(graphqlPool ? errors.map((error) => error?.message) : []),
  ].map((text) => String(text ?? ""));
  const flagged = SIGNALS.statuses.includes(status) || graphqlPool;
  const message =
    flagged && messages.some((text) => SIGNALS.message.test(text));
  const graphql = errors.some(
    (error) => error?.type === SIGNALS.graphqlErrorType,
  );
  const tooMany = status === 429;
  const secondary =
    flagged &&
    (messages.some((text) => SIGNALS.secondary.test(text)) ||
      (secondaryOn429 && tooMany && remaining !== 0));
  const floored =
    stopFloor !== null &&
    limit > 0 &&
    remaining !== null &&
    reset !== null &&
    reset * 1000 > now + floorGraceMs &&
    remaining <= stopFloor * limit;
  const latched =
    remaining === 0 ||
    floored ||
    retryAfter !== null ||
    message ||
    graphql ||
    tooMany;
  const low =
    readFloor !== null &&
    limit > 0 &&
    remaining !== null &&
    remaining < readFloor * limit;
  if (!latched) {
    return { latched, low, reset_source: null, reset: null, pool: null };
  }
  const nowSeconds = Math.floor(now / 1000);
  const candidates = [
    retryAfter !== null
      ? [
          retryAfter > 0 ? Math.ceil(now / 1000) + retryAfter : nowSeconds,
          "retry-after",
        ]
      : null,
    (remaining === 0 || floored) && reset !== null
      ? [reset, "x-ratelimit-reset"]
      : null,
  ].filter(Boolean);
  const best = candidates.length
    ? candidates.reduce((top, next) => (next[0] > top[0] ? next : top))
    : null;
  const [at, source] =
    best && best[0] > nowSeconds
      ? best
      : [
          nowSeconds +
            (best || secondary
              ? SIGNALS.fallbackSeconds
              : SIGNALS.primaryFallbackSeconds),
          "fallback",
        ];
  const resource = String(get("x-ratelimit-resource") ?? "");
  const every =
    retryAfter !== null ||
    secondary ||
    ((message || tooMany) && remaining !== 0);
  const pool = every
    ? "*"
    : /^[a-z_]+$/.test(resource)
      ? resource
      : poolOf(url);
  return {
    latched,
    low,
    reset_source: source,
    reset: Math.min(at, MAX_RESET),
    pool,
  };
}

export const resetLabel = (seconds) =>
  new Date(seconds * 1000).toISOString().replace(".000Z", "Z");

export class RateLimitStop extends Error {
  constructor(what, pool, reset) {
    super(
      `${what} was not sent: GitHub rate limit holds ${pool === "*" ? "API" : `${pool} API`} until ${resetLabel(reset)}`,
    );
    this.name = "RateLimitStop";
    this.status = 429;
    this.rateLimited = true;
    this.pool = pool;
    this.reset = reset;
  }
}

export const RESEND = Symbol.for("rate-guard.resend");

export async function refusedForLimit(response) {
  if (SIGNALS.statuses.includes(response.status)) {
    return true;
  }
  try {
    const errors = JSON.parse(await response.clone().text())?.errors;
    return (
      Array.isArray(errors) &&
      errors.some((error) => error?.type === SIGNALS.graphqlErrorType)
    );
  } catch {
    return false;
  }
}
