"use strict";

const fs = require("node:fs");
const path = require("node:path");
const {
  DEPENDABOT_ID,
  SOURCE_CONTROL_PATH,
  gateFailure,
  parseCommitMetadata,
  readStandardsPolicy,
  resolvePolicyInputs,
  standardsNamed,
} = require("./gate.cjs");

function readWorkspacePolicy(workspace, readStandards) {
  let sourceControl = "";
  try {
    sourceControl = fs.readFileSync(
      path.join(workspace, SOURCE_CONTROL_PATH),
      "utf8",
    );
  } catch (error) {
    if (error.code !== "ENOENT") {
      return {
        failure: `${SOURCE_CONTROL_PATH} could not be read: ${error.message}`,
      };
    }
  }
  const named = standardsNamed(sourceControl);
  return named.failure ? named : readStandards();
}

function readLockedRuntime(workspace, lockfile) {
  if (!lockfile) return {};
  try {
    const { packages } = JSON.parse(
      fs.readFileSync(path.join(workspace, lockfile), "utf8"),
    );
    const names = Object.entries(packages)
      .filter(([key, entry]) => key && !entry.dev)
      .map(([key]) => key.split("node_modules/").pop());
    return { names };
  } catch (error) {
    return {
      failure: `${lockfile} is not a readable npm lockfile: ${error.message}`,
    };
  }
}

const CI_STATUS = "CI Status";
const FAILED_CI_CONCLUSIONS = new Set(["failure", "timed_out", "cancelled"]);
const MISSING_WORKFLOWS = /without `?workflows`? permission/iu;
const ALREADY_MERGEABLE = /is in (clean|unstable) status/iu;

const ARM = `mutation($id: ID!, $head: GitObjectID!) {
  enablePullRequestAutoMerge(input: {pullRequestId: $id, expectedHeadOid: $head}) {
    clientMutationId
  }
}`;
const ENQUEUE = `mutation($id: ID!, $head: GitObjectID!) {
  enqueuePullRequest(input: {pullRequestId: $id, expectedHeadOid: $head}) {
    clientMutationId
  }
}`;
const DISARM = `mutation($id: ID!) {
  disablePullRequestAutoMerge(input: {pullRequestId: $id}) { clientMutationId }
}`;
const QUEUE_STATE = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) { isInMergeQueue }
  }
}`;

const isApp = (login, appSlug) =>
  String(login ?? "").replace(/\[bot\]$/u, "") === appSlug;

async function tryRefreshStaleFailedPr({ github, app, repo, core, pr }) {
  if (
    typeof github?.rest?.repos?.compareCommitsWithBasehead !== "function" ||
    !github?.rest?.issues?.listComments ||
    typeof github?.paginate !== "function" ||
    typeof app?.rest?.issues?.createComment !== "function" ||
    !pr.base?.ref
  ) {
    return false;
  }
  try {
    const { data: cmp } = await github.rest.repos.compareCommitsWithBasehead({
      ...repo,
      basehead: `${pr.base.ref}...${pr.head.sha}`,
    });
    const baseSha = String(cmp?.base_commit?.sha ?? "");
    if (!(cmp?.behind_by > 0) || !baseSha) return false;
    const marker = `<!-- automerge-dependabot-rebase: head=${pr.head.sha} base=${baseSha} -->`;
    const comments = await github.paginate(github.rest.issues.listComments, {
      ...repo,
      issue_number: pr.number,
      per_page: 100,
    });
    if (
      comments.some(
        (c) => typeof c?.body === "string" && c.body.includes(marker),
      )
    ) {
      return false;
    }
    await app.rest.issues.createComment({
      ...repo,
      issue_number: pr.number,
      body: `@dependabot rebase\n\n${marker}`,
    });
    core.info(
      `Requested Dependabot rebase on stale failed #${pr.number} (${cmp.behind_by} commit(s) behind ${pr.base.ref} at ${baseSha.slice(0, 7)}).`,
    );
    return true;
  } catch (error) {
    core.warning(
      `Could not request Dependabot rebase for stale failed #${pr.number}: ${error.message}`,
    );
    return false;
  }
}

async function latestCiStatus(github, repo, sha) {
  const runs = await github.paginate(github.rest.checks.listForRef, {
    ...repo,
    ref: sha,
    check_name: CI_STATUS,
    filter: "latest",
    per_page: 100,
  });
  return runs.reduce(
    (newest, run) => (newest?.id > run.id ? newest : run),
    null,
  );
}

function warnArmFailure(core, pr, error) {
  if (MISSING_WORKFLOWS.test(error.message)) {
    core.warning(
      `melodic-release lacks workflows: write, so #${pr.number} was not queued: it changes a workflow file. Enable workflows: write on the melodic-release App and accept it on the installation. (${error.message})`,
    );
  } else {
    core.warning(`Could not queue #${pr.number}: ${error.message}`);
  }
}

