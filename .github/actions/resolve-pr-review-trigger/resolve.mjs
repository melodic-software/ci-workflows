#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import {
  isTrustedAccount,
  loadTrustedList,
  trustedListPath,
} from "../check-trusted-trigger/trusted-actors.mjs";
import { resolveDependabotReview } from "./dependabot-review.mjs";
import { standardsSyncNeedsReview } from "./standards-sync-review.mjs";

const STANDARDS_POLICY_PATH = "components/dependabot-policy/policy.json";
const KERNEL_DOMAIN_VALUES_REL = path.join(
  "packages",
  "automation-core",
  "src",
  "shared",
  "kernel",
  "domain-values.ts",
);

function findDomainValuesModulePath(startDir) {
  let cursor = path.resolve(startDir);
  while (true) {
    const candidate = path.join(cursor, KERNEL_DOMAIN_VALUES_REL);
    if (existsSync(candidate)) return candidate;
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      throw new Error(`Unable to locate ${KERNEL_DOMAIN_VALUES_REL}`);
    }
    cursor = parent;
  }
}

const { BOT_ACTORS, DEPENDABOT_USER_ID } = await import(
  pathToFileURL(findDomainValuesModulePath(import.meta.dirname)).href
);

const DEPENDABOT_LOGIN = BOT_ACTORS.DEPENDABOT.login;
const RELEASE_BOT_LOGIN = "melodic-release[bot]";
const STANDARDS_SYNC_BOT_LOGIN = "melodic-standards-sync[bot]";
const STANDARDS_SYNC_STOP = "standards-sync-bot-pr";
const HOLD_LABEL = "do-not-merge";
const SHA_RE = /^[0-9a-f]{40}$/u;
const POSITIVE_INT_RE = /^[1-9][0-9]*$/u;

function hasHoldLabel(labels) {
  if (!Array.isArray(labels)) return false;
  return labels.some((label) => String(label?.name ?? "").toLowerCase() === HOLD_LABEL);
}

function isSameRepository(pr, repository, repositoryId) {
  const sameRepoName = pr?.head?.repo?.full_name === repository;
  const sameRepoId = !repositoryId || String(pr?.head?.repo?.id ?? "") === String(repositoryId);
  return sameRepoName && sameRepoId;
}

function targetsDefaultBranch(pr, payload = {}) {
  const defaultBranch = String(
    payload.repository?.default_branch ?? pr.base?.repo?.default_branch ?? "",
  ).trim();
  return defaultBranch !== "" && String(pr.base?.ref ?? "").trim() === defaultBranch;
}

export function validateDispatchedPullRequest(
  pr,
  { repository, repositoryId, prNumber, inputHeadSha = "" },
) {
  if (!pr || typeof pr !== "object") {
    return { proceed: false, reason: "missing-pull-request" };
  }
  if (pr.state !== "open") {
    return { proceed: false, reason: "pull-request-not-open" };
  }
  if (pr.draft) {
    return { proceed: false, reason: "draft-pr" };
  }
  if (hasHoldLabel(pr.labels)) {
    return { proceed: false, reason: "hold-label-present" };
  }
  if (!isSameRepository(pr, repository, repositoryId)) {
    return { proceed: false, reason: "cross-repository-pr" };
  }
  if (!targetsDefaultBranch(pr)) {
    return { proceed: false, reason: "non-default-base" };
  }
  const headSha = String(pr.head?.sha ?? "");
  if (!SHA_RE.test(headSha)) {
    return { proceed: false, reason: "invalid-head-sha" };
  }
  if (inputHeadSha && headSha !== String(inputHeadSha)) {
    return { proceed: false, reason: "head-sha-mismatch" };
  }
  return {
    proceed: true,
    reason: "dispatch",
    prNumber: String(prNumber),
    headSha,
  };
}

function findUntrusted(pr, sender, trustedIds) {
  const author = {
    role: "author",
    id: pr.user?.id,
    association: pr.author_association,
  };
  const accounts =
    sender?.id === author.id ? [author] : [author, { role: "sender", id: sender?.id }];
  return accounts.find((account) => !isTrustedAccount(account, trustedIds));
}

