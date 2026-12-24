"use strict";

const FIXED_NOW_MS = Date.parse("2026-11-19T19:44:08.000Z");
const fixedNow = () => FIXED_NOW_MS;

function httpError(status, message, headers = {}) {
  return Object.assign(new Error(message), {
    status,
    response: { status, headers },
  });
}

const primaryRateLimit = (resetInSeconds) =>
  httpError(403, "API rate limit exceeded for installation", {
    "x-ratelimit-remaining": "0",
    "x-ratelimit-reset": String(FIXED_NOW_MS / 1000 + resetInSeconds),
  });

module.exports = { fixedNow, httpError, primaryRateLimit };
