import fs from "node:fs";
import { createRequire } from "node:module";
import process from "node:process";

import { MERGE_HOLD_LABELS } from "#automation-core/types";

import { clean, resolveReconcileEnv } from "./reconcile.mjs";

const require = createRequire(import.meta.url);
const gate = require("../automerge-dependabot/gate.cjs");

const HUMAN_HOLD_LABELS = new Set(MERGE_HOLD_LABELS.map((label) => label.toLowerCase()));
const ALLOWED_DEPENDABOT_OUTCOMES = new Set(["pass", "clean", "dependabot"]);

const ENABLE_AUTO_MERGE_MUTATION = `
  mutation($pullRequestId: ID!, $expectedHeadOid: GitObjectID!) {
    enablePullRequestAutoMerge(input: { pullRequestId: $pullRequestId, mergeMethod: SQUASH, expectedHeadOid: $expectedHeadOid }) {
      pullRequest { id autoMergeRequest { enabledAt } }
    }
  }
`;

const ENQUEUE_MUTATION = `
  mutation($pullRequestId: ID!, $expectedHeadOid: GitObjectID!) {
    enqueuePullRequest(input: { pullRequestId: $pullRequestId, expectedHeadOid: $expectedHeadOid }) {
      mergeQueueEntry { id }
    }
  }
`;

const MERGE_MUTATION = `
  mutation($pullRequestId: ID!, $expectedHeadOid: GitObjectID!) {
    mergePullRequest(input: { pullRequestId: $pullRequestId, mergeMethod: SQUASH, expectedHeadOid: $expectedHeadOid }) {
      pullRequest { id merged }
    }
  }
`;

const DEQUEUE_MUTATION = `
  mutation($pullRequestId: ID!) {
    dequeuePullRequest(input: { id: $pullRequestId }) {
      mergeQueueEntry { id }
    }
  }
`;

const DISABLE_AUTO_MERGE_MUTATION = `
  mutation($pullRequestId: ID!) {
    disablePullRequestAutoMerge(input: { pullRequestId: $pullRequestId }) {
      pullRequest { number }
    }
  }
`;

function readGraphqlPr(payloadFile) {
  if (!payloadFile || !fs.existsSync(payloadFile)) return null;
  try {
    return JSON.parse(fs.readFileSync(payloadFile, "utf8"))?.pullRequest ?? null;
  } catch {
    return null;
  }
}

function hasHumanHoldLabel(pr, gqlPr) {
  if (gqlPr?.labels?.pageInfo?.hasNextPage) return true;
  const names = [
    ...(pr?.labels ?? []).map((label) => label?.name),
    ...(gqlPr?.labels?.nodes ?? []).map((label) => label?.name),
  ];
  return names.some((name) =>
    HUMAN_HOLD_LABELS.has(
      String(name ?? "")
        .trim()
        .toLowerCase(),
    ),
  );
}

function hasUnresolvedReviewThreads(gqlPr) {
  const threads = gqlPr?.reviewThreads;
  if (!threads) return false;
  if (threads.pageInfo?.hasNextPage) return true;
  return (threads.nodes ?? []).some((node) => !node?.isResolved);
}

function isCrossRepositoryPr(pr, gqlPr, env) {
  if (env.IS_FORK === "true" || gqlPr?.isCrossRepository) return true;
  const headRepo = pr?.head?.repo?.full_name;
  const baseRepo = pr?.base?.repo?.full_name;
  return Boolean(headRepo && baseRepo && headRepo !== baseRepo);
}

