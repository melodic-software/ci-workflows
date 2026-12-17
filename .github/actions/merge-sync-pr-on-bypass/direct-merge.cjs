"use strict";

const path = require("node:path");
const { describeApiFailure } = require(
  path.join(__dirname, "..", "_shared", "describe-api-failure.cjs"),
);

const DEFAULT_WAIT_SECONDS = 360;
const DEFAULT_POLL_SECONDS = 20;
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function statusRollupState(pull) {
  return pull?.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state ?? null;
}

async function tryDirectSquashMerge({
  github,
  core,
  owner,
  repo,
  pullNumber,
  expectedHeadOid,
}) {
  try {
    await github.rest.pulls.merge({
      owner,
      repo,
      pull_number: pullNumber,
      merge_method: "squash",
      sha: expectedHeadOid,
    });
    core.info(
      `Directly merged ${owner}/${repo}#${pullNumber} at ${expectedHeadOid} via ruleset bypass.`,
    );
    return true;
  } catch (error) {
    core.info(
      `Direct squash merge skipped for ${owner}/${repo}#${pullNumber}: ${describeApiFailure("direct squash merge", error)}.`,
    );
    return false;
  }
}

async function mergeSyncPrOnBypass({
  github,
  core,
  env = process.env,
  sleep = defaultSleep,
}) {
  core.setOutput("merged", "false");
  const owner = env.OWNER;
  const repo = env.REPO;
  const pullNumber = Number(env.PR_NUMBER);
  const waitSeconds = Number(
    env.DIRECT_MERGE_WAIT_SECONDS ?? DEFAULT_WAIT_SECONDS,
  );
  const pollSeconds = Number(
    env.DIRECT_MERGE_POLL_SECONDS ?? DEFAULT_POLL_SECONDS,
  );

  const readPull = async () => {
    const { repository } = await github.graphql(
      `query($owner: String!, $repo: String!, $number: Int!) {
        repository(owner: $owner, name: $repo) {
          pullRequest(number: $number) {
            state
            mergeStateStatus
            headRefOid
            autoMergeRequest { enabledAt }
            commits(last: 1) {
              nodes {
                commit {
                  statusCheckRollup { state }
                }
              }
            }
          }
        }
      }`,
      { owner, repo, number: pullNumber },
    );
    return repository?.pullRequest;
  };

  let initial;
  try {
    initial = await readPull();
  } catch (error) {
    core.info(
      `Direct squash merge skipped for ${owner}/${repo}#${pullNumber}: ${describeApiFailure("read pull request", error)}.`,
    );
    return;
  }
  if (!initial?.headRefOid) {
    core.info(
      `Direct squash merge skipped for ${owner}/${repo}#${pullNumber}: pull request or head oid unavailable.`,
    );
    return;
  }

  const expectedHeadOid = initial.headRefOid;
  const safePollMs = Math.max(0, pollSeconds) * 1000;
  const deadline = Date.now() + Math.max(0, waitSeconds) * 1000;
  let current = initial;

  for (;;) {
    if (!current) return;
    if (current.state === "MERGED") {
      core.setOutput("merged", "true");
      return;
    }
    if (current.state && current.state !== "OPEN") return;
    if (current.headRefOid !== expectedHeadOid) return;
    if (!current.autoMergeRequest) {
      core.info(
        `Auto-merge is no longer enabled on ${owner}/${repo}#${pullNumber}; skipping direct merge.`,
      );
      return;
    }

    const rollup = statusRollupState(current);
    if (rollup === "FAILURE" || rollup === "ERROR") {
      core.info(
        `Checks on ${owner}/${repo}#${pullNumber} concluded ${rollup}; leaving auto-merge armed without direct merge.`,
      );
      return;
    }
    if (
      rollup === "SUCCESS" &&
      (current.mergeStateStatus === "BLOCKED" ||
        current.mergeStateStatus === "CLEAN")
    ) {
      const merged = await tryDirectSquashMerge({
        github,
        core,
        owner,
        repo,
        pullNumber,
        expectedHeadOid,
      });
      if (merged) core.setOutput("merged", "true");
      return;
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      core.info(
        `Timed out waiting for checks on ${owner}/${repo}#${pullNumber}; auto-merge stays armed.`,
      );
      return;
    }
    await sleep(Math.min(safePollMs, remainingMs));
    try {
      current = await readPull();
    } catch (error) {
      core.info(
        `Direct squash merge poll stopped for ${owner}/${repo}#${pullNumber}: ${describeApiFailure("read pull request", error)}.`,
      );
      return;
    }
  }
}

module.exports = { mergeSyncPrOnBypass };
