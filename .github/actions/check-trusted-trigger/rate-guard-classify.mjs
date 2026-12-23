import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import process from "node:process";

import { resetLabel } from "../setup-api-budget/rate-limit-classify.mjs";
import {
  API_POOLS,
  entryOf,
  poolOf,
} from "../setup-api-budget/rate-limits.mjs";

export { API_POOLS, entryOf, poolOf };

const require = createRequire(import.meta.url);
const apiBudget = require("../report-api-budget/api-budget.cjs");

export const { readingLine, routeOf, routeOk } = apiBudget;

export const SERVER_RETRY_BUDGET_MS = 60_000;
const MAX_WAIT_BUDGET_SECONDS = 1200;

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