function checkDependabotGuards({ env, pr, gqlPr }) {
  if (pr?.state !== "open") return { skipOnly: true, reason: "pr-not-open" };
  if (env.MERGE_ENABLED !== "true") return { skipOnly: true, reason: "merge-disabled" };
  if (env.HEAD_SHA && pr.head?.sha !== env.HEAD_SHA) {
    return { skipOnly: true, reason: "the PR head moved after this event" };
  }
  if (pr.user?.id !== gate.DEPENDABOT_ID) return { reason: "the PR author is not Dependabot" };
  if (pr.draft || env.IS_DRAFT === "true") return { reason: "pull request is a draft" };
  if (isCrossRepositoryPr(pr, gqlPr, env)) return { reason: "cross-repository fork pull request" };
  if (env.BASE_REF && pr.base?.ref !== env.BASE_REF) {
    return { reason: "base branch mismatch" };
  }
  if (env.VERIFY_HOLD === "true") return { reason: "verify-hold" };
  if (!ALLOWED_DEPENDABOT_OUTCOMES.has(env.PIPELINE_OUTCOME)) {
    return { reason: `pipeline-${env.PIPELINE_OUTCOME || "unknown"}` };
  }
  if (hasHumanHoldLabel(pr, gqlPr)) {
    return { reason: "human-hold label present on pull request" };
  }
  if (hasUnresolvedReviewThreads(gqlPr)) {
    return { reason: "unresolved review thread(s) remain" };
  }
  return null;
}

async function evaluateDependabotPolicy({ github, context, pr, env, readStandards }) {
  const commits = await gate.listPrCommits({
    github,
    context,
    pullNumber: pr.number,
  });
  const updates = gate.parseCommitMetadata(commits.at(-1)?.commit?.message, pr.head?.ref);
  if (updates === null) return "its head commit carries no readable Dependabot metadata";
  const policyEnv = {
    ...process.env,
    STANDARDS_REF: env.STANDARDS_REF || "main",
    PUBLISHER_ALLOWLIST: env.PUBLISHER_ALLOWLIST || "",
    PACKAGE_AUTO_MERGE: env.PACKAGE_AUTO_MERGE || "true",
    REVIEW_ONLY_DEPENDENCIES: env.REVIEW_ONLY_DEPENDENCIES || "[]",
  };
  const policy = await gate.readBasePolicy({
    github,
    context,
    pr,
    env: policyEnv,
    readStandards,
  });
  if (policy.failure) return policy.failure;
  const resolved = gate.resolvePolicyInputs(
    gate.callerInputs(policyEnv),
    policy.text,
    `${context.repo.owner}/${context.repo.repo}`,
  );
  if (resolved.failure) return resolved.failure;
  const reviewEnabled = env.DEPENDABOT_REVIEW_ENABLED === "true";
  return gate.gateFailure({
    pr,
    updates,
    listCommits: async () => commits,
    listComments: gate.listPrComments({ github, context, pullNumber: pr.number }),
    proveReview: async () =>
      reviewEnabled
        ? gate.proveDependabotReview({ github, repo: context.repo, pr })
        : "DEPENDABOT_REVIEW_ENABLED is not enabled",
    inputs: resolved.inputs,
  });
}

async function disarmIfArmed({ github, core, pr }) {
  if (!pr.auto_merge) return false;
  try {
    await github.graphql(DISABLE_AUTO_MERGE_MUTATION, { pullRequestId: pr.node_id });
    return true;
  } catch (error) {
    if (/Resource not accessible by integration/iu.test(error.message)) {
      core.info(`Auto-merge disarm skipped on #${pr.number}: ${clean(error.message)}`);
      return false;
    }
    throw error;
  }
}

async function applyBlockedOutcome({ github, core, pr, gqlPr, reason }) {
  const detail = clean(reason);
  if (gqlPr?.isInMergeQueue) {
    await github.graphql(DEQUEUE_MUTATION, { pullRequestId: pr.node_id });
    await disarmIfArmed({ github, core, pr });
    return { status: "dequeued", reason: detail, detail };
  }
  const disarmed = await disarmIfArmed({ github, core, pr });
  return { status: disarmed ? "disarmed" : "skipped", reason: detail, detail };
}