async function queueOne({
  github,
  app,
  repo,
  core,
  pr,
  inputs,
  policyFailure,
  appSlug,
}) {
  const disarm = () => app.graphql(DISARM, { id: pr.node_id });
  const enqueue = (variables) => app.graphql(ENQUEUE, variables);
  const commits = await github.paginate(github.rest.pulls.listCommits, {
    ...repo,
    pull_number: pr.number,
    per_page: 100,
  });
  const updates = parseCommitMetadata(
    commits.at(-1)?.commit?.message,
    pr.head.ref,
  );
  let reason = policyFailure;
  if (!reason) {
    const listComments = github?.rest?.issues?.listComments
      ? () =>
          github.paginate(github.rest.issues.listComments, {
            ...repo,
            issue_number: pr.number,
            per_page: 100,
          })
      : async () => [];
    reason =
      updates === null
        ? "its head commit carries no readable Dependabot metadata"
        : await gateFailure({
            pr,
            updates,
            listCommits: async () => commits,
            listComments,
            inputs,
          });
  }
  if (reason) {
    core.notice(`#${pr.number} left alone: ${reason}.`);
    // Only a push by someone without write access turns auto-merge off, so an earlier arm stays:
    // https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/incorporating-changes-from-a-pull-request/automatically-merging-a-pull-request#about-auto-merge
    if (pr.auto_merge) {
      try {
        await disarm();
        core.notice(
          `Disarmed the auto-merge armed on an earlier head of #${pr.number}.`,
        );
      } catch (error) {
        core.warning(
          `Could not disarm #${pr.number}, which fails the gate: ${error.message}`,
        );
        return "failed";
      }
    }
    return "skipped";
  }
  const ci = await latestCiStatus(github, repo, pr.head.sha);
  if (ci?.status !== "completed" || ci.conclusion !== "success") {
    if (
      ci?.status === "completed" &&
      FAILED_CI_CONCLUSIONS.has(ci.conclusion)
    ) {
      await tryRefreshStaleFailedPr({ github, app, repo, core, pr });
    }
    core.notice(
      `#${pr.number} not queued yet: ${CI_STATUS} on ${pr.head.sha} is ${ci ? (ci.conclusion ?? ci.status) : "missing"}.`,
    );
    return "skipped";
  }
  const state = await github.graphql(QUEUE_STATE, {
    ...repo,
    number: pr.number,
  });
  if (state?.repository?.pullRequest?.isInMergeQueue) {
    core.info(`#${pr.number} is already in the merge queue.`);
    return "skipped";
  }
  const variables = { id: pr.node_id, head: pr.head.sha };
  try {
    if (pr.auto_merge && isApp(pr.auto_merge.enabled_by?.login, appSlug)) {
      await enqueue(variables);
    } else {
      if (pr.auto_merge) await disarm();
      try {
        await app.graphql(ARM, variables);
      } catch (error) {
        if (!ALREADY_MERGEABLE.test(error.message)) throw error;
        await enqueue(variables);
      }
    }
  } catch (error) {
    warnArmFailure(core, pr, error);
    return "failed";
  }
  core.info(`Queued #${pr.number} at ${pr.head.sha}.`);
  return "queued";
}

async function runQueue({
  github,
  app,
  context,
  core,
  env,
  readStandards = () => readStandardsPolicy(env),
}) {
  const repo = context.repo;
  const policy = readWorkspacePolicy(env.GITHUB_WORKSPACE, readStandards);
  const locked = readLockedRuntime(
    env.GITHUB_WORKSPACE,
    env.REVIEW_ONLY_LOCKFILE,
  );
  const callerInputs = {
    publisherAllowlist: env.PUBLISHER_ALLOWLIST,
    packageAutoMerge: env.PACKAGE_AUTO_MERGE,
    reviewOnly: locked.names
      ? JSON.stringify(locked.names)
      : env.REVIEW_ONLY_DEPENDENCIES,
  };
  const readFailure = policy.failure ?? locked.failure;
  const resolved = readFailure
    ? { failure: readFailure }
    : resolvePolicyInputs(
        callerInputs,
        policy.text,
        `${repo.owner}/${repo.repo}`,
      );
  const policyFailure = resolved.failure ?? "";
  const inputs = resolved.inputs ?? callerInputs;
  const counts = { queued: 0, skipped: 0, failed: 0 };
  let pulls;
  try {
    pulls = await github.paginate(github.rest.pulls.list, {
      ...repo,
      state: "open",
      per_page: 100,
    });
  } catch (error) {
    const message = `Could not list open pull requests: ${error.message}`;
    core.warning(message);
    core.setFailed?.(message);
    return counts;
  }
  for (const pr of pulls.filter((pull) => pull.user?.id === DEPENDABOT_ID)) {
    try {
      counts[
        await queueOne({
          github,
          app,
          repo,
          core,
          pr,
          inputs,
          policyFailure,
          appSlug: env.APP_SLUG,
        })
      ] += 1;
    } catch (error) {
      core.warning(`Could not check #${pr.number}: ${error.message}`);
      counts.failed += 1;
    }
  }
  const summary = `Dependabot queue: ${counts.queued} queued, ${counts.skipped} skipped, ${counts.failed} failed.`;
  core.notice(summary);
  if (counts.failed > 0) {
    core.setFailed?.(summary);
  }
  return counts;
}

async function checkOpenDependabotPrs({ github, context, core }) {
  const pulls = await github.paginate(github.rest.pulls.list, {
    ...context.repo,
    state: "open",
    per_page: 100,
  });
  const hasOpen = pulls.some((pr) => pr?.user?.id === DEPENDABOT_ID);
  core.setOutput("has-open-dependabot-prs", String(hasOpen));
  return hasOpen;
}

async function runQueueWithBudget({
  github,
  getOctokit,
  context,
  core,
  env = process.env,
}) {
  const budget = require(
    path.join(__dirname, "..", "report-api-budget", "api-budget.cjs"),
  );
  const app = getOctokit(env.APP_TOKEN);
  budget.watch(github, "github-token");
  budget.watch(app, "release-app-token");
  return await runQueue({ github, app, context, core, env });
}

module.exports = { checkOpenDependabotPrs, runQueue, runQueueWithBudget };
