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
  type PullRequestReadParams,
  postPrComment,
} from "./codex-fallback-http.ts";
import { recordCodexSecurityFinding } from "./codex-security-finding.ts";
import { nonEmptyString, readPayload, readTrimmedString, writeTextFile } from "./payload.ts";
import { optionalFiniteNumber } from "./telemetry-helpers.ts";

const MAX_REQUESTS_PER_POLL = 2;
const LATER_THAN_ANY_BASE_CHANGE = "9999-12-31T23:59:59Z";

function writeCommentsFile(commentsFile: string, comments: readonly unknown[]): void {
  if (commentsFile !== "") writeTextFile(commentsFile, JSON.stringify(comments));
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

type Payload = Readonly<Record<string, unknown>>;

function readExpectedBot(payload: Payload) {
  return {
    expectedBotUserId:
      optionalFiniteNumber(payload.expectedBotUserId) ??
      optionalFiniteNumber(payload.expectedCodexBotId) ??
      CODEX_BOT_USER_ID,
    expectedBotLogin:
      nonEmptyString(payload.expectedBotLogin) ??
      nonEmptyString(payload.expectedCodexBotLogin) ??
      CODEX_BOT_USER_LOGIN,
  };
}

function readWaitTimes(payload: Payload) {
  const maxWaitMs = optionalFiniteNumber(payload.maxWaitMs) ?? -1;
  const pollIntervalMs = optionalFiniteNumber(payload.pollIntervalMs) ?? 0;
  return {
    maxWaitMs: maxWaitMs >= 0 ? maxWaitMs : DEFAULT_MAX_WAIT_MS,
    pollIntervalMs: pollIntervalMs > 0 ? pollIntervalMs : DEFAULT_POLL_INTERVAL_MS,
    initialOpenGraceMs: optionalFiniteNumber(payload.initialOpenGraceMs),
    requestAckGraceMs: optionalFiniteNumber(payload.requestAckGraceMs),
  };
}

function readGithubContext(ctx: CommandExecutionContext, payload: Payload) {
  const { GITHUB_REPOSITORY, GITHUB_API_URL, GH_TOKEN, GITHUB_TOKEN } = process.env;
  const repository = String(payload.repository || GITHUB_REPOSITORY || "").trim();
  const apiBaseUrl = String(payload.apiBaseUrl || GITHUB_API_URL || "https://api.github.com");
  return {
    repository,
    prNumber: Number(payload.prNumber ?? 0),
    apiBaseUrl: apiBaseUrl.replace(/\/+$/u, ""),
    token: String(ctx.token ?? GH_TOKEN ?? GITHUB_TOKEN ?? "").trim(),
  };
}

function readNeeds(payload: Payload) {
  const isProviderDisabled = payload.openaiProviderDisabled ?? payload.codexProviderDisabled;
  return {
    needCodeReview: Boolean(payload.needCodeReview),
    needSecurityReview: Boolean(payload.needSecurityReview),
    openaiProviderDisabled: Boolean(isProviderDisabled),
  };
}

function findReasonNotToWait(needs: ReturnType<typeof readNeeds>): string | undefined {
  if (needs.openaiProviderDisabled) return "openai-provider-disabled";
  return needs.needCodeReview || needs.needSecurityReview ? undefined : "no-codex-fallback-needed";
}

interface CodexWaitRequest {
  readonly read: PullRequestReadParams;
  readonly payloadFile: string | undefined;
  readonly headSha: string;
  readonly needs: ReturnType<typeof readNeeds>;
  readonly times: ReturnType<typeof readWaitTimes>;
  readonly bot: ReturnType<typeof readExpectedBot>;
  readonly canAskAgain: boolean;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly warn: (message: string) => void;
}

class CodexWait {
  readonly request: CodexWaitRequest;
  comments: readonly NormalizedComment[] = [];
  polls = 0;
  requestsPosted = 0;
  readonly #requestBodies: string[] = [];
  #requestPostedAtMs: number | null = null;
  #baseChangedAt: string | null | undefined;
  readonly #startedAtMs: number;

  constructor(request: CodexWaitRequest) {
    this.request = request;
    this.#startedAtMs = request.now();
  }

  async untilDone(): Promise<string> {
    let reason: string | undefined;
    while (reason === undefined) reason = await this.#poll();
    return reason;
  }

  async #poll(): Promise<string | undefined> {
    const { read, needs, payloadFile, warn } = this.request;
    this.polls += 1;
    const fetched = await fetchPrComments(read);
    if (!fetched.ok) {
      warn(`Could not list PR comments: ${fetched.error}`);
      return this.#waitAfterFailure(fetched.status);
    }
    this.comments = fetched.comments;
    if (this.#baseChangedAt === undefined) {
      this.#baseChangedAt = await readBaseChangedAt(read, payloadFile, warn);
    }
    if (needs.openaiProviderDisabled) return "openai-provider-disabled";
    return this.#takeSteps();
  }

  async #waitAfterFailure(status: number): Promise<string | undefined> {
    const { needs, times, sleep } = this.request;
    const reason = findReasonNotToWait(needs);
    if (reason !== undefined) return reason;
    if ([401, 403, 404].includes(status)) return "comments-fetch-failed";
    const remainingMs = times.maxWaitMs - this.#elapsedMs();
    if (remainingMs <= 0) return "max-wait-exceeded";
    await sleep(Math.min(times.pollIntervalMs, remainingMs));
    return undefined;
  }

  async #takeSteps(): Promise<string | undefined> {
    for (let step = 0; step <= MAX_REQUESTS_PER_POLL; step += 1) {
      const elapsedMs = this.#elapsedMs();
      const decision = this.#decide(elapsedMs);
      if (decision.action === "done") return decision.reason;
      if (decision.action !== "request" || !decision.commentBody) {
        if (decision.action === "wait" && decision.delayMs > 0) {
          await this.request.sleep(decision.delayMs);
        }
        return undefined;
      }
      this.#requestPostedAtMs = elapsedMs;
      await this.#postRequest(decision.commentBody, decision.stages);
    }
    return undefined;
  }

  #decide(elapsedMs: number) {
    const { needs, times, bot, headSha, canAskAgain } = this.request;
    const ownRequests = this.#requestBodies.map((body) => ({
      id: -1,
      body,
      created_at: "",
      updated_at: LATER_THAN_ANY_BASE_CHANGE,
      user: { id: 0, login: CODEX_REQUEST_AUTHOR_LOGIN, type: "Bot" },
    }));
    return evaluateCodexFallbackWaitStep({
      headSha,
      comments: [...this.comments, ...ownRequests],
      needCodeReview: needs.needCodeReview,
      needSecurityReview: needs.needSecurityReview,
      elapsedMs,
      requestPostedAtMs: this.#requestPostedAtMs,
      ...times,
      ...bot,
      baseChangedAt: canAskAgain ? (this.#baseChangedAt ?? undefined) : undefined,
    });
  }

  async #postRequest(body: string, stages: readonly string[]): Promise<void> {
    const posted = await postPrComment({ ...this.request.read, body });
    this.#requestBodies.push(body);
    if (posted.ok) {
      this.requestsPosted += 1;
    } else {
      this.request.warn(
        `Could not post Codex fallback request comment (${stages.join(",")}): ${posted.error}`,
      );
    }
  }

  #elapsedMs(): number {
    return Math.max(0, this.request.now() - this.#startedAtMs);
  }
}

