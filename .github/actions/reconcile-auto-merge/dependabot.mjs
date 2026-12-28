// @ts-check
import fs from "node:fs";
import { createRequire } from "node:module";
import process from "node:process";

import { MERGE_HOLD_LABELS } from "#automation-core/types";

import { clean, resolveReconcileEnv } from "./reconcile.mjs";

/** @import { Core, MutationResponse, MutationVariables, Payload, PullState, Step } from "./types.ts" */
/** @import { PullReader, PullRequest } from "../automerge-dependabot/types.ts" */
/** @import { TriggerPull } from "../check-trusted-trigger/types.ts" */
/** @typedef {{ pr: PullRequest & TriggerPull, gqlPr: PullState | null }} Pull */
/** @typedef {Step & PullReader & { readStandards?: typeof gate.readStandardsPolicy }} Reconcile */
/** @typedef {Step & Pull} OutcomeInput */

const require = createRequire(import.meta.url);
const gate = require("../automerge-dependabot/gate.cjs");

const HUMAN_HOLD_LABELS = new Set(MERGE_HOLD_LABELS.map((label) => label.toLowerCase()));
/** @type {ReadonlySet<string | undefined>} */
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

/** @param {string | undefined} payloadFile */
function readGraphqlPr(payloadFile) {
  if (!payloadFile || !fs.existsSync(payloadFile)) return null;
  try {
    /** @type {Payload | null} */
    const payload = JSON.parse(fs.readFileSync(payloadFile, "utf8"));
    return payload?.pullRequest ?? null;
  } catch {
    return null;
  }
}

/** @param {TriggerPull} pr @param {PullState | null} gqlPr */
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

/** @param {PullState | null} gqlPr */
function hasUnresolvedReviewThreads(gqlPr) {
  const threads = gqlPr?.reviewThreads;
  if (!threads) return false;
  if (threads.pageInfo?.hasNextPage) return true;
  return (threads.nodes ?? []).some((node) => !node?.isResolved);
}

/** @param {TriggerPull} pr @param {PullState | null} gqlPr @param {NodeJS.ProcessEnv} env */
function isCrossRepositoryPr(pr, gqlPr, env) {
  if (env.IS_FORK === "true" || gqlPr?.isCrossRepository) return true;
  const headRepo = pr?.head?.repo?.full_name;
  const baseRepo = pr?.base?.repo?.full_name;
  return Boolean(headRepo && baseRepo && headRepo !== baseRepo);
}

/** @param {Pull & { env: NodeJS.ProcessEnv }} params */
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

/** @param {Required<Omit<Reconcile, "core">> & Pick<Pull, "pr">} params */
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
  if ("failure" in policy) return gate.failureReason(policy.failure);
  const resolved = gate.resolvePolicyInputs(
    gate.callerInputs(policyEnv),
    policy.text,
    `${context.repo.owner}/${context.repo.repo}`,
  );
  if ("failure" in resolved) return gate.failureReason(resolved.failure);
  const reviewEnabled = env.DEPENDABOT_REVIEW_ENABLED === "true";
  return gate.gateFailure({
    pr,
    updates,
    listCommits: async () => commits,
    listComments: gate.listPrComments({ github, context, pullNumber: pr.number }),
    listFiles: () => gate.listPrChangedFilePaths({ github, context, pullNumber: pr.number }),
    proveReview: async () =>
      reviewEnabled
        ? gate.proveDependabotReview({ github, repo: context.repo, pr })
        : "DEPENDABOT_REVIEW_ENABLED is not enabled",
    inputs: resolved.inputs,
  });
}

/** @param {unknown} error */
function errorMessage(error) {
  return typeof error === "object" && error !== null && "message" in error
    ? error.message
    : undefined;
}

/** @param {Omit<OutcomeInput, "gqlPr">} params */
async function disarmIfArmed({ github, core, pr }) {
  if (!pr.auto_merge) return false;
  try {
    await github.graphql(DISABLE_AUTO_MERGE_MUTATION, { pullRequestId: pr.node_id });
    return true;
  } catch (error) {
    const message = errorMessage(error);
    if (/Resource not accessible by integration/iu.test(String(message))) {
      core.info(`Auto-merge disarm skipped on #${pr.number}: ${clean(message)}`);
      return false;
    }
    throw error;
  }
}

/** @param {OutcomeInput & { reason: string }} params */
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

/** @param {Step["github"]} github @param {MutationVariables} vars */
async function enqueuePr(github, vars) {
  /** @type {MutationResponse} */
  const res = await github.graphql(ENQUEUE_MUTATION, vars);
  return {
    status: "enqueued",
    reason: "",
    detail: res?.enqueuePullRequest?.mergeQueueEntry?.id || "enqueued",
  };
}

/** @param {Omit<OutcomeInput, "gqlPr"> & { hasMergeQueue: boolean }} params */
async function armOrFallbackMerge({ github, core, pr, hasMergeQueue }) {
  const vars = { pullRequestId: pr.node_id, expectedHeadOid: pr.head.sha };
  try {
    /** @type {MutationResponse} */
    const res = await github.graphql(ENABLE_AUTO_MERGE_MUTATION, vars);
    const enabledAt =
      res?.enablePullRequestAutoMerge?.pullRequest?.autoMergeRequest?.enabledAt || "pending";
    return { status: "armed", reason: "", detail: enabledAt };
  } catch (error) {
    const message = errorMessage(error);
    if (/is in clean status/iu.test(String(message))) {
      if (hasMergeQueue) return enqueuePr(github, vars);
      await github.graphql(MERGE_MUTATION, vars);
      return { status: "merged", reason: "", detail: pr.head.sha };
    }
    if (/is in unstable status/iu.test(String(message))) {
      const detail = clean(message);
      core.info(`Auto-merge skipped on #${pr.number}: ${detail}`);
      return { status: "skipped", reason: detail, detail };
    }
    throw error;
  }
}

/** @param {OutcomeInput} params */
async function applyEligibleOutcome({ github, core, pr, gqlPr }) {
  if (gqlPr?.isInMergeQueue) {
    return { status: "already-queued", reason: "", detail: "already in merge queue" };
  }
  const hasMergeQueue = Boolean(gqlPr?.mergeQueue?.id);
  if (hasMergeQueue && gqlPr?.mergeStateStatus === "CLEAN") {
    return enqueuePr(github, {
      pullRequestId: pr.node_id,
      expectedHeadOid: pr.head.sha,
    });
  }
  if (pr.auto_merge) {
    return { status: "already-armed", reason: "", detail: "auto-merge already enabled" };
  }
  return armOrFallbackMerge({ github, core, pr, hasMergeQueue });
}

/**
 * @param {Core} core
 * @param {number} prNumber
 * @param {string | undefined} headSha
 * @param {{ status: string, detail: string }} outcome
 */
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

/** @param {Reconcile} params */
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
