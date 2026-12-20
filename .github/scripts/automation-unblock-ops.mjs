import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { upsertIssueComment } from "#automation-core/code-hosting";
import { stripBiDiControlChars } from "../../packages/automation-core/src/shared/presentation/sanitizer.ts";
import { redactSensitiveTokens } from "../../packages/automation-core/src/shared/runtime/token-redaction.ts";
import {
  loadTrustedList,
  trustedListPath,
} from "../actions/check-trusted-trigger/trusted-actors.mjs";
import { isTrustedBotComment } from "./automation-work-markers.mjs";

const REPLY_MUTATION = `mutation($threadId: ID!, $body: String!) {
  addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $threadId, body: $body }) {
    comment { id }
  }
}`;

const THREAD_QUERY = `query($threadId: ID!) {
  node(id: $threadId) {
    ... on PullRequestReviewThread {
      isResolved isOutdated resolvedBy { login }
      pullRequest {
        number headRefOid
        author { __typename ... on User { databaseId } }
        repository { nameWithOwner }
      }
      comments(first: 100) {
        totalCount
        nodes {
          body lastEditedAt
          author { __typename login }
          editor { __typename login }
          userContentEdits(first: 20) {
            totalCount
            nodes { editor { __typename login } }
          }
        }
      }
    }
  }
}`;

const RESOLVE_MUTATION = `mutation($threadId: ID!) {
  resolveReviewThread(input: { threadId: $threadId }) {
    thread { id isResolved }
  }
}`;

const PUSH_FAILURE_MARKER_RE =
  /<!--\s*automation-unblock-push-failures:\s*(\d+)\s+head=([0-9a-f]{40})\s*-->/giu;
const MARKER_HEAD_RE = /\bhead=([0-9a-f]{40})\b/iu;
const SHA_RE = /^[0-9a-f]{40}$/u;
export const MAX_PUSH_FAILURES_PER_HEAD = 2;
const FAILED_STATUSES = new Set([
  "push-failed",
  "closing-failed",
  "agent-failed",
]);
const ALLOWED_ESCALATION_LABELS = new Set(["needs-human", "needs-session"]);

export function countPushFailuresForHead(comments, headSha) {
  if (!SHA_RE.test(headSha)) return 0;
  let maxCount = 0;
  let occurrences = 0;
  for (const comment of comments || []) {
    if (!isTrustedBotComment(comment) || typeof comment.body !== "string") {
      continue;
    }
    PUSH_FAILURE_MARKER_RE.lastIndex = 0;
    for (const match of comment.body.matchAll(PUSH_FAILURE_MARKER_RE)) {
      if (String(match[2] || "").toLowerCase() !== headSha) continue;
      const parsed = Number.parseInt(match[1] || "0", 10);
      if (Number.isInteger(parsed) && parsed > maxCount) maxCount = parsed;
      occurrences += 1;
    }
  }
  return Math.max(maxCount, occurrences);
}

