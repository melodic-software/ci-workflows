/**
 * Thin GitHub REST I/O subcommand (`await-codex-fallback`) for `run-factory-core`.
 * Polls PR issue comments, posts idempotent `@codex` review requests when needed,
 * and writes the final comment list to `commentsFile` for `reduce-pr-verdicts`.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";

import {
  CODEX_BOT_USER_ID,
  CODEX_BOT_USER_LOGIN,
  DEFAULT_MAX_WAIT_MS,
  DEFAULT_POLL_INTERVAL_MS,
  evaluateCodexFallbackWaitStep,
  parseNextLink,
} from "../../../../packages/factory-core/src/index.mjs";
import { readPayload } from "./shared.mjs";

const MAX_COMMENT_PAGES = 50;
const MAX_REQUESTS_PER_POLL = 2;

/** @param {string} commentsFile @param {readonly unknown[]} comments */
function writeCommentsFile(commentsFile, comments) {
  if (commentsFile === "") return;
  mkdirSync(path.dirname(commentsFile), { recursive: true });
  writeFileSync(commentsFile, JSON.stringify(comments), "utf8");
}

/** @param {string} baseUrl @param {string} nextUrl */
function isSameOrigin(baseUrl, nextUrl) {
  try {
    return new URL(baseUrl).origin === new URL(nextUrl).origin;
  } catch {
    return false;
  }
}

/** @param {string} token @param {boolean} [jsonBody] */
function githubHeaders(token, jsonBody = false) {
  return {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "X-GitHub-Api-Version": "2022-11-28",
    ...(jsonBody ? { "Content-Type": "application/json" } : {}),
  };
}

/** @param {Record<string, any>} raw */
function normalizeComment(raw) {
  return {
    id: raw?.id,
    body: typeof raw?.body === "string" ? raw.body : "",
    created_at: typeof raw?.created_at === "string" ? raw.created_at : "",
    updated_at: typeof raw?.updated_at === "string" ? raw.updated_at : "",
    user: {
      id: raw?.user?.id,
      login: typeof raw?.user?.login === "string" ? raw.user.login : "",
      type: typeof raw?.user?.type === "string" ? raw.user.type : "",
    },
  };
}

