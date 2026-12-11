import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import process from "node:process";

import {
  apiLimits,
  classify,
  countRequests,
  countsRequests,
  entryOf,
  MAX_RESET,
  poolOf,
  RateLimitStop,
  RESEND,
  readingLine,
  recordReading,
  refusedForLimit,
  resetLabel,
  routeOf,
  routeOk,
  SERVER_RETRY_BUDGET_MS,
  SIGNALS,
  waitBudgetMs,
} from "./rate-guard-classify.mjs";

export {
  apiLimits,
  classify,
  countRequests,
  countsRequests,
  entryOf,
  poolOf,
  RateLimitStop,
  RESEND,
  readingLine,
  recordReading,
  refusedForLimit,
  resetLabel,
  routeOf,
  routeOk,
  SERVER_RETRY_BUDGET_MS,
  SIGNALS,
  waitBudgetMs,
};

function readStops(stopPath, log) {
  const stops = new Map();
  let text = "";
  try {
    text = stopPath ? readFileSync(stopPath, "utf8") : "";
  } catch (error) {
    if (error?.code !== "ENOENT") {
      log(`::error::rate guard stop file ${stopPath} cannot be read`);
      stops.set("*", MAX_RESET);
    }
  }
  for (const line of text.split("\n").slice(0, -1)) {
    const match = /^([a-z_]+|\*) (\d{1,12})$/.exec(line);
    if (match) {
      stops.set(match[1], Math.max(stops.get(match[1]) ?? 0, Number(match[2])));
    }
  }
  return stops;
}

const STOP_FILE = process.env.RUNNER_TEMP
  ? join(process.env.RUNNER_TEMP, "api-budget", "stop")
  : null;

export function createRateLimitLatch(options = {}) {
  const now = options.now ?? (() => Date.now());
  const log = options.log ?? ((line) => console.log(line));
  const limits = options.limits ?? (() => apiLimits());
  const stopFile =
    options.stopFile !== undefined ? options.stopFile : STOP_FILE;
  const sleep =
    options.sleep ??
    ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const hold = options.hold ?? process.env.API_BUDGET_HOLD === "1";
  const budgetMs = options.budgetMs ?? waitBudgetMs();
  const patient = budgetMs > SERVER_RETRY_BUDGET_MS;
  const stops = readStops(stopFile, log);
  const low = new Map();
  const warned = new Set();
  let waited = 0;
  let config;

  function margin(pool, key, token) {
    config ??= limits();
    const value = config?.[entryOf(pool, token)]?.[key];
    return typeof value === "number" ? value : null;
  }

  function until(url) {
    const at = Math.max(stops.get("*") ?? 0, stops.get(poolOf(url)) ?? 0);
    return at * 1000 > now() ? at : null;
  }

  const resetMs = (url) => {
    const at = until(url);
    return at === null ? null : Math.max(0, at * 1000 - now());
  };

  const waits = (url) => {
    const reset = resetMs(url);
    return reset !== null && waited + reset < budgetMs + 1000;
  };

  async function waitOut(url, method, wait = sleep) {
    if (!waits(url)) return;
    const reset = resetMs(url);
    log(
      `::notice::${method} ${url} waits ${Math.ceil(reset / 1000) + 1}s for rate limit reset at ${resetLabel(until(url))}`,
    );
    waited += reset;
    await wait(reset + 1000);
  }

  function check(url, method = "GET") {
    const at = until(url);
    if (at === null) return;
    const held = stops.get(poolOf(url)) === at ? poolOf(url) : "*";
    const stop = new RateLimitStop(`${method} ${url}`, held, at);
    if (hold) {
      log(`::notice::${stop.message}`);
    } else {
      log(`::error::${stop.message}`);
      process.exitCode = 1;
    }
    throw stop;
  }

  async function observe(url, response, observeOpts = {}) {
    const method = observeOpts.method ?? "GET";
    const token = observeOpts.token;
    const resend = observeOpts.resend ?? false;
    const floorGraceMs = observeOpts.floorGraceMs ?? 0;
    const pool = poolOf(url);
    const classifiesBody =
      SIGNALS.statuses.includes(response.status) || pool === "graphql";
    const body = classifiesBody
      ? await response
          .clone()
          .text()
          .catch(() => "")
      : null;
    const verdict = classify(
      { url, status: response.status, headers: response.headers, body },
      {
        now: now(),
        readFloor: margin(pool, "read-floor", token),
        stopFloor: margin(pool, "stop-floor", token),
        floorGraceMs,
      },
    );
    low.set(pool, verdict.low);
    if (verdict.latched) {
      stops.set(
        verdict.pool,
        Math.max(stops.get(verdict.pool) ?? 0, verdict.reset),
      );
      if (stopFile) {
        try {
          mkdirSync(dirname(stopFile), { recursive: true });
          appendFileSync(stopFile, `${verdict.pool} ${verdict.reset}\n`);
        } catch {}
      }
      const refused = await refusedForLimit(response);
      const resent = resend && waits(url) && refused;
      log(
        `${resent || hold ? "::notice" : "::error"}::${method} ${url} hit GitHub rate limit (${verdict.pool} until ${resetLabel(verdict.reset)})`,
      );
      if (!resent && !hold) {
        process.exitCode = 1;
      }
    } else if (verdict.low && !warned.has(pool)) {
      warned.add(pool);
      log(
        `::warning::GitHub's ${pool} API is below read-floor; reads continue`,
      );
    }
    return verdict;
  }

  return {
    until,
    waits,
    check,
    observe,
    belowFloor: (url) => low.get(poolOf(url)) === true,
    waitOut,
    guard: (fetchImpl, { token, sleep: wait, floorGraceMs = 0 } = {}) => {
      const send = countRequests(fetchImpl, { token });
      return countsRequests(async function guarded(url, init = {}) {
        const method = String(init.method ?? "GET").toUpperCase();
        for (
          let again = patient && method === "GET" && init[RESEND] === undefined;
          ;
          again = false
        ) {
          await waitOut(url, init.method ?? "GET", wait);
          check(url, init.method);
          const response = await send(url, init);
          await observe(url, response, {
            method: init.method,
            token,
            resend: init[RESEND] === true || again,
            floorGraceMs,
          });
          if (!again || !waits(url) || !(await refusedForLimit(response))) {
            return response;
          }
          await response.body?.cancel().catch(() => {});
        }
      });
    },
  };
}

export const rateLimitLatch = createRateLimitLatch();