async function armOrFallbackMerge({ github, core, pr, hasMergeQueue }) {
  const vars = { pullRequestId: pr.node_id, expectedHeadOid: pr.head.sha };
  try {
    const res = await github.graphql(ENABLE_AUTO_MERGE_MUTATION, vars);
    const enabledAt =
      res?.enablePullRequestAutoMerge?.pullRequest?.autoMergeRequest?.enabledAt || "pending";
    return { status: "armed", reason: "", detail: enabledAt };
  } catch (error) {
    if (/is in clean status/iu.test(error.message)) {
      if (hasMergeQueue) {
        const res = await github.graphql(ENQUEUE_MUTATION, vars);
        return {
          status: "enqueued",
          reason: "",
          detail: res?.enqueuePullRequest?.mergeQueueEntry?.id || "enqueued",
        };
      }
      await github.graphql(MERGE_MUTATION, vars);
      return { status: "merged", reason: "", detail: pr.head.sha };
    }
    if (/is in unstable status/iu.test(error.message)) {
      const detail = clean(error.message);
      core.info(`Auto-merge skipped on #${pr.number}: ${detail}`);
      return { status: "skipped", reason: detail, detail };
    }
    throw error;
  }
}

async function applyEligibleOutcome({ github, core, pr, gqlPr }) {
  if (gqlPr?.isInMergeQueue) {
    return { status: "already-queued", reason: "", detail: "already in merge queue" };
  }
  const hasMergeQueue = Boolean(gqlPr?.mergeQueue?.id);
  if (hasMergeQueue && gqlPr?.mergeStateStatus === "CLEAN") {
    const res = await github.graphql(ENQUEUE_MUTATION, {
      pullRequestId: pr.node_id,
      expectedHeadOid: pr.head.sha,
    });
    return {
      status: "enqueued",
      reason: "",
      detail: res?.enqueuePullRequest?.mergeQueueEntry?.id || "enqueued",
    };
  }
  if (pr.auto_merge) {
    return { status: "already-armed", reason: "", detail: "auto-merge already enabled" };
  }
  return armOrFallbackMerge({ github, core, pr, hasMergeQueue });
}

async function writeSummary(core, prNumber, headSha, outcome) {
  const rows = [
    ["Mode", "`dependabot`"],
    ["Status", `\`${outcome.status}\``],
    ["Head SHA", `\`${headSha}\``],
  ];
  if (outcome.detail) rows.push(["Detail", outcome.detail]);
  await core.summary
    .addHeading(`Auto-Merge: PR #${prNumber}`, 4)
    .addTable([
      [
        { data: "Field", header: true },
        { data: "Value", header: true },
      ],
      ...rows,
    ])
    .write();
}

export async function reconcileDependabot({
  github,
  context,
  core,
  env: rawEnv = process.env,
  readStandards = gate.readStandardsPolicy,
}) {
  const env = resolveReconcileEnv(rawEnv);
  const prNumber = Number(env.PR_NUMBER);
  const gqlPr = readGraphqlPr(env.PAYLOAD_FILE);
  const { data: pr } = await github.rest.pulls.get({
    ...context.repo,
    pull_number: prNumber,
  });

  const guard = checkDependabotGuards({ env, pr, gqlPr });
  let outcome;
  if (guard?.skipOnly) {
    outcome = { status: "skipped", reason: guard.reason, detail: guard.reason };
  } else {
    const reason =
      guard?.reason ||
      (await evaluateDependabotPolicy({ github, context, pr, env, readStandards }));
    outcome = reason
      ? await applyBlockedOutcome({ github, core, pr, gqlPr, reason })
      : await applyEligibleOutcome({ github, core, pr, gqlPr });
  }

  core.setOutput("auto-merge-status", outcome.status);
  core.setOutput("auto-merge-reason", outcome.reason);
  await writeSummary(core, prNumber, pr?.head?.sha || env.HEAD_SHA, outcome);
  return outcome;
}
