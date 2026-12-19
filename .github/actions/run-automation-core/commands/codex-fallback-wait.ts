/**
 * GitHub REST I/O subcommand (`await-codex-fallback`) for `run-automation-core`.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";

import {
  CODEX_BOT_USER_ID,
  CODEX_BOT_USER_LOGIN,
  CODEX_REQUEST_AUTHOR_LOGIN,
  DEFAULT_MAX_WAIT_MS,
  DEFAULT_POLL_INTERVAL_MS,
  evaluateCodexFallbackWaitStep,
} from "#automation-core";
import type { CommandExecutionContext, CommandResult } from "./batch.ts";
import { readBaseChangedAt } from "./codex-base-change.ts";
import {
  fetchPrComments,
  type NormalizedComment,
  postPrComment,
} from "./codex-fallback-http.ts";
import { recordCodexSecurityFinding } from "./codex-security-finding.ts";
import { readPayload } from "./payload.ts";

const MAX_REQUESTS_PER_POLL = 2;
const LATER_THAN_ANY_BASE_CHANGE = "9999-12-31T23:59:59Z";

function writeCommentsFile(
  commentsFile: string,
  comments: readonly unknown[],
): void {
  if (commentsFile === "") return;
  mkdirSync(path.dirname(commentsFile), { recursive: true });
  writeFileSync(commentsFile, JSON.stringify(comments), "utf8");
}

function optionalFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function formatWaitResult(
  waitReason: string,
  polls: number,
  requestsPosted: number,
  commentsCount: number,
): CommandResult {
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

export async function handleAwaitCodexFallback(
  ctx: CommandExecutionContext,
): Promise<CommandResult> {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const fetchImpl =
    typeof ctx.fetchImpl === "function" ? ctx.fetchImpl : globalThis.fetch;
  const sleep =
    typeof ctx.sleep === "function"
      ? ctx.sleep
      : (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  const now = typeof ctx.now === "function" ? ctx.now : () => Date.now();
  const warn =
    typeof ctx.warn === "function"
      ? ctx.warn
      : (msg: string) => {
          process.stderr.write(`::warning::${msg}\n`);
        };

  const repository = String(
    payload.repository || process.env.GITHUB_REPOSITORY || "",
  ).trim();
  const prNumber = Number(payload.prNumber ?? 0);
  const headSha = String(payload.headSha ?? "").trim();
  const needCodeReview = Boolean(payload.needCodeReview);
  const needSecurityReview = Boolean(payload.needSecurityReview);
  const openaiProviderDisabled = Boolean(
    payload.openaiProviderDisabled ?? payload.codexProviderDisabled,
  );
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
    const reason = openaiProviderDisabled
      ? "openai-provider-disabled"
      : !needCodeReview && !needSecurityReview
        ? "no-codex-fallback-needed"
        : "missing-github-context";
    return formatWaitResult(reason, 0, 0, 0);
  }

  const owner = repoMatch[1] ?? "";
  const repo = repoMatch[2] ?? "";
  const readParams = { fetchImpl, apiBaseUrl, owner, repo, prNumber, token };
  const startedAtMs = now();
  const effectiveMaxWaitMs =
    maxWaitMs !== undefined && maxWaitMs >= 0 ? maxWaitMs : DEFAULT_MAX_WAIT_MS;
  const effectivePollIntervalMs =
    pollIntervalMs !== undefined && pollIntervalMs > 0
      ? pollIntervalMs
      : DEFAULT_POLL_INTERVAL_MS;

  let comments: NormalizedComment[] = [];
  const localRequestBodies: string[] = [];
  const canAskAgain = Boolean(payload.isSameRepo);
  let baseChangedAt: string | null | undefined;
  let requestPostedAtMs: number | null = null;
  let polls = 0;
  let requestsPosted = 0;
  let waitReason = "no-codex-fallback-needed";
  let done = false;

  while (!done) {
    polls += 1;
    const fetched = await fetchPrComments(readParams);
    if (!fetched.ok) {
      warn(`Could not list PR comments: ${fetched.error}`);
      if (openaiProviderDisabled) {
        waitReason = "openai-provider-disabled";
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

    comments = fetched.comments;
    if (baseChangedAt === undefined) {
      baseChangedAt = await readBaseChangedAt(
        readParams,
        ctx.payloadFile,
        warn,
      );
    }

    if (openaiProviderDisabled) {
      waitReason = "openai-provider-disabled";
      break;
    }

    for (let step = 0; step <= MAX_REQUESTS_PER_POLL; step += 1) {
      const elapsedMs = Math.max(0, now() - startedAtMs);
      const syntheticLocal = localRequestBodies.map((body) => ({
        id: -1,
        body,
        created_at: "",
        updated_at: LATER_THAN_ANY_BASE_CHANGE,
        user: { id: 0, login: CODEX_REQUEST_AUTHOR_LOGIN, type: "Bot" },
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
        baseChangedAt: canAskAgain ? (baseChangedAt ?? undefined) : undefined,
      });

      if (decision.action === "done") {
        waitReason = decision.reason ?? "done";
        done = true;
        break;
      }

      if (decision.action === "request" && decision.commentBody) {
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
            `Could not post Codex fallback request comment (${(decision.stages ?? []).join(",")}): ${posted.error}`,
          );
        }
        continue;
      }

      if (decision.action === "wait" && decision.delayMs > 0) {
        await sleep(decision.delayMs);
      }
      break;
    }
  }
  if (payload.runSecurityReview && (payload.securitySensitive ?? true)) {
    const unread = await recordCodexSecurityFinding({
      read: readParams,
      payloadFile: ctx.payloadFile,
      headSha,
      expectedBotUserId,
      expectedBotLogin,
    });
    if (unread !== "") warn(`Could not read review comments: ${unread}`);
  }

  if (polls > 1) {
    await readBaseChangedAt(readParams, ctx.payloadFile, warn);
  }
  writeCommentsFile(commentsFile, comments);
  return formatWaitResult(waitReason, polls, requestsPosted, comments.length);
}
