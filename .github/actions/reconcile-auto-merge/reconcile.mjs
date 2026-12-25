import fs from "node:fs";
import process from "node:process";

import { mergeActionOptions } from "../../scripts/merge-action-options.mts";
import { maybePostStaleNeedsHumanDequeueDiagnostic } from "./stale-hold-diagnostic.mjs";

const DEPENDABOT_ID = 49699333;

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

export function resolveMergeRoute(mergeMode, pullRequest) {
  if (mergeMode === "dependabot") return "dependabot";
  if (mergeMode === "agent") return "agent";
  return pullRequest?.author?.databaseId === DEPENDABOT_ID ? "dependabot" : "agent";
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

export function clean(value) {
  return String(value ?? "")
    .replaceAll(/[\r\n|]+/gu, " ")
    .trim();
}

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

async function mutateOrFail({ github, core, env, mutation, failure }) {
  try {
    return await github.graphql(mutation, JSON.parse(env.MUTATION_INPUT));
  } catch (error) {
    await writeFailureSummary(core, `${failure}: PR #${env.PR_NUMBER}`, error.message);
    throw error;
  }
}

export async function fetchState({ github, context, core, env: rawEnv = process.env }) {
  const env = resolveReconcileEnv(rawEnv);
  const variables = {
    owner: context.repo.owner,
    repo: context.repo.repo,
    number: Number(env.PR_NUMBER),
  };
  const gql = await github.graphql(FETCH_STATE_QUERY, variables);
  const pullRequest = gql?.repository?.pullRequest || null;
  if (pullRequest?.reviewThreads) {
    let conn = pullRequest.reviewThreads;
    const allNodes = [...(conn.nodes || [])];
    for (let page = 1; page < MAX_REVIEW_THREAD_PAGES; page += 1) {
      if (!conn?.pageInfo?.hasNextPage || !conn?.pageInfo?.endCursor) break;
      const next = await github.graphql(FETCH_THREADS_PAGE_QUERY, {
        ...variables,
        cursor: conn.pageInfo.endCursor,
      });
      conn = next?.repository?.pullRequest?.reviewThreads;
      if (!conn) break;
      allNodes.push(...(conn.nodes || []));
    }
    pullRequest.reviewThreads = {
      ...pullRequest.reviewThreads,
      pageInfo: conn?.pageInfo ?? pullRequest.reviewThreads.pageInfo,
      nodes: allNodes,
    };
  }
  fs.writeFileSync(
    env.PAYLOAD_FILE,
    JSON.stringify({
      mergeEnabled: env.MERGE_ENABLED === "true",
      pipelineOutcome:
        env.BASE_REF && pullRequest?.baseRefName !== env.BASE_REF
          ? "fail"
          : env.PIPELINE_OUTCOME || "",
      verifyHold: env.VERIFY_HOLD === "true",
      headSha: env.HEAD_SHA || "",
      pullRequest,
    }),
    "utf8",
  );
  core?.setOutput("merge-route", resolveMergeRoute(env.MERGE_MODE, pullRequest));
}

export async function arm({ github, core, env: rawEnv = process.env }) {
  const env = resolveReconcileEnv(rawEnv);
  let status = "armed";
  let detail = "";
  try {
    const res = await github.graphql(ENABLE_AUTO_MERGE_MUTATION, JSON.parse(env.MUTATION_INPUT));
    detail = res?.enablePullRequestAutoMerge?.pullRequest?.autoMergeRequest?.enabledAt || "pending";
  } catch (error) {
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

export async function enqueue({ github, core, env: rawEnv = process.env }) {
  const env = resolveReconcileEnv(rawEnv);
  const res = await mutateOrFail({
    github,
    core,
    env,
    mutation: ENQUEUE_MUTATION,
    failure: "Merge Queue Enqueue Failed",
  });
  const detail = res?.enqueuePullRequest?.mergeQueueEntry?.id || "enqueued";
  core.setOutput("auto-merge-status", "enqueued");
  await writeOutcomeSummary(core, `Merge Queue Enqueued: PR #${env.PR_NUMBER}`, [
    ["Status", "`enqueued`"],
    ["Head SHA", `\`${env.HEAD_SHA}\``],
    ["Entry", detail],
  ]);
}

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

export async function dequeue({ github, context, core, env: rawEnv = process.env }) {
  const env = resolveReconcileEnv(rawEnv);
  await mutateOrFail({
    github,
    core,
    env,
    mutation: DEQUEUE_MUTATION,
    failure: "Merge Queue Dequeue Failed",
  });
  await maybePostStaleNeedsHumanDequeueDiagnostic({
    github,
    context,
    core,
    env,
  });
  core.setOutput("auto-merge-status", "dequeued");
  await writeOutcomeSummary(core, `Merge Queue Dequeued: PR #${env.PR_NUMBER}`, [
    ["Status", "`dequeued`"],
    ["Head SHA", `\`${env.HEAD_SHA}\``],
    ["Reason", clean(env.AUTO_MERGE_REASON)],
  ]);
}

export async function disarm({ github, core, env: rawEnv = process.env }) {
  const env = resolveReconcileEnv(rawEnv);
  let status = "disarmed";
  let detail = clean(env.AUTO_MERGE_REASON);
  try {
    await github.graphql(DISABLE_AUTO_MERGE_MUTATION, JSON.parse(env.MUTATION_INPUT));
  } catch (error) {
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