export function sanitizeFallback(value, maxLen) {
  const line = stripBiDiControlChars(String(value || "")).replace(
    /[\r\n]+/gu,
    " ",
  );
  return redactSensitiveTokens(line)
    .replace(/`/gu, "'")
    .replace(/@/gu, "@\u200B")
    .replace(/</gu, "&lt;")
    .trim()
    .slice(0, maxLen);
}

/** Matches the words anywhere, so "not critical" also leaves a thread to a person. */
const CRITICAL_FINDING_RE =
  /(?<![a-z0-9])(?:critical|block(?:ing|ers?)|P0)(?![a-z0-9])|[\u{1F534}\u{1F7E5}\u{1F6D1}\u{1F6A8}]/iu;
/** A rating below critical, where the reviewer bots write it: up front or on its own line. */
const LOWER_RATING_RE =
  /(?<![\s\S])[^\n]{0,20}!\[P[1-3] Badge\]|(?<![\s\S])\s{0,10}\*\*(?:important|suggestion)(?:\*\*|[:,]|\s\()|^[>*_`#\s]{0,10}severity\b[*_`:\s]{1,10}(?:important|suggestion)\b/imu;

const botLogin = (actor) =>
  actor?.__typename === "Bot"
    ? String(actor.login || "")
        .replace(/\[bot\]$/iu, "")
        .toLowerCase()
    : "";

/** Whether GitHub's complete history shows no editor but the comment's author. */
function isEditedOnlyByAuthor({
  author,
  editor,
  lastEditedAt,
  userContentEdits,
}) {
  const edits = userContentEdits?.nodes ?? [];
  const editors = edits.map((edit) => edit?.editor);
  if (editor || lastEditedAt) {
    if (edits.length === 0) return false;
    editors.push(editor);
  }
  return (
    edits.length === (userContentEdits?.totalCount ?? 0) &&
    editors.every((actor) => botLogin(actor) === botLogin(author))
  );
}

/** Threads are closed only on pull requests by a person on the trusted list. */
const mayCloseThreadsOn = ({ author }, owners) =>
  author?.__typename === "User" && owners.has(author.databaseId);

/** Why a thread stays open, judged on what GitHub returns now; empty when it may be closed. */
function reasonToLeaveOpen(
  thread,
  { repository, prNumber, headSha, reviewers, owners },
) {
  const pr = thread?.pullRequest;
  const comments = thread?.comments?.nodes ?? [];
  if (pr?.number !== prNumber || pr.repository?.nameWithOwner !== repository) {
    return "it is not on this pull request";
  }
  if (!headSha || pr.headRefOid !== headSha) {
    return "the pull request has newer commits";
  }
  if (!mayCloseThreadsOn(pr, owners)) {
    return "its pull request was not opened by a trusted owner";
  }
  if (thread.isResolved ?? true) return "it is already closed";
  if (thread.resolvedBy) return "someone closed it before";
  if (comments.length === 0 || comments.length !== thread.comments.totalCount) {
    return "not all of its comments could be read";
  }
  for (const comment of comments) {
    const login = botLogin(comment.author);
    if (!reviewers.has(login) || isTrustedBotComment(comment)) {
      return "not every comment is by a configured reviewer bot";
    }
    if (!isEditedOnlyByAuthor(comment))
      return "someone else may have edited it";
    if (CRITICAL_FINDING_RE.test(comment.body)) {
      return "it may be rated critical";
    }
  }
  if (!LOWER_RATING_RE.test(comments[0].body)) {
    return "it has no rating below critical";
  }
  return thread.isOutdated ? "" : "GitHub does not mark it outdated";
}

export async function resolveAllowlistedThreads({
  github,
  context,
  core,
  env = process.env,
}) {
  const accepted = JSON.parse(env.VALIDATED_THREADS_JSON || "[]");
  const rejectedCount =
    Number.parseInt(env.REJECTED_THREAD_COUNT || "0", 10) || 0;
  if (rejectedCount > 0) {
    core.info(
      `Rejected ${rejectedCount} untrusted, human, or invalid review thread resolution request(s).`,
    );
  }
  const { configuredReviewerBots } = JSON.parse(
    fs.readFileSync(env.UNBLOCK_CONTEXT_FILE, "utf8"),
  );
  const expected = {
    repository: `${context.repo.owner}/${context.repo.repo}`,
    prNumber: Number(env.PR_NUMBER),
    headSha: env.EXPECTED_HEAD_SHA,
    reviewers: new Set(configuredReviewerBots),
    owners: loadTrustedList(trustedListPath(env)).humans,
  };
  const resolved = [];
  let failedCount = 0;
  for (const item of accepted) {
    try {
      const { node } = await github.graphql(THREAD_QUERY, {
        threadId: item.id,
      });
      const reason = reasonToLeaveOpen(node, expected);
      if (reason) {
        core.info(`Left review thread ${item.id} open: ${reason}`);
        continue;
      }
      const res = await github.graphql(RESOLVE_MUTATION, {
        threadId: item.id,
      });
      if (res?.resolveReviewThread?.thread?.isResolved) {
        resolved.push(item);
        core.info(`Closed review thread ${item.id}`);
      } else {
        failedCount += 1;
        core.warning(`GitHub left review thread ${item.id} unresolved`);
      }
    } catch (err) {
      failedCount += 1;
      core.warning(
        `Failed to resolve thread ${item.id}: ${err.message || err}`,
      );
    }
  }
  core.setOutput("resolved-thread-count", String(resolved.length));
  core.setOutput("failed-thread-count", String(failedCount));
  core.setOutput("resolved-threads-json", JSON.stringify(resolved));
}

/** The token that resolves threads cannot write comments, so replies run in the next job. */
export async function replyToResolvedThreads({
  github,
  core,
  env = process.env,
}) {
  for (const item of JSON.parse(env.RESOLVED_THREADS_JSON || "[]")) {
    try {
      await github.graphql(REPLY_MUTATION, {
        threadId: item.id,
        body: item.reply,
      });
    } catch (err) {
      core.warning(
        `Failed to reply to thread ${item.id}: ${err.message || err}`,
      );
    }
  }
}

export async function syncStaleBaseBranch({
  github,
  context,
  core,
  env = process.env,
}) {
  const rawPlan = String(env.STALE_BASE_PLAN_JSON || "").trim();
  if (!rawPlan) {
    core.setOutput("stale-base-outcome", "skipped");
    core.setOutput("stale-base-verdict", "proceed-to-agent");
    core.setOutput("stale-base-commit-sha", "");
    core.setOutput("stale-base-message", "");
    return;
  }
  const plan = JSON.parse(rawPlan);
  if (typeof plan?.shouldMerge !== "boolean" || !plan.shouldMerge) {
    core.setOutput("stale-base-outcome", "skipped");
    core.setOutput("stale-base-verdict", "proceed-to-agent");
    core.setOutput("stale-base-commit-sha", "");
    core.setOutput("stale-base-message", "");
    return;
  }
  const { createOctokitBranchMergePort, executeStaleBaseMerge } = await import(
    "#automation-core"
  );
  const port = createOctokitBranchMergePort(github.rest.repos);
  const { result, verdict } = await executeStaleBaseMerge({
    plan,
    owner: context.repo.owner,
    repo: context.repo.repo,
    port,
  });
  core.setOutput("stale-base-outcome", result.outcome);
  core.setOutput("stale-base-verdict", verdict.action);
  core.setOutput(
    "stale-base-commit-sha",
    result.outcome === "merged" ? result.commitSha : "",
  );
  core.setOutput(
    "stale-base-message",
    result.outcome === "conflict" ? sanitizeFallback(result.message, 300) : "",
  );
  core.info(
    `Stale-base merge (${plan.sourceRef} -> ${plan.targetBranch}): outcome=${result.outcome}, verdict=${verdict.action}`,
  );
}

const STALE_BASE_VERDICT_EVAL_STATUS = Object.freeze({
  "exit-synced": "unblocked",
  "escalate-conflict": "needs-session",
  "exit-no-work": "skipped",
});

function decodeGithubContent(data) {
  if (data?.type !== "file" || typeof data.content !== "string") {
    return null;
  }
  const encoding = String(data.encoding || "base64").toLowerCase();
  if (encoding === "base64") {
    return Buffer.from(data.content.replace(/\s+/gu, ""), "base64").toString(
      "utf8",
    );
  }
  return data.content;
}

async function readRepoFileAtRef({ github, repo, filePath, ref }) {
  try {
    const { data } = await github.rest.repos.getContent({
      ...repo,
      path: filePath,
      ref,
    });
    return decodeGithubContent(data);
  } catch (error) {
    if (error?.status === 404) return null;
    throw error;
  }
}

async function listPullChangedFiles({ github, repo, prNumber }) {
  const { data } = await github.rest.pulls.listFiles({
    ...repo,
    pull_number: prNumber,
    per_page: 100,
  });
  if (!Array.isArray(data) || data.length === 0 || data.length >= 100) {
    return null;
  }
  return data
    .map((file) => String(file?.filename || "").trim())
    .filter(Boolean);
}

function setDeterministicFixOutputs(core, values) {
  core.setOutput("deterministic-fix-outcome", values.outcome);
  core.setOutput("deterministic-fix-verdict", values.verdict);
  core.setOutput("deterministic-fix-commit-sha", values.commitSha || "");
  core.setOutput("deterministic-fix-message", values.message || "");
}

async function resolveDeterministicDependabotPlan({
  github,
  repo,
  payload,
  corePkg,
}) {
  const changedFiles = await listPullChangedFiles({
    github,
    repo,
    prNumber: payload.prNumber,
  });
  if (!changedFiles) return null;

  const readHeadFile = (filePath) =>
    readRepoFileAtRef({ github, repo, filePath, ref: payload.headSha });

  if (
    changedFiles.includes("package.json") &&
    changedFiles.includes("package-lock.json")
  ) {
    const [pkgText, lockText] = await Promise.all([
      readHeadFile("package.json"),
      readHeadFile("package-lock.json"),
    ]);
    if (pkgText !== null && lockText !== null) {
      const pinPlan = corePkg.planAllowScriptsPinFix(pkgText, lockText);
      if (pinPlan) return pinPlan;
    }
  }

  if (changedFiles.some((file) => file.endsWith("/requirements.in"))) {
    const dependabotYaml = await readRepoFileAtRef({
      github,
      repo,
      filePath: ".github/dependabot.yml",
      ref: payload.baseRef,
    });
    if (dependabotYaml !== null) {
      return await corePkg.planPipGroupParityFix({
        dependabotYaml,
        changedFiles,
        readHeadFile,
      });
    }
  }
  return null;
}

function isEligibleDependabotPayload(payload) {
  return (
    String(payload?.authorLogin || "").toLowerCase() === "dependabot[bot]" &&
    !payload.isCrossRepository &&
    Number.isInteger(payload.prNumber) &&
    payload.prNumber > 0 &&
    Boolean(payload.headRef) &&
    Boolean(payload.baseRef) &&
    SHA_RE.test(String(payload.headSha || "")) &&
    (payload.failingChecks?.length ?? 0) > 0 &&
    Number(payload.unresolvedThreadCount || 0) === 0
  );
}

async function publishDeterministicFixCommit({
  github,
  repo,
  payload,
  plan,
  corePkg,
}) {
  const variables = corePkg.buildCreateCommitOnBranchVariables({
    repositoryNameWithOwner: `${repo.owner}/${repo.repo}`,
    branchName: payload.headRef,
    expectedHeadOid: payload.headSha,
    headline: plan.headline,
    body: "",
    additions: plan.updates.map((update) => ({
      path: update.path,
      contents: Buffer.from(update.contents, "utf8").toString("base64"),
    })),
    deletions: [],
  });
  const res = await github.graphql(
    corePkg.CREATE_COMMIT_ON_BRANCH_MUTATION,
    variables,
  );
  return String(res?.createCommitOnBranch?.commit?.oid || "").trim();
}

export async function applyDeterministicDependabotFix({
  github,
  context,
  core,
  env = process.env,
}) {
  const skipped = {
    outcome: "skipped",
    verdict: "proceed-to-agent",
    commitSha: "",
    message: "",
  };
  const payloadFile = String(env.EVAL_PAYLOAD_FILE || "").trim();
  if (!payloadFile || !fs.existsSync(payloadFile)) {
    setDeterministicFixOutputs(core, skipped);
    return;
  }
  const payload = JSON.parse(fs.readFileSync(payloadFile, "utf8"));
  if (!isEligibleDependabotPayload(payload)) {
    setDeterministicFixOutputs(core, skipped);
    return;
  }

  try {
    const corePkg = await import("#automation-core");
    const plan = await resolveDeterministicDependabotPlan({
      github,
      repo: context.repo,
      payload,
      corePkg,
    });
    const newOid = plan
      ? await publishDeterministicFixCommit({
          github,
          repo: context.repo,
          payload,
          plan,
          corePkg,
        })
      : "";
    if (!plan || !newOid) {
      setDeterministicFixOutputs(core, {
        outcome: "not-applicable",
        verdict: "proceed-to-agent",
      });
      return;
    }
    const shortSha = newOid.slice(0, 7);
    const message = sanitizeFallback(
      `Applied deterministic Dependabot fix (${shortSha}): ${plan.summary}; awaiting fresh CI from synchronize.`,
      300,
    );
    setDeterministicFixOutputs(core, {
      outcome: "applied",
      verdict: "exit-synced",
      commitSha: newOid,
      message,
    });
    core.info(`Deterministic Dependabot fix (${plan.kind}): ${newOid}`);
  } catch (error) {
    if (typeof core?.warning === "function") {
      core.warning(
        `Deterministic Dependabot fix skipped (falling back to agent): ${error?.message || String(error)}`,
      );
    }
    setDeterministicFixOutputs(core, {
      outcome: "not-applicable",
      verdict: "proceed-to-agent",
    });
  }
}

function normalizeResolutionField(value) {
  return String(value ?? "").trim();
}

function parseResolutionPayload(rawJson) {
  if (!rawJson) {
    return {};
  }
  const parsed = JSON.parse(rawJson);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new TypeError("RESOLUTION_JSON must be a JSON object");
  }
  return parsed;
}

/** Pure resolver for `resolve-unblock` routing outputs after stale-base sync. */
export function computeUnblockResolution({
  unblockEligible = "",
  unblockStatus = "",
  unblockShouldEscalate = "",
  mintSkipStatus = "",
  staleBaseOutcome = "",
  staleBaseVerdict = "",
  deterministicFixVerdict = "",
} = {}) {
  const mintSkipped =
    normalizeResolutionField(mintSkipStatus) === "skipped-kill-switch";
  const staleBaseFailed =
    normalizeResolutionField(staleBaseOutcome) === "failure";
  const deterministicVerdict = normalizeResolutionField(
    deterministicFixVerdict,
  );
  const verdict =
    deterministicVerdict === "exit-synced"
      ? "exit-synced"
      : normalizeResolutionField(staleBaseVerdict);
  const isTerminalVerdict = Object.hasOwn(
    STALE_BASE_VERDICT_EVAL_STATUS,
    verdict,
  );

  const eligible =
    normalizeResolutionField(unblockEligible) === "true" &&
    !mintSkipped &&
    !staleBaseFailed &&
    !isTerminalVerdict;

  let evalStatus = normalizeResolutionField(unblockStatus);
  if (mintSkipped) {
    evalStatus = "skipped";
  } else if (staleBaseFailed) {
    evalStatus = "push-failed";
  } else if (isTerminalVerdict) {
    evalStatus = STALE_BASE_VERDICT_EVAL_STATUS[verdict];
  }

  const shouldEscalate =
    !mintSkipped &&
    (verdict === "escalate-conflict" ||
      normalizeResolutionField(unblockShouldEscalate) === "true");

  return { eligible, evalStatus, shouldEscalate };
}

export async function finalizeUnblockResolution({ core, env = process.env }) {
  const payload = parseResolutionPayload(
    String(env.RESOLUTION_JSON || "").trim(),
  );
  const resolution = computeUnblockResolution({
    unblockEligible: payload.unblockEligible ?? env.UNBLOCK_ELIGIBLE ?? "",
    unblockStatus: payload.unblockStatus ?? env.UNBLOCK_STATUS ?? "",
    unblockShouldEscalate:
      payload.unblockShouldEscalate ?? env.UNBLOCK_SHOULD_ESCALATE ?? "",
    mintSkipStatus: payload.mintSkipStatus ?? env.MINT_SKIP_STATUS ?? "",
    staleBaseOutcome: payload.staleBaseOutcome ?? env.STALE_BASE_OUTCOME ?? "",
    staleBaseVerdict: payload.staleBaseVerdict ?? env.STALE_BASE_VERDICT ?? "",
    deterministicFixVerdict:
      payload.deterministicFixVerdict ?? env.DETERMINISTIC_FIX_VERDICT ?? "",
  });
  core.setOutput("eligible", String(resolution.eligible));
  core.setOutput("eval-status", resolution.evalStatus);
  core.setOutput("should-escalate", String(resolution.shouldEscalate));
}

/** The new round marker, or the one `body` records when that round is higher. */
function latestRoundMarker(
  body,
  roundMarker,
  { parseLatestUnblockMarker, ...core },
) {
  const { sha, attempt = 0 } = parseLatestUnblockMarker([body]);
  const { attempt: newAttempt = 0 } = parseLatestUnblockMarker([roundMarker]);
  return attempt > newAttempt
    ? core.formatUnblockRoundMarker(sha, attempt)
    : roundMarker;
}

export async function stageUnblockPublish({
  github,
  context,
  core,
  env = process.env,
}) {
  const prNumber = Number.parseInt(env.PR_NUMBER || "", 10);
  const resolvedThreadCount =
    Number.parseInt(env.RESOLVED_THREAD_COUNT || "0", 10) || 0;
  const hasPatch = Boolean(env.PATCH_NAME);
  const pushFailed = hasPatch && env.PUSHED !== "true";
  let closingFailed = false;
  const failureClass = String(env.FAILURE_CLASS || "")
    .trim()
    .toLowerCase();
  const isMaxTurns = env.ELIGIBLE === "true" && failureClass === "max-turns";
  const agentLegFailed =
    env.ELIGIBLE === "true" &&
    env.AGENT_OUTCOME === "failure" &&
    !env.ARTIFACT_NAME &&
    env.PUSHED !== "true" &&
    !pushFailed &&
    !isMaxTurns;
  const staleBaseVerdict = String(env.STALE_BASE_VERDICT || "").trim();
  const staleBaseCommitSha = String(env.STALE_BASE_COMMIT_SHA || "").trim();
  const staleBaseMessage = String(env.STALE_BASE_MESSAGE || "").trim();
  let status = env.EVAL_STATUS || "skipped";
  let summary = env.REASON || "Skipped unblock run";
  let verificationCommand = "";
  let escalationReason = "";

  if (staleBaseVerdict === "exit-synced") {
    status = "unblocked";
    const shortSha = staleBaseCommitSha.slice(0, 7);
    summary = staleBaseMessage
      ? sanitizeFallback(staleBaseMessage, 300)
      : shortSha
        ? `Merged base branch into PR branch (${shortSha}); awaiting fresh CI from synchronize.`
        : "Merged base branch into PR branch; awaiting fresh CI from synchronize.";
  } else if (staleBaseVerdict === "exit-no-work") {
    status = "skipped";
    summary =
      "PR branch is already up to date with base and no failing checks or unresolved threads remain.";
  } else if (staleBaseVerdict === "escalate-conflict") {
    status = "needs-session";
    escalationReason = sanitizeFallback(
      staleBaseMessage || "Merge conflict when syncing PR branch with base",
      300,
    );
    summary =
      "Automatic stale-base merge hit a merge conflict; interactive session resolution is required.";
  } else if (env.ELIGIBLE !== "true" && status === "push-failed") {
    summary = "Automatic stale-base merge failed before agent execution.";
  } else if (env.ARTIFACT_NAME) {
    const filePath = path.join(env.OUTPUT_DIR, env.ARTIFACT_NAME);
    if (fs.existsSync(filePath)) {
      const data = JSON.parse(fs.readFileSync(filePath, "utf8"));
      summary = String(data.summary || summary);
      verificationCommand = String(data.verification_command || "");
      escalationReason = String(data.escalation_reason || "");
      closingFailed =
        !hasPatch &&
        data.status !== "needs-human" &&
        data.status !== "needs-session" &&
        env.CLOSING_FAILED === "true" &&
        data.resolved_threads?.length > 0;
      if (env.PUSH_REJECTED_REASON) {
        status = "needs-session";
        escalationReason = escalationReason
          ? `${env.PUSH_REJECTED_REASON}: ${escalationReason}`
          : env.PUSH_REJECTED_REASON;
      } else if (isMaxTurns && env.PUSHED !== "true") {
        status = "needs-session";
        escalationReason =
          escalationReason || "unblock agent exceeded max-turns cap";
      } else if (data.status === "needs-human") {
        status = "needs-human";
      } else if (data.status === "needs-session") {
        status = "needs-session";
      } else if (
        data.status === "fixed" &&
        typeof data.verification_passed === "boolean" &&
        !data.verification_passed
      ) {
        status = "needs-session";
        escalationReason =
          escalationReason ||
          "unverified fix: structured output verification_passed=false";
      } else if (pushFailed) {
        status = "push-failed";
      } else if (closingFailed) {
        status = "closing-failed";
        summary = `The run could not close all of the review threads. ${summary}`;
      } else if (env.PUSHED === "true" || resolvedThreadCount > 0) {
        status = "unblocked";
      } else {
        status = "no-changes";
      }
    }
  } else if (env.ELIGIBLE === "true") {
    if (isMaxTurns && env.PUSHED !== "true") {
      status = "needs-session";
      escalationReason = "unblock agent exceeded max-turns cap";
      summary =
        "Unblock agent exceeded max-turns cap without completing remediation";
    } else if (agentLegFailed) {
      status = "agent-failed";
      summary = `Unblock agent leg failed (${sanitizeFallback(failureClass || "other", 40)}) before returning a result; nothing was changed`;
    } else {
      status =
        env.PUSHED === "true"
          ? "unblocked"
          : pushFailed
            ? "push-failed"
            : "no-changes";
    }
  }

  const isStaleBaseSilentExit =
    staleBaseVerdict === "exit-synced" || staleBaseVerdict === "exit-no-work";
  const isRoundPost =
    !isStaleBaseSilentExit && env.ELIGIBLE === "true" && Boolean(env.MARKER);
  const isEscalatePost =
    !isStaleBaseSilentExit &&
    !isRoundPost &&
    (env.SHOULD_ESCALATE === "true" ||
      staleBaseVerdict === "escalate-conflict");
  const shouldPost =
    Number.isInteger(prNumber) &&
    prNumber > 0 &&
    (isRoundPost || isEscalatePost);

  const corePkg = await import("#automation-core");
  let comments = [];
  let existing;
  if (shouldPost) {
    comments = await github.paginate(github.rest.issues.listComments, {
      ...context.repo,
      issue_number: prNumber,
      per_page: 100,
    });
    existing = comments.findLast(
      (c) =>
        isTrustedBotComment(c) &&
        typeof c.body === "string" &&
        corePkg.isUnblockStickyComment(c.body),
    );
  }

  let pushFailureMarker = "";
  let pushFailureCapReached = false;
  if (FAILED_STATUSES.has(status)) {
    const pushNote = agentLegFailed
      ? `unblock agent leg failed (${sanitizeFallback(failureClass || "other", 40)})`
      : env.MINT_OUTCOME === "failure"
        ? "OIDC push token mint failed"
        : closingFailed
          ? "review threads could not be closed"
          : "exported patch was not pushed";
    const rawOldHead = String(env.OLD_HEAD_SHA || "")
      .trim()
      .toLowerCase();
    const markerHeadMatch = MARKER_HEAD_RE.exec(String(env.MARKER || ""));
    const targetHeadSha = SHA_RE.test(rawOldHead)
      ? rawOldHead
      : markerHeadMatch
        ? markerHeadMatch[1].toLowerCase()
        : "";
    if (targetHeadSha) {
      const nextCount = countPushFailuresForHead(comments, targetHeadSha) + 1;
      pushFailureMarker = `<!-- automation-unblock-push-failures: ${nextCount} head=${targetHeadSha} -->`;
      pushFailureCapReached = nextCount >= MAX_PUSH_FAILURES_PER_HEAD;
      if (pushFailureCapReached) {
        status = "needs-session";
        escalationReason = escalationReason
          ? `${escalationReason}; ${pushNote} (${nextCount} attempts on head ${targetHeadSha.slice(0, 7)})`
          : `${pushNote} across ${nextCount} consecutive attempts on head ${targetHeadSha.slice(0, 7)}`;
      }
    } else if (!escalationReason) {
      escalationReason = pushNote;
    }
  }

  const escalationLabel =
    status === "needs-human"
      ? "needs-human"
      : status === "needs-session" || status === "escalate-max-rounds"
        ? "needs-session"
        : "";
  const needsHumanLabel = escalationLabel === "needs-human";
  const roundMarker =
    isRoundPost &&
    (!(pushFailed || closingFailed || agentLegFailed) ||
      pushFailureCapReached ||
      isMaxTurns ||
      escalationLabel !== "")
      ? env.MARKER || ""
      : "";
  const recordedBody = existing?.body ?? "";
  const newFailureHead = MARKER_HEAD_RE.exec(pushFailureMarker)?.[1];
  const pushFailureMarkers = (recordedBody.match(PUSH_FAILURE_MARKER_RE) ?? [])
    .filter((marker) => MARKER_HEAD_RE.exec(marker)[1] !== newFailureHead)
    .concat(pushFailureMarker || [])
    .join("\n");
  const stageStatus =
    status === "unblocked"
      ? "pass"
      : FAILED_STATUSES.has(status)
        ? "fail"
        : escalationLabel !== ""
          ? "hold"
          : "skip";
  const round = Number(env.ROUND || "0");
  const maxRounds = Number(env.MAX_ROUNDS || "3");
  const effectiveHeadSha =
    env.NEW_HEAD_SHA || staleBaseCommitSha || env.OLD_HEAD_SHA || "";
  const headSha = effectiveHeadSha.slice(0, 12);
  const effectivePushed =
    env.PUSHED === "true" || staleBaseVerdict === "exit-synced";
  fs.writeFileSync(
    env.COMMENT_PAYLOAD,
    JSON.stringify({
      heading: `PR Unblock: ${status} (round ${round}/${maxRounds})`,
      outcome:
        stageStatus === "pass"
          ? "pass"
          : escalationLabel !== ""
            ? escalationLabel
            : stageStatus === "skip"
              ? "skipped"
              : "fail",
      status,
      round,
      maxRounds,
      sha: headSha,
      headSha,
      branch: env.BRANCH || "",
      summary,
      verificationCommand,
      escalationReason,
      marker: latestRoundMarker(recordedBody, roundMarker, corePkg),
      pushFailureMarker: pushFailureMarkers,
      resolvedThreadCount,
      outputFile: env.COMMENT_OUT,
    }),
    "utf8",
  );
  fs.writeFileSync(
    env.SUMMARY_PAYLOAD,
    JSON.stringify({
      stageId: `unblock-pull-request (PR #${env.PR_NUMBER || "none"})`,
      status: stageStatus,
      summary,
      metrics: {
        unblockStatus: status,
        round: `${env.ROUND || "0"}/${env.MAX_ROUNDS || "3"}`,
        pushed: effectivePushed,
        resolvedThreads: resolvedThreadCount,
        headSha: headSha || "none",
      },
    }),
    "utf8",
  );

  core.setOutput("unblock-status", status);
  core.setOutput("unblock-summary", summary);
  core.setOutput("should-post", String(shouldPost));
  core.setOutput("round-marker", roundMarker);
  core.setOutput("push-failure-marker", pushFailureMarker);
  core.setOutput("existing-comment-id", String(existing?.id ?? ""));
  core.setOutput("needs-human-label", String(needsHumanLabel));
  core.setOutput("escalation-label", escalationLabel);
}

const PR_REVIEW_THREADS_QUERY = `query($owner: String!, $repo: String!, $prNumber: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $prNumber) {
      reviewThreads(first: 100) {
        pageInfo { hasNextPage }
        nodes { isResolved }
      }
    }
  }
}`;

async function hasUnresolvedReviewThreads({ github, context, prNumber }) {
  if (typeof github?.graphql !== "function") {
    return true;
  }
  const data = await github.graphql(PR_REVIEW_THREADS_QUERY, {
    owner: context.repo.owner,
    repo: context.repo.repo,
    prNumber,
  });
  const threads = data?.repository?.pullRequest?.reviewThreads;
  if (!threads || threads.pageInfo?.hasNextPage) {
    return true;
  }
  const nodes = threads.nodes ?? [];
  return nodes.some((thread) => !thread?.isResolved);
}

async function isCiStatusGreen({ github, context, headSha }) {
  if (!headSha || typeof github?.rest?.checks?.listForRef !== "function") {
    return false;
  }
  const { data: checkData } = await github.rest.checks.listForRef({
    ...context.repo,
    ref: headSha,
    check_name: "CI Status",
    per_page: 20,
  });
  const completed = (checkData?.check_runs ?? []).filter(
    (run) => run?.status === "completed",
  );
  completed.sort((a, b) =>
    String(b?.completed_at || "").localeCompare(String(a?.completed_at || "")),
  );
  return completed[0]?.conclusion === "success";
}

async function detectStaleEscalation({
  github,
  context,
  prNumber,
  targetHeadSha,
  staleBaseVerdict = "",
  triggerEvent = "",
  failedHeadSha = "",
}) {
  if (typeof github?.rest?.pulls?.get !== "function") {
    return null;
  }
  const { data: pr } = await github.rest.pulls.get({
    ...context.repo,
    pull_number: prNumber,
  });
  if (pr?.state !== "open" || pr.merged) {
    return `PR #${prNumber} is no longer open (state=${pr?.state ?? "unknown"})`;
  }
  const liveHead = String(pr.head?.sha || "")
    .trim()
    .toLowerCase();
  const normalizedTarget = String(targetHeadSha || "")
    .trim()
    .toLowerCase();
  if (
    SHA_RE.test(normalizedTarget) &&
    liveHead &&
    liveHead !== normalizedTarget
  ) {
    return `PR #${prNumber} head moved from ${normalizedTarget.slice(0, 7)} to ${liveHead.slice(0, 7)}`;
  }
  const normalizedFailedHead = String(failedHeadSha || "")
    .trim()
    .toLowerCase();
  const nonPrHeadCheckBlocker =
    staleBaseVerdict === "escalate-conflict" ||
    triggerEvent === "merge_group" ||
    (SHA_RE.test(normalizedFailedHead) &&
      liveHead &&
      normalizedFailedHead !== liveHead);
  if (
    nonPrHeadCheckBlocker ||
    typeof pr.mergeable !== "boolean" ||
    !pr.mergeable ||
    pr.mergeable_state === "dirty"
  ) {
    return null;
  }
  if (await hasUnresolvedReviewThreads({ github, context, prNumber })) {
    return null;
  }
  if (await isCiStatusGreen({ github, context, headSha: liveHead })) {
    return `CI Status is already green with no conflicts or unresolved review threads on head ${liveHead.slice(0, 7)}`;
  }
  return null;
}

export async function publishUnblockUpdate({
  github,
  context,
  core,
  env = process.env,
}) {
  const prNumber = Number.parseInt(env.PR_NUMBER || "", 10);
  let finalStatus = env.UNBLOCK_STATUS || "skipped";
  if (Number.isInteger(prNumber) && prNumber > 0) {
    const rawEscalationLabel = String(env.ESCALATION_LABEL || "").trim();
    const labelToApply = ALLOWED_ESCALATION_LABELS.has(rawEscalationLabel)
      ? rawEscalationLabel
      : env.NEEDS_HUMAN_LABEL === "true"
        ? "needs-human"
        : "";
    let staleReason = null;
    if (labelToApply) {
      try {
        staleReason = await detectStaleEscalation({
          github,
          context,
          prNumber,
          targetHeadSha: env.TARGET_HEAD_SHA || "",
          staleBaseVerdict: String(env.STALE_BASE_VERDICT || "").trim(),
          triggerEvent: String(env.TRIGGER_EVENT || "").trim(),
          failedHeadSha: env.FAILED_HEAD_SHA || "",
        });
      } catch (error) {
        if (typeof core?.warning === "function") {
          core.warning(
            `Could not verify live PR state before applying ${labelToApply}: ${error?.message || String(error)}`,
          );
        }
      }
    }
    if (staleReason) {
      if (typeof core?.warning === "function") {
        core.warning(
          `Skipping stale unblock escalation label '${labelToApply}': ${staleReason}.`,
        );
      }
      finalStatus = "skipped";
      core.setOutput("unblock-status", finalStatus);
      return;
    }
    if (env.SHOULD_POST === "true") {
      const renderSucceeded =
        !env.RENDER_COMMENT_OUTCOME || env.RENDER_COMMENT_OUTCOME === "success";
      const renderedExists = Boolean(
        renderSucceeded && env.COMMENT_OUT && fs.existsSync(env.COMMENT_OUT),
      );
      if (!renderSucceeded && typeof core?.warning === "function") {
        core.warning(
          `render-unblock-comment ended with outcome=${env.RENDER_COMMENT_OUTCOME}; posting fallback unblock comment.`,
        );
      }
      const status =
        sanitizeFallback(env.UNBLOCK_STATUS || "skipped", 64) || "skipped";
      const safeSummary =
        sanitizeFallback(env.UNBLOCK_SUMMARY || "Unblock update", 500) ||
        "Unblock update";
      const safeHeading =
        status === "escalate-max-rounds"
          ? `### Pull Request Unblock: Escalated (\`${status}\`)`
          : `### Pull Request Unblock: Round ${sanitizeFallback(env.ROUND || "0", 16)}/${sanitizeFallback(env.MAX_ROUNDS || "3", 16)} (\`${status}\`)`;
      const fallbackLines = [safeHeading, "", safeSummary];
      if (env.MARKER) {
        fallbackLines.push("", env.MARKER);
      }
      if (env.PUSH_FAILURE_MARKER) {
        fallbackLines.push("", env.PUSH_FAILURE_MARKER);
      }
      const body = renderedExists
        ? fs.readFileSync(env.COMMENT_OUT, "utf8")
        : `${fallbackLines.join("\n")}\n`;
      const existingId = Number.parseInt(env.EXISTING_COMMENT_ID || "", 10);
      await upsertIssueComment({
        github,
        repo: context.repo,
        issueNumber: prNumber,
        body,
        existingCommentId:
          renderedExists && Number.isInteger(existingId) && existingId > 0
            ? existingId
            : null,
        tolerateNotFound: true,
      });
    }
    if (labelToApply) {
      await github.rest.issues.addLabels({
        ...context.repo,
        issue_number: prNumber,
        labels: [labelToApply],
      });
    }
  }
  core.setOutput("unblock-status", finalStatus);
}
