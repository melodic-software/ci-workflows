// @ts-check
import fs from "node:fs";
import process from "node:process";

import { DEPENDABOT_USER_ID } from "#automation-core/code-hosting";

import { mergeActionOptions } from "../../scripts/merge-action-options.mts";
import { maybePostStaleNeedsHumanDequeueDiagnostic } from "./stale-hold-diagnostic.mjs";

/** @import { Core, Step, WithContext, Dequeue, PullState, StateResponse, MutationResponse, MutationVariables } from "./types.ts" */
/** @typedef {NonNullable<PullState["reviewThreads"]>} Threads */

const RECONCILE_OPTION_SPECS = [
  { key: "pr-number", envVar: "PR_NUMBER", defaultValue: "" },
  { key: "head-sha", envVar: "HEAD_SHA", defaultValue: "" },
  { key: "base-ref", envVar: "BASE_REF", defaultValue: "" },
  { key: "pipeline-outcome", envVar: "PIPELINE_OUTCOME", defaultValue: "" },
  { key: "verify-hold", envVar: "VERIFY_HOLD", defaultValue: "false" },
  { key: "merge-enabled", envVar: "MERGE_ENABLED", defaultValue: "true" },
  { key: "is-fork", envVar: "IS_FORK", defaultValue: "false" },
  { key: "is-draft", envVar: "IS_DRAFT", defaultValue: "false" },
  { key: "merge-mode", envVar: "MERGE_MODE", defaultValue: "auto" },
  { key: "dependabot-review-enabled", envVar: "DEPENDABOT_REVIEW_ENABLED", defaultValue: "" },
  { key: "package-auto-merge", envVar: "PACKAGE_AUTO_MERGE", defaultValue: "true" },
  { key: "review-only-dependencies", envVar: "REVIEW_ONLY_DEPENDENCIES", defaultValue: "[]" },
  { key: "publisher-allowlist", envVar: "PUBLISHER_ALLOWLIST", defaultValue: "" },
  { key: "standards-ref", envVar: "STANDARDS_REF", defaultValue: "main" },
];

/** @param {string | undefined} mergeMode @param {PullState | null} pullRequest */
export function resolveMergeRoute(mergeMode, pullRequest) {
  if (mergeMode === "dependabot") return "dependabot";
  if (mergeMode === "agent") return "agent";
  return pullRequest?.author?.databaseId === DEPENDABOT_USER_ID ? "dependabot" : "agent";
}

export function resolveReconcileEnv(rawEnv = process.env) {
  return mergeActionOptions({
    env: rawEnv,
    specs: RECONCILE_OPTION_SPECS,
    forbiddenKeys: ["token"],
  });
}

const FETCH_STATE_QUERY = `
  query($owner: String!, $repo: String!, $number: Int!) {
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $number) {
        id state isDraft isCrossRepository headRefOid baseRefName
        author { login ... on Bot { databaseId } }
        mergeable mergeStateStatus isInMergeQueue
        mergeQueue { id }
        headRepository { nameWithOwner }
        baseRepository { nameWithOwner }
        autoMergeRequest { enabledAt }
        labels(first: 100) { pageInfo { hasNextPage } nodes { name } }
        reviewThreads(first: 100) { totalCount pageInfo { hasNextPage endCursor } nodes { isResolved } }
      }
    }
  }
`;

const FETCH_THREADS_PAGE_QUERY = `
  query($owner: String!, $repo: String!, $number: Int!, $cursor: String) {
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $number) {
        reviewThreads(first: 100, after: $cursor) {
          pageInfo { hasNextPage endCursor }
          nodes { isResolved }
        }
      }
    }
  }
`;

const MAX_REVIEW_THREAD_PAGES = 20;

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

const ALREADY_QUEUED = /already in the queue/iu;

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
      pullRequest {
        number
      }
    }
  }
