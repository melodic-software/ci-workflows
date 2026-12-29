"use strict";

const RETRY_STATUSES = new Set([500, 502, 503, 504]);
const BACKOFF_MS = [2000, 5000];
const MAX_WAIT_MS = 30_000;
const READ_WAIT_BUDGET_MS = 59_000;
const SERVER_JOB_WAIT_BUDGET_MS = 120_000;
// GitHub's secondary rate-limit guidance: wait at least a minute, then back off exponentially:
// https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api#handle-rate-limit-errors-appropriately
const SECONDARY_BACKOFF_MS = [60_000, 120_000];
const JOB_WAIT_BUDGET_MS = 420_000;

const RATE_LIMIT_MESSAGE = /rate limit|RATE_LIMITED|abuse detection/iu;
const SECONDARY_LIMIT_MESSAGE = /secondary rate limit|abuse detection/iu;

class ReadError extends Error {}

const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function header(error, name) {
  const headers = error.response?.headers;
  if (!headers || typeof headers !== "object") return "";
  if (name in headers) return String(headers[name] ?? "").trim();
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return String(value ?? "").trim();
  }
  return "";
}

// Retry-After is delay-seconds (digits only) or an HTTP-date:
// https://www.rfc-editor.org/rfc/rfc9110#section-10.2.3
function retryAfterMs(error, now) {
  const value = header(error, "retry-after");
  if (value === "") return undefined;
  const ms = /^\d+$/u.test(value) ? Number(value) * 1000 : Date.parse(value) - now();
  return ms > 0 ? ms : undefined;
}

function rateLimitResetSec(error) {
  const value = header(error, "x-ratelimit-reset");
  return /^\d{1,10}$/u.test(value) ? Number(value) : undefined;
}

function isRateLimit(error, status) {
  if (status === 429) return true;
  if (status !== 403) return false;
  return (
    header(error, "retry-after") !== "" ||
    header(error, "x-ratelimit-remaining") === "0" ||
    RATE_LIMIT_MESSAGE.test(String(error.message ?? ""))
  );
}

function isPrimaryRateLimit(error) {
  return (
    header(error, "x-ratelimit-remaining") === "0" &&
    !SECONDARY_LIMIT_MESSAGE.test(String(error.message ?? ""))
  );
}

function formatReset(resetSec) {
  return resetSec === undefined ? "" : `; resets at ${new Date(resetSec * 1000).toISOString()}`;
}

const seconds = (ms) => Math.ceil(ms / 1000);

function planServerRetry({ error, tried, job, now }) {
  if (tried.server >= BACKOFF_MS.length) return { problem: "" };
  const asked = retryAfterMs(error, now);
  if (asked > MAX_WAIT_MS) {
    return {
      problem: `; Retry-After ${seconds(asked)} s exceeds the ${MAX_WAIT_MS / 1000} s cap`,
    };
  }
  const wait = asked ?? BACKOFF_MS[tried.server];
  if (tried.serverWaited + wait > READ_WAIT_BUDGET_MS) {
    return { problem: `; the next wait would pass ${READ_WAIT_BUDGET_MS / 1000} s` };
  }
  if (job.serverWaited + wait > SERVER_JOB_WAIT_BUDGET_MS) {
    return {
      problem: `; the job's ${SERVER_JOB_WAIT_BUDGET_MS / 1000} s retry wait budget is spent`,
    };
  }
  if (job.waited + wait > JOB_WAIT_BUDGET_MS) {
    return { problem: `; the job's ${JOB_WAIT_BUDGET_MS / 1000} s wait budget is spent` };
  }
  tried.server++;
  tried.serverWaited += wait;
  job.serverWaited += wait;
  return { wait, next: `retry ${tried.server} of ${BACKOFF_MS.length} in ${seconds(wait)} s` };
}

function overBudget(wait, job, reset) {
  const left = JOB_WAIT_BUDGET_MS - job.waited;
  if (wait <= left) return undefined;
  const budget = `the ${JOB_WAIT_BUDGET_MS / 1000} s wait budget`;
  const scope = job.waited === 0 ? budget : `the ${Math.floor(left / 1000)} s left of ${budget}`;
  return `; rate-limit wait ${seconds(wait)} s exceeds ${scope}${formatReset(reset)}`;
}

function untilResetMs(reset, now) {
  if (reset === undefined) return SECONDARY_BACKOFF_MS[0];
  return Math.max(1, reset - Math.floor(now() / 1000)) * 1000;
}

function planPrimaryLimitRetry({ error, tried, job, now }) {
  const reset = rateLimitResetSec(error);
  if (tried.primary >= 1) {
    return { problem: `; still rate limited after waiting${formatReset(reset)}` };
  }
  const wait = retryAfterMs(error, now) ?? untilResetMs(reset, now);
  const problem = overBudget(wait, job, reset);
  if (problem !== undefined) return { problem };
  tried.primary++;
  const until = reset === undefined ? "" : ` (${new Date(reset * 1000).toISOString()})`;
  return {
    wait,
    next: `waiting ${seconds(wait)} s for primary rate limit reset${until} before retrying`,
  };
}

function planSecondaryLimitRetry({ error, tried, job, now }) {
  const reset = rateLimitResetSec(error);
  if (tried.secondary >= SECONDARY_BACKOFF_MS.length) return { problem: formatReset(reset) };
  const wait = retryAfterMs(error, now) ?? SECONDARY_BACKOFF_MS[tried.secondary];
  const problem = overBudget(wait, job, reset);
  if (problem !== undefined) return { problem };
  tried.secondary++;
  return {
    wait,
    next: `secondary rate limit retry ${tried.secondary} of ${SECONDARY_BACKOFF_MS.length} in ${seconds(wait)} s`,
  };
}

function planRetry(status, state) {
  if (RETRY_STATUSES.has(status)) return planServerRetry(state);
  if (!isRateLimit(state.error, status)) return { problem: "" };
  return isPrimaryRateLimit(state.error)
    ? planPrimaryLimitRetry(state)
    : planSecondaryLimitRetry(state);
}

function createRetry({ sleep = realSleep, log = () => {}, now = () => Date.now() } = {}) {
  const job = { serverWaited: 0, waited: 0 };
  return async function withRetry(read, describe) {
    const tried = { server: 0, serverWaited: 0, primary: 0, secondary: 0 };
    for (let attempt = 1; ; attempt++) {
      try {
        return await read();
      } catch (error) {
        const status = error.status ?? error.response?.status;
        const { problem, wait, next } = planRetry(status, { error, tried, job, now });
        if (problem !== undefined) {
          const tries = `${attempt} attempt${attempt === 1 ? "" : "s"}`;
          throw new ReadError(`${describe}: ${error.message} (${tries}${problem})`, {
            cause: error,
          });
        }
        job.waited += wait;
        log(`${describe}: HTTP ${status} ${error.message}; ${next}`);
        await sleep(wait);
      }
    }
  };
}

module.exports = { createRetry, ReadError };