export function evaluateReviewTrigger(options) {
  const {
    eventName,
    ref,
    repository,
    repositoryId,
    verifyProceed,
    inputPrNumber = "",
    inputHeadSha = "",
    payload = {},
    reviewStandardsSync = false,
    trustedIds = new Set(),
  } = options;

  if (eventName === "workflow_dispatch") {
    if (ref !== "refs/heads/main") {
      return { proceed: false, reason: "non-default-branch-dispatch" };
    }
    if (verifyProceed !== "true") {
      return { proceed: false, reason: "trigger-not-verified" };
    }
    if (!POSITIVE_INT_RE.test(String(inputPrNumber))) {
      return { proceed: false, reason: "invalid-pr-number" };
    }
    if (inputHeadSha && !SHA_RE.test(String(inputHeadSha))) {
      return { proceed: false, reason: "invalid-head-sha" };
    }
    return {
      proceed: true,
      reason: "dispatch",
      prNumber: String(inputPrNumber),
      headSha: String(inputHeadSha),
      needsHeadLookup: !SHA_RE.test(String(inputHeadSha)),
      needsPullRequestCheck: true,
    };
  }

  if (eventName !== "pull_request" && eventName !== "pull_request_target") {
    return { proceed: false, reason: "unsupported-event" };
  }

  const pr = payload.pull_request;
  if (!pr) {
    return { proceed: false, reason: "missing-pull-request" };
  }
  if (!isSameRepository(pr, repository, repositoryId)) {
    return { proceed: false, reason: "cross-repository-pr" };
  }
  if (pr.draft) {
    return { proceed: false, reason: "draft-pr" };
  }
  if (payload.action === "edited" && !payload.changes?.base) {
    return { proceed: false, reason: "non-base-edit" };
  }
  if (payload.action === "unlabeled" && payload.label?.name !== HOLD_LABEL) {
    return { proceed: false, reason: "unrelated-unlabel" };
  }
  if (hasHoldLabel(pr.labels)) {
    return { proceed: false, reason: "hold-label-present" };
  }

  const senderLogin = payload.sender?.login ?? "";
  const authorLogin = pr.user?.login ?? "";
  const headRef = pr.head?.ref ?? "";
  if (
    senderLogin === RELEASE_BOT_LOGIN &&
    authorLogin === RELEASE_BOT_LOGIN &&
    headRef.startsWith("release/")
  ) {
    return { proceed: false, reason: "release-bot-pr" };
  }
  if (
    !reviewStandardsSync &&
    senderLogin === STANDARDS_SYNC_BOT_LOGIN &&
    authorLogin === STANDARDS_SYNC_BOT_LOGIN &&
    headRef === "chore/standards-sync"
  ) {
    return { proceed: false, reason: STANDARDS_SYNC_STOP };
  }

  const isDependabotSender = senderLogin === DEPENDABOT_LOGIN;
  const isDependabotAuthor = authorLogin === DEPENDABOT_LOGIN;
  const senderId = payload.sender?.id;
  const authorId = pr.user?.id;
  const hasTrustedDependabotIds =
    senderId === DEPENDABOT_USER_ID && authorId === DEPENDABOT_USER_ID;
  if (eventName === "pull_request" && isDependabotSender) {
    return { proceed: false, reason: "dependabot-uses-pull-request-target" };
  }
  if (
    eventName === "pull_request_target" &&
    (!isDependabotSender || !isDependabotAuthor || !hasTrustedDependabotIds)
  ) {
    return { proceed: false, reason: "pull-request-target-dependabot-only" };
  }
  if (!targetsDefaultBranch(pr, payload)) {
    return { proceed: false, reason: "non-default-base" };
  }

  const untrusted = findUntrusted(pr, payload.sender, trustedIds);
  if (untrusted) {
    return {
      proceed: false,
      reason: `untrusted-${untrusted.role}`,
      accountId: untrusted.id,
    };
  }

  const headSha = String(pr.head?.sha ?? "");
  if (!SHA_RE.test(headSha)) {
    return { proceed: false, reason: "invalid-head-sha" };
  }
  return {
    proceed: true,
    reason: reviewStandardsSync ? "standards-sync-needs-review" : "ok",
    prNumber: String(pr.number),
    headSha,
    needsHeadLookup: false,
    needsPullRequestCheck: false,
  };
}

export async function resolveReviewTrigger(options, request) {
  if (options.eventName === "workflow_run") {
    const { repository, repositoryId } = options;
    return resolveDependabotReview({
      ...options,
      request,
      validate: (pr) =>
        validateDispatchedPullRequest(pr, {
          repository,
          repositoryId,
          prNumber: pr.number,
        }),
    });
  }
  const decision = evaluateReviewTrigger(options);
  const { eventName, repository, payload } = options;
  if (
    eventName === "pull_request" &&
    decision.reason === STANDARDS_SYNC_STOP &&
    (await standardsSyncNeedsReview({
      request,
      repository,
      pullRequest: payload.pull_request,
    }))
  ) {
    return evaluateReviewTrigger({ ...options, reviewStandardsSync: true });
  }
  return decision;
}