`;

/** @param {unknown} value */
export function clean(value) {
  return String(value ?? "")
    .replaceAll(/[\r\n|]+/gu, " ")
    .trim();
}

/** @param {Core} core @param {string} heading @param {unknown} message */
async function writeFailureSummary(core, heading, message) {
  await core.summary
    .addHeading(heading, 4)
    .addTable([
      [
        { data: "Status", header: true },
        { data: "Error", header: true },
      ],
      ["`failed`", clean(message)],
    ])
    .write();
}

/** @param {Core} core @param {string} heading @param {string[][]} rows */
async function writeOutcomeSummary(core, heading, rows) {
  await core.summary
    .addHeading(heading, 4)
    .addTable([
      [
        { data: "Field", header: true },
        { data: "Value", header: true },
      ],
      ...rows,
    ])
    .write();
}

/** @param {NodeJS.ProcessEnv} env @returns {MutationVariables} */
function mutationInput(env) {
  return JSON.parse(String(env.MUTATION_INPUT));
}

/**
 * @template Result
 * @param {Core} core @param {NodeJS.ProcessEnv} env @param {string} failure
 * @param {() => Promise<Result>} send
 */
async function orFailureSummary(core, env, failure, send) {
  try {
    return await send();
  } catch (cause) {
    const error = /** @type {Error} */ (cause);
    await writeFailureSummary(core, `${failure}: PR #${env.PR_NUMBER}`, error.message);
    throw error;
  }
}

/**
 * @param {Step & { env: NodeJS.ProcessEnv, mutation: string, failure: string }} params
 * @returns {Promise<MutationResponse>}
 */
function mutateOrFail({ github, core, env, mutation, failure }) {
  return orFailureSummary(core, env, failure, () => github.graphql(mutation, mutationInput(env)));
}

/**
 * @param {Step["github"]} github @param {{ owner: string, repo: string, number: number }} variables
 * @param {Threads} first @returns {Promise<Threads>}
 */
async function readAllThreads(github, variables, first) {
  const nodes = [...(first.nodes || [])];
  /** @type {Threads | undefined} */
  let last = first;
  for (let page = 1; page < MAX_REVIEW_THREAD_PAGES; page += 1) {
    /** @type {Threads["pageInfo"]} */
    const pageInfo = last.pageInfo;
    if (!pageInfo?.hasNextPage || !pageInfo.endCursor) break;
    /** @type {StateResponse} */
    const next = await github.graphql(FETCH_THREADS_PAGE_QUERY, {
      ...variables,
      cursor: pageInfo.endCursor,
    });
    last = next?.repository?.pullRequest?.reviewThreads;
    if (!last) break;
    nodes.push(...(last.nodes || []));
  }
  return { ...first, pageInfo: last?.pageInfo ?? first.pageInfo, nodes };
}

/** @param {WithContext & Omit<Step, "core"> & { core?: Core }} params */
export async function fetchState({ github, context, core, env: rawEnv = process.env }) {
  const env = resolveReconcileEnv(rawEnv);
  const variables = {
    owner: context.repo.owner,
    repo: context.repo.repo,
    number: Number(env.PR_NUMBER),
  };
  /** @type {StateResponse} */
  const gql = await github.graphql(FETCH_STATE_QUERY, variables);
  const pullRequest = gql?.repository?.pullRequest || null;
  if (pullRequest?.reviewThreads) {
    pullRequest.reviewThreads = await readAllThreads(github, variables, pullRequest.reviewThreads);
  }
  const baseChanged = env.BASE_REF && pullRequest?.baseRefName !== env.BASE_REF;
  fs.writeFileSync(
    /** @type {string} */ (env.PAYLOAD_FILE),
    JSON.stringify({
      mergeEnabled: env.MERGE_ENABLED === "true",
      pipelineOutcome: baseChanged ? "fail" : env.PIPELINE_OUTCOME || "",
      verifyHold: env.VERIFY_HOLD === "true",
      headSha: env.HEAD_SHA || "",
      pullRequest,
    }),
    "utf8",
  );
  core?.setOutput("merge-route", resolveMergeRoute(env.MERGE_MODE, pullRequest));
}

/** @param {Step} params */
export async function arm({ github, core, env: rawEnv = process.env }) {
  const env = resolveReconcileEnv(rawEnv);
  let status = "armed";
  let detail = "";
  try {
    /** @type {MutationResponse} */
    const res = await github.graphql(ENABLE_AUTO_MERGE_MUTATION, mutationInput(env));
    detail = res?.enablePullRequestAutoMerge?.pullRequest?.autoMergeRequest?.enabledAt || "pending";
  } catch (cause) {
    const error = /** @type {Error} */ (cause);
    if (!/is in (clean|unstable) status/iu.test(error.message)) {
      await writeFailureSummary(core, `Auto-Merge Failed: PR #${env.PR_NUMBER}`, error.message);
      throw error;
    }
    status = "skipped";
    detail = clean(error.message);
    core.info(`Auto-merge skipped on #${env.PR_NUMBER}: ${detail}`);
  }
  core.setOutput("auto-merge-status", status);
  await writeOutcomeSummary(core, `Auto-Merge: PR #${env.PR_NUMBER}`, [
    ["Status", `\`${status}\``],
    ["Merge method", "`SQUASH`"],
    ["Head SHA", `\`${env.HEAD_SHA}\``],
    ["Detail", detail],
  ]);
}