/** @param {{ readonly fetchImpl: typeof fetch; readonly apiBaseUrl: string; readonly owner: string; readonly repo: string; readonly prNumber: number; readonly token: string }} params */
async function fetchPrComments({
  fetchImpl,
  apiBaseUrl,
  owner,
  repo,
  prNumber,
  token,
}) {
  const items = [];
  /** @type {string | null} */
  let url = `${apiBaseUrl}/repos/${owner}/${repo}/issues/${prNumber}/comments?per_page=100`;

  for (let page = 0; page < MAX_COMMENT_PAGES && url !== null; page += 1) {
    let response;
    try {
      response = await fetchImpl(url, {
        method: "GET",
        headers: githubHeaders(token),
      });
    } catch (error) {
      return {
        ok: false,
        status: 0,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    if (!response.ok) {
      return {
        ok: false,
        status: response.status,
        error: `HTTP ${response.status}`,
      };
    }
    const data = await response.json();
    if (!Array.isArray(data)) {
      return {
        ok: false,
        status: response.status,
        error: "PR comments response was not an array",
      };
    }
    for (const raw of data) items.push(normalizeComment(raw));
    const nextUrl = parseNextLink(response.headers?.get?.("link"));
    url = nextUrl && isSameOrigin(apiBaseUrl, nextUrl) ? nextUrl : null;
  }

  return { ok: true, status: 200, comments: items };
}

/** @param {{ readonly fetchImpl: typeof fetch; readonly apiBaseUrl: string; readonly owner: string; readonly repo: string; readonly prNumber: number; readonly token: string; readonly body: string }} params */
async function postPrComment({
  fetchImpl,
  apiBaseUrl,
  owner,
  repo,
  prNumber,
  token,
  body,
}) {
  const url = `${apiBaseUrl}/repos/${owner}/${repo}/issues/${prNumber}/comments`;
  try {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: githubHeaders(token, true),
      body: JSON.stringify({ body }),
    });
    return response.ok
      ? { ok: true, status: response.status, error: "" }
      : {
          ok: false,
          status: response.status,
          error: `HTTP ${response.status}`,
        };
  } catch (error) {
    return {
      ok: false,
      status: 0,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** @param {unknown} value */
function optionalFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

/** @param {string} waitReason @param {number} polls @param {number} requestsPosted @param {number} commentsCount */
function formatWaitResult(waitReason, polls, requestsPosted, commentsCount) {
  return {
    outputs: {
      "result-json": JSON.stringify({
        waitReason,
        polls,
        requestsPosted,
        commentsCount,
      }),
      "wait-reason": waitReason,
      polls: String(polls),
      "requests-posted": String(requestsPosted),
    },
    summaryMarkdown: "",
  };
}

/** @param {Record<string, any>} ctx */
export async function handleAwaitCodexFallback(ctx) {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const fetchImpl =
    typeof ctx.fetchImpl === "function" ? ctx.fetchImpl : globalThis.fetch;
  const sleep =
    typeof ctx.sleep === "function"
      ? ctx.sleep
      : (/** @type {number} */ ms) =>
          new Promise((resolve) => setTimeout(resolve, ms));
  const now = typeof ctx.now === "function" ? ctx.now : () => Date.now();
  const warn =
    typeof ctx.warn === "function"
      ? ctx.warn
      : (/** @type {string} */ msg) => {
          process.stderr.write(`::warning::${msg}\n`);
        };

  const repository = String(
    payload.repository || process.env.GITHUB_REPOSITORY || "",
  ).trim();
  const prNumber = Number(payload.prNumber ?? 0);
  const headSha = String(payload.headSha ?? "").trim();
  const needCodeReview = Boolean(payload.needCodeReview);
  const needSecurityReview = Boolean(payload.needSecurityReview);
  const codexProviderDisabled = Boolean(payload.codexProviderDisabled);
  const commentsFile =
    typeof payload.commentsFile === "string" ? payload.commentsFile.trim() : "";
  const apiBaseUrl = String(
    payload.apiBaseUrl ||
      process.env.GITHUB_API_URL ||
      "https://api.github.com",
  ).replace(/\/+$/u, "");
  const token = String(
    ctx.token ?? process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN ?? "",
  ).trim();

  const maxWaitMs = optionalFiniteNumber(payload.maxWaitMs);
  const pollIntervalMs = optionalFiniteNumber(payload.pollIntervalMs);
  const initialOpenGraceMs = optionalFiniteNumber(payload.initialOpenGraceMs);
  const requestAckGraceMs = optionalFiniteNumber(payload.requestAckGraceMs);
  const expectedBotUserId =
    optionalFiniteNumber(payload.expectedBotUserId) ??
    optionalFiniteNumber(payload.expectedCodexBotId) ??
    CODEX_BOT_USER_ID;
  const expectedBotLogin =
    typeof payload.expectedBotLogin === "string" &&
    payload.expectedBotLogin !== ""
      ? payload.expectedBotLogin
      : typeof payload.expectedCodexBotLogin === "string" &&
          payload.expectedCodexBotLogin !== ""
        ? payload.expectedCodexBotLogin
        : CODEX_BOT_USER_LOGIN;

  const repoMatch = /^([^/\s]+)\/([^/\s]+)$/u.exec(repository);
  if (
    !repoMatch ||
    !Number.isInteger(prNumber) ||
    prNumber <= 0 ||
    token === ""
  ) {
    warn(
      `Skipping PR comment fetch/wait (repository='${repository}', prNumber=${String(prNumber)}, hasToken=${String(token !== "")})`,
    );
    writeCommentsFile(commentsFile, []);
    const reason = codexProviderDisabled
      ? "codex-provider-disabled"
      : !needCodeReview && !needSecurityReview
        ? "no-codex-fallback-needed"
        : "missing-github-context";
    return formatWaitResult(reason, 0, 0, 0);
  }

  const owner = /** @type {string} */ (repoMatch[1]);
  const repo = /** @type {string} */ (repoMatch[2]);
  const startedAtMs = now();
  const effectiveMaxWaitMs =
    maxWaitMs !== undefined && maxWaitMs >= 0 ? maxWaitMs : DEFAULT_MAX_WAIT_MS;
  const effectivePollIntervalMs =
    pollIntervalMs !== undefined && pollIntervalMs > 0
      ? pollIntervalMs
      : DEFAULT_POLL_INTERVAL_MS;

  /** @type {Array<ReturnType<typeof normalizeComment>>} */
  let comments = [];
  /** @type {string[]} */
  const localRequestBodies = [];
  /** @type {number | null} */
  let requestPostedAtMs = null;
  let polls = 0;
  let requestsPosted = 0;
  let waitReason = "no-codex-fallback-needed";
  let done = false;

  while (!done) {
    polls += 1;
    const fetched = await fetchPrComments({
      fetchImpl,
      apiBaseUrl,
      owner,
      repo,
      prNumber,
      token,
    });
    if (!fetched.ok) {
      warn(`Could not list PR comments: ${fetched.error}`);
      if (codexProviderDisabled) {
        waitReason = "codex-provider-disabled";
        break;
      }
      if (!needCodeReview && !needSecurityReview) {
        waitReason = "no-codex-fallback-needed";
        break;
      }
      if (
        fetched.status === 401 ||
        fetched.status === 403 ||
        fetched.status === 404
      ) {
        waitReason = "comments-fetch-failed";
        break;
      }
      const elapsedMs = Math.max(0, now() - startedAtMs);
      if (elapsedMs >= effectiveMaxWaitMs) {
        waitReason = "max-wait-exceeded";
        break;
      }
      const delayMs = Math.min(
        effectivePollIntervalMs,
        Math.max(0, effectiveMaxWaitMs - elapsedMs),
      );
      if (delayMs > 0) await sleep(delayMs);
      continue;
    }

    comments = fetched.comments ?? [];

    if (codexProviderDisabled) {
      waitReason = "codex-provider-disabled";
      break;
    }

    for (let step = 0; step <= MAX_REQUESTS_PER_POLL; step += 1) {
      const elapsedMs = Math.max(0, now() - startedAtMs);
      const syntheticLocal = localRequestBodies
        .filter((body) => !comments.some((c) => c.body.includes(body)))
        .map((body) => ({
          id: -1,
          body,
          created_at: "",
          updated_at: "",
          user: { id: 0, login: "", type: "" },
        }));
      const decision = evaluateCodexFallbackWaitStep({
        headSha,
        comments: [...comments, ...syntheticLocal],
        needCodeReview,
        needSecurityReview,
        elapsedMs,
        requestPostedAtMs,
        ...(maxWaitMs !== undefined ? { maxWaitMs } : {}),
        ...(pollIntervalMs !== undefined ? { pollIntervalMs } : {}),
        ...(initialOpenGraceMs !== undefined ? { initialOpenGraceMs } : {}),
        ...(requestAckGraceMs !== undefined ? { requestAckGraceMs } : {}),
        expectedBotUserId,
        expectedBotLogin,
      });

      if (decision.action === "done") {
        waitReason = decision.reason;
        done = true;
        break;
      }

      if (decision.action === "request") {
        const posted = await postPrComment({
          fetchImpl,
          apiBaseUrl,
          owner,
          repo,
          prNumber,
          token,
          body: decision.commentBody,
        });
        requestPostedAtMs = elapsedMs;
        localRequestBodies.push(decision.commentBody);
        if (posted.ok) {
          requestsPosted += 1;
        } else {
          warn(
            `Could not post Codex fallback request comment (${decision.stages.join(",")}): ${posted.error}`,
          );
        }
        continue;
      }

      if (decision.delayMs > 0) await sleep(decision.delayMs);
      break;
    }
  }

  writeCommentsFile(commentsFile, comments);
  return formatWaitResult(waitReason, polls, requestsPosted, comments.length);
}
