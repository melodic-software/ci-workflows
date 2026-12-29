"use strict";

const fs = require("node:fs");
const path = require("node:path");

const VALUE = {
  limit: /^\d+$/u,
  remaining: /^\d+$/u,
  used: /^\d+$/u,
  reset: /^\d+$/u,
  resource: /^[a-z_]+$/u,
};

const REST_PATH_WORDS = new Set(
  "api v3 repos orgs users user installation app graphql pulls issues comments reviews requested_reviewers git refs ref heads tags trees blobs commits compare merges merge check-runs check-suites statuses status labels assignees milestones events timeline actions runs jobs attempts artifacts logs rerun rerun-failed-jobs workflows dispatches variables secrets contents branches protection rules rulesets collaborators permission teams members hooks deployments environments releases search code reactions files rate_limit annotations repositories installations access_tokens pending_deployments cancel update-branch dismissals readme matching-refs languages notifications".split(
    " ",
  ),
);
const ROUTE_ROOTS = new Set(["api", "v3", "graphql"]);
const PLACEHOLDERS = new Set(["{n}", "{sha}", "{repo}", "{x}"]);
const routeOk = (route) =>
  typeof route === "string" &&
  route.length <= 80 &&
  (route === "graphql" ||
    route === "other" ||
    route.split("/").every((seg) => REST_PATH_WORDS.has(seg) || PLACEHOLDERS.has(seg)));

const ROUTE_TAIL = /^(contents|ref|refs|matching-refs|readme|compare|trees)$/u;
const ROUTE_NAME =
  /^(labels|branches|tags|users|orgs|teams|members|collaborators|assignees|environments|secrets|variables|workflows|commits|blobs|statuses|releases)$/u;
function maskId(segment) {
  if (/^[0-9]+$/u.test(segment)) return "{n}";
  return /^[0-9a-f]{7,}$/iu.test(segment) ? "{sha}" : "{x}";
}

function maskSegments(segments) {
  const isRepoRoute = segments[0] === "repos" && segments.length >= 3;
  const route = isRepoRoute ? ["repos", "{repo}"] : [];
  let isTail = false;
  let isName = false;
  for (const segment of segments.slice(isRepoRoute ? 3 : 0)) {
    const masked = maskId(segment);
    const isWord =
      !isTail &&
      !isName &&
      masked === "{x}" &&
      REST_PATH_WORDS.has(segment) &&
      !ROUTE_ROOTS.has(segment);
    route.push(isWord ? segment : masked);
    isTail ||= isWord && ROUTE_TAIL.test(segment);
    isName = isWord && ROUTE_NAME.test(segment);
  }
  return route.join("/");
}

function isGitHubUrl(text) {
  const [, host, pathname] = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)([^?#]*)/iu.exec(text) ?? [];
  return (
    host === undefined || /^(api|uploads)\.github\.com$/iu.test(host) || /^\/api\//u.test(pathname)
  );
}

function routeOf(url) {
  const text = String(url?.url ?? url ?? "");
  if (!isGitHubUrl(text)) return "other";
  const route = text
    .replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/iu, "")
    .replace(/[?#][\s\S]*$/u, "")
    .replace(/^\/+/u, "")
    .replace(/^api\/(v3\/)?/u, "")
    .replace(/\/+$/u, "");
  if (route === "graphql") return "graphql";
  if (route === "") return "other";
  const masked = maskSegments(route.split("/"));
  return masked.length > 80 ? "other" : masked;
}

function readingLine(status, headers, route = "other") {
  const values = Object.entries(VALUE).map(([key, re]) => {
    const value = String(headers?.[`x-ratelimit-${key}`] ?? "");
    return re.test(value) ? value : "na";
  });
  return `${status} ${values.join(" ")} ${routeOk(route) ? route : "other"}\n`;
}

function recordReading({ token, dir = process.env.RUNNER_TEMP, status, headers, route }) {
  if (!dir || !/^[a-z][a-z0-9-]{0,39}$/u.test(token ?? "")) return;
  try {
    fs.mkdirSync(path.join(dir, "api-budget"), { recursive: true });
    fs.appendFileSync(path.join(dir, "api-budget", token), readingLine(status, headers, route));
  } catch {}
}

function watch(github, token) {
  github.hook.after("request", (response) =>
    recordReading({
      token,
      status: response.status,
      headers: response.headers,
      route: routeOf(response.url),
    }),
  );
  github.hook.error("request", (error) => {
    if (error?.response)
      recordReading({
        token,
        status: error.status ?? error.response.status,
        headers: error.response.headers,
        route: routeOf(error.response.url ?? error.request?.url),
      });
    throw error;
  });
}

module.exports = {
  PLACEHOLDERS,
  REST_PATH_WORDS,
  readingLine,
  recordReading,
  routeOf,
  routeOk,
  watch,
};