export async function handleAwaitCodexFallback(
  ctx: CommandExecutionContext,
): Promise<CommandResult> {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const { payloadFile, fetchImpl = globalThis.fetch, now = Date.now } = ctx;
  const sleep =
    ctx.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const warn = ctx.warn ?? ((msg: string) => void process.stderr.write(`::warning::${msg}\n`));

  const { repository, prNumber, apiBaseUrl, token } = readGithubContext(ctx, payload);
  const headSha = String(payload.headSha ?? "").trim();
  const needs = readNeeds(payload);
  const commentsFile = readTrimmedString(payload.commentsFile);
  const bot = readExpectedBot(payload);

  const [, owner = "", repo = ""] = /^([^/\s]+)\/([^/\s]+)$/u.exec(repository) ?? [];
  if (owner === "" || !Number.isInteger(prNumber) || prNumber <= 0 || token === "") {
    warn(
      `Skipping PR comment fetch/wait (repository='${repository}', prNumber=${String(prNumber)}, hasToken=${String(token !== "")})`,
    );
    writeCommentsFile(commentsFile, []);
    return formatWaitResult(findReasonNotToWait(needs) ?? "missing-github-context", 0, 0, 0);
  }

  const read = { fetchImpl, apiBaseUrl, owner, repo, prNumber, token };
  const wait = new CodexWait({
    read,
    payloadFile,
    headSha,
    needs,
    times: readWaitTimes(payload),
    bot,
    canAskAgain: Boolean(payload.isSameRepo),
    now,
    sleep,
    warn,
  });
  const waitReason = await wait.untilDone();
  if (payload.runSecurityReview && (payload.securitySensitive ?? true)) {
    const unread = await recordCodexSecurityFinding({ read, payloadFile, headSha, ...bot });
    if (unread !== "") warn(`Could not read review comments: ${unread}`);
  }

  if (wait.polls > 1) {
    await readBaseChangedAt(read, payloadFile, warn);
  }
  writeCommentsFile(commentsFile, wait.comments);
  return formatWaitResult(waitReason, wait.polls, wait.requestsPosted, wait.comments.length);
}
