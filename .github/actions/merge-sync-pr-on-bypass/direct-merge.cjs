"use strict";

const path = require("node:path");
const { describeApiFailure } = require(
  path.join(__dirname, "..", "_shared", "describe-api-failure.cjs"),
);

const DEFAULT_WAIT_SECONDS = 60;
const DEFAULT_POLL_SECONDS = 20;
const DEFAULT_MAX_405_ATTEMPTS = 3;
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
    return "merged";
  } catch (error) {
    if (error?.status === 405) return "not-ready";
    core.info(
      `Direct squash merge skipped for ${owner}/${repo}#${pullNumber}: ${describeApiFailure("direct squash merge", error)}.`,
    );
    return "stopped";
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
  const max405Attempts = Math.max(
    1,
    Number(env.DIRECT_MERGE_MAX_405_ATTEMPTS ?? DEFAULT_MAX_405_ATTEMPTS),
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
  let consecutive405 = 0;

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

    if (
      current.mergeStateStatus === "BLOCKED" ||
      current.mergeStateStatus === "CLEAN"
    ) {
      const outcome = await tryDirectSquashMerge({
        github,
        core,
        owner,
        repo,
        pullNumber,
        expectedHeadOid,
      });
      if (outcome === "merged") {
        core.setOutput("merged", "true");
        return;
      }
      if (outcome === "stopped") return;
      consecutive405 += 1;
      if (consecutive405 >= max405Attempts) {
        core.info(
          `Direct squash merge returned HTTP 405 ${consecutive405} times on ${owner}/${repo}#${pullNumber}; auto-merge stays armed.`,
        );
        return;
      }
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      core.info(
        `Timed out waiting for required checks on ${owner}/${repo}#${pullNumber}; auto-merge stays armed.`,
      );
      return;
    }
    const backoffMs =
      consecutive405 > 0 ? safePollMs * 2 ** (consecutive405 - 1) : safePollMs;
    await sleep(Math.min(backoffMs, remainingMs));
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
