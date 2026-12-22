"use strict";

const path = require("node:path");
const { describeApiFailure } = require(
  path.join(__dirname, "..", "_shared", "describe-api-failure.cjs"),
);

const DEFAULT_WAIT_SECONDS = 480;
const DEFAULT_POLL_SECONDS = 30;
const DEFAULT_MAX_POLL_SECONDS = 60;
const DEFAULT_MAX_405_ATTEMPTS = 12;
const TRANSIENT_HTTP_STATUSES = new Set([500, 502, 503, 504]);
const MAX_TRANSIENT_ATTEMPTS = 3;
const DEFAULT_TRANSIENT_BACKOFF_MS = 2000;
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isTransientError(error) {
  const status = Number(
    error?.status ?? error?.response?.status ?? error?.statusCode,
  );
  return Number.isInteger(status) && TRANSIENT_HTTP_STATUSES.has(status);
}

async function withTransientRetry(fn, sleep, backoffMs) {
  for (let attempt = 1; attempt <= MAX_TRANSIENT_ATTEMPTS; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      if (attempt >= MAX_TRANSIENT_ATTEMPTS || !isTransientError(error)) {
        throw error;
      }
      await sleep(backoffMs * 2 ** (attempt - 1));
    }
  }
}

async function hasActiveCodeOwnerReviewRule({
  github,
  core,
  owner,
  repo,
  branch,
  sleep,
  transientBackoffMs,
}) {
  if (typeof github.request !== "function") return true;
  try {
    const { data: rules } = await withTransientRetry(
      () =>
        github.request("GET /repos/{owner}/{repo}/rules/branches/{branch}", {
          owner,
          repo,
          branch,
        }),
      sleep,
      transientBackoffMs,
    );
    if (!Array.isArray(rules)) return false;
    return rules.some(
      (rule) =>
        rule?.type === "pull_request" &&
        Boolean(rule?.parameters?.require_code_owner_review),
    );
  } catch (error) {
    core.info(
      `Direct squash merge skipped for ${owner}/${repo}:${branch}: ${describeApiFailure("read branch rules", error)}.`,
    );
    return false;
  }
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
  const maxPollSeconds = Number(
    env.DIRECT_MERGE_MAX_POLL_SECONDS ?? DEFAULT_MAX_POLL_SECONDS,
  );
  const max405Attempts = Math.max(
    1,
    Number(env.DIRECT_MERGE_MAX_405_ATTEMPTS ?? DEFAULT_MAX_405_ATTEMPTS),
  );
  const parsedTransientMs = Number(env.DIRECT_MERGE_TRANSIENT_BACKOFF_MS);
  const transientBackoffMs =
    env.DIRECT_MERGE_TRANSIENT_BACKOFF_MS !== undefined &&
    env.DIRECT_MERGE_TRANSIENT_BACKOFF_MS !== "" &&
    Number.isFinite(parsedTransientMs) &&
    parsedTransientMs >= 0
      ? parsedTransientMs
      : DEFAULT_TRANSIENT_BACKOFF_MS;

  const readPull = async () => {
    const { repository } = await withTransientRetry(
      () =>
        github.graphql(
          `query($owner: String!, $repo: String!, $number: Int!) {
            repository(owner: $owner, name: $repo) {
              pullRequest(number: $number) {
                state
                mergeStateStatus
                headRefOid
                baseRefName
                autoMergeRequest { enabledAt }
                mergeQueueEntry { state }
              }
            }
          }`,
          { owner, repo, number: pullNumber },
        ),
      sleep,
      transientBackoffMs,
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
  if (initial?.state === "MERGED") {
    core.setOutput("merged", "true");
    return;
  }
  if (!initial?.headRefOid) {
    core.info(
      `Direct squash merge skipped for ${owner}/${repo}#${pullNumber}: pull request or head oid unavailable.`,
    );
    return;
  }

  const baseBranch = initial.baseRefName || "main";
  const needsBypass = await hasActiveCodeOwnerReviewRule({
    github,
    core,
    owner,
    repo,
    branch: baseBranch,
    sleep,
    transientBackoffMs,
  });
  if (!needsBypass) {
    core.info(
      `No active require_code_owner_review rule on ${owner}/${repo}:${baseBranch}; leaving async auto-merge to merge #${pullNumber}.`,
    );
    return;
  }

  const expectedHeadOid = initial.headRefOid;
  const safePollMs = Math.max(0, pollSeconds) * 1000;
  const safeMaxPollMs = Math.max(
    safePollMs,
    Math.max(0, maxPollSeconds) * 1000,
  );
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
    if (current.mergeQueueEntry) {
      core.info(
        `Pull request entered merge queue; leaving merge queue to complete.`,
      );
      return;
    }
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
    const rawBackoffMs =
      consecutive405 > 0 ? safePollMs * 2 ** (consecutive405 - 1) : safePollMs;
    const backoffMs = Math.min(safeMaxPollMs, rawBackoffMs);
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