function createRequest({ apiUrl, token }) {
  return async (route, accept = "application/vnd.github+json") => {
    const response = await fetch(`${apiUrl}${route}`, {
      headers: {
        accept,
        authorization: `Bearer ${token}`,
        "x-github-api-version": "2022-11-28",
      },
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response;
  };
}

async function fetchPullRequest({ request, repository, prNumber }) {
  try {
    const response = await request(`/repos/${repository}/pulls/${prNumber}`);
    return await response.json();
  } catch (error) {
    throw new Error(`Failed to resolve PR #${prNumber}: ${error.message}`, {
      cause: error,
    });
  }
}

function writeOutputs(values, outputFile) {
  if (!outputFile) return;
  const lines = Object.entries(values).map(([key, value]) => `${key}=${String(value ?? "")}`);
  appendFileSync(outputFile, `${lines.join("\n")}\n`, "utf8");
}

function writeStopOutputs(reason, outputFile) {
  writeOutputs(
    {
      proceed: "false",
      reason,
      "pr-number": "",
      "head-sha": "",
    },
    outputFile,
  );
}

const readPolicyText = (eventName, env) =>
  eventName === "workflow_run"
    ? readFileSync(path.join(env.STANDARDS_DIR, STANDARDS_POLICY_PATH), "utf8")
    : "";

const readTrustedIds = (eventName, env) =>
  eventName === "workflow_dispatch" ? new Set() : loadTrustedList(trustedListPath(env)).ids;

function warnUntrusted({ reason, accountId }) {
  if (!reason.startsWith("untrusted-")) return;
  const fault =
    reason === "untrusted-sender"
      ? "is not on the trusted-actor list; a member who acts on another person's item must be on it"
      : "is neither an organization member nor on the trusted-actor list";
  process.stdout.write(
    `::warning::No review: ${reason}, account id ${accountId ?? "unknown"} ${fault}.\n`,
  );
}

export async function main(env = process.env) {
  const payload = env.GITHUB_EVENT_PATH
    ? JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"))
    : {};
  const request = createRequest({
    apiUrl: env.GITHUB_API_URL || "https://api.github.com",
    token: env.GH_TOKEN,
  });
  const eventName = env.EVENT_NAME || env.GITHUB_EVENT_NAME || "";
  const decision = await resolveReviewTrigger(
    {
      eventName,
      ref: env.GITHUB_REF || "",
      repository: env.GITHUB_REPOSITORY || "",
      repositoryId: env.GITHUB_REPOSITORY_ID || "",
      verifyProceed: env.VERIFY_PROCEED || "",
      isDependabotReviewEnabled: env.DEPENDABOT_REVIEW_ENABLED === "true",
      inputPrNumber: env.INPUT_PR_NUMBER || "",
      inputHeadSha: env.INPUT_HEAD_SHA || "",
      payload,
      trustedIds: readTrustedIds(eventName, env),
      policyText: readPolicyText(eventName, env),
      runId: Number(env.GITHUB_RUN_ID),
    },
    request,
  );

  if (!decision.proceed) {
    warnUntrusted(decision);
    writeStopOutputs(decision.reason, env.GITHUB_OUTPUT);
    return;
  }

  let finalDecision = decision;
  if (decision.needsPullRequestCheck) {
    const pr = await fetchPullRequest({
      request,
      repository: env.GITHUB_REPOSITORY,
      prNumber: decision.prNumber,
    });
    finalDecision = validateDispatchedPullRequest(pr, {
      repository: env.GITHUB_REPOSITORY || "",
      repositoryId: env.GITHUB_REPOSITORY_ID || "",
      prNumber: decision.prNumber,
      inputHeadSha: decision.headSha,
    });
    if (!finalDecision.proceed) {
      writeStopOutputs(finalDecision.reason, env.GITHUB_OUTPUT);
      return;
    }
  }

  writeOutputs(
    {
      proceed: "true",
      reason: finalDecision.reason,
      "pr-number": finalDecision.prNumber,
      "head-sha": finalDecision.headSha,
    },
    env.GITHUB_OUTPUT,
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    process.stderr.write(`::error::${error.message}\n`);
    process.exitCode = 1;
  });
}