/**
 * A person or another run may queue the pull request after the read, and that is the wanted result.
 * @param {Step["github"]} github @param {MutationVariables} variables
 */
export async function enqueuePullRequest(github, variables) {
  try {
    /** @type {MutationResponse} */
    const res = await github.graphql(ENQUEUE_MUTATION, variables);
    return res?.enqueuePullRequest?.mergeQueueEntry?.id || "enqueued";
  } catch (cause) {
    const message = clean(/** @type {Error} */ (cause).message);
    if (!ALREADY_QUEUED.test(message)) throw cause;
    return message;
  }
}

/** @param {Step} params */
export async function enqueue({ github, core, env: rawEnv = process.env }) {
  const env = resolveReconcileEnv(rawEnv);
  const detail = await orFailureSummary(core, env, "Merge Queue Enqueue Failed", () =>
    enqueuePullRequest(github, mutationInput(env)),
  );
  core.setOutput("auto-merge-status", "enqueued");
  await writeOutcomeSummary(core, `Merge Queue Enqueued: PR #${env.PR_NUMBER}`, [
    ["Status", "`enqueued`"],
    ["Head SHA", `\`${env.HEAD_SHA}\``],
    ["Entry", detail],
  ]);
}

/** @param {Step} params */
export async function merge({ github, core, env: rawEnv = process.env }) {
  const env = resolveReconcileEnv(rawEnv);
  await mutateOrFail({
    github,
    core,
    env,
    mutation: MERGE_MUTATION,
    failure: "Squash-Merge Failed",
  });
  core.setOutput("auto-merge-status", "merged");
  await writeOutcomeSummary(core, `Squash-Merged: PR #${env.PR_NUMBER}`, [
    ["Status", "`merged`"],
    ["Merge method", "`SQUASH`"],
    ["Head SHA", `\`${env.HEAD_SHA}\``],
  ]);
}

/** @param {Dequeue} params */
export async function dequeue({ github, context, core, env: rawEnv = process.env }) {
  const env = resolveReconcileEnv(rawEnv);
  await mutateOrFail({
    github,
    core,
    env,
    mutation: DEQUEUE_MUTATION,
    failure: "Merge Queue Dequeue Failed",
  });
  await maybePostStaleNeedsHumanDequeueDiagnostic({ github, context, core, env });
  core.setOutput("auto-merge-status", "dequeued");
  await writeOutcomeSummary(core, `Merge Queue Dequeued: PR #${env.PR_NUMBER}`, [
    ["Status", "`dequeued`"],
    ["Head SHA", `\`${env.HEAD_SHA}\``],
    ["Reason", clean(env.AUTO_MERGE_REASON)],
  ]);
}

/** @param {Step} params */
export async function disarm({ github, core, env: rawEnv = process.env }) {
  const env = resolveReconcileEnv(rawEnv);
  let status = "disarmed";
  let detail = clean(env.AUTO_MERGE_REASON);
  try {
    await github.graphql(DISABLE_AUTO_MERGE_MUTATION, mutationInput(env));
  } catch (cause) {
    const error = /** @type {Error} */ (cause);
    if (!/Resource not accessible by integration/iu.test(error.message)) {
      await writeFailureSummary(
        core,
        `Auto-Merge Disarm Failed: PR #${env.PR_NUMBER}`,
        error.message,
      );
      throw error;
    }
    status = "skipped";
    detail = clean(error.message);
    core.info(`Auto-merge disarm skipped on #${env.PR_NUMBER}: ${detail}`);
  }
  core.setOutput("auto-merge-status", status);
  await writeOutcomeSummary(core, `Auto-Merge Disarmed: PR #${env.PR_NUMBER}`, [
    ["Status", `\`${status}\``],
    ["Head SHA", `\`${env.HEAD_SHA}\``],
    ["Reason", detail],
  ]);
}
