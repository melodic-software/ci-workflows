"use strict";

const { execFileSync, spawnSync } = require("node:child_process");
const { createRetry } = require("./retry.cjs");
const { SYNC_BOT, SYNC_BOT_EMAIL, readSyncSource } = require("./sync-commits.cjs");

const SOURCE_RULE =
  "Rule: a sync PR carries a commit of standards main that is not older than the last one merged here. " +
  "Fix: run Maintenance Sync Standards in melodic-software/standards with dry-run off, which rebuilds this PR from standards main. " +
  "If this PR still names the same commit afterwards, delete the branch chore/standards-sync and run it again. " +
  "Not a fix: a commit or force-push on that branch by hand.";

class SourceError extends Error {}

function git(cwd, ...args) {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (error) {
    throw new Error(`git ${args[0]} failed: ${error.stderr?.trim() || error.message}`);
  }
}

function isAncestor(cwd, older, newer) {
  return spawnSync("git", ["merge-base", "--is-ancestor", older, newer], { cwd }).status === 0;
}

function lastSyncCommit({ workspace, baseRef }) {
  return git(
    workspace,
    "log",
    "-1",
    "--format=%H",
    "--no-mailmap",
    "--fixed-strings",
    `--author=<${SYNC_BOT_EMAIL}>`,
    baseRef,
    "--",
  );
}

async function lastMergedSource(args, mergeCommit) {
  const { github, owner, repo, withRetry } = args;
  const { data: pulls } = await withRetry(
    () =>
      github.rest.repos.listPullRequestsAssociatedWithCommit({
        owner,
        repo,
        commit_sha: mergeCommit,
      }),
    `could not find the pull request that merged ${mergeCommit}`,
  );
  const pull = pulls.find(
    (pr) => pr.merged_at && pr.merge_commit_sha === mergeCommit && pr.user?.login === SYNC_BOT,
  );
  if (!pull) {
    throw new SourceError(`the last sync commit ${mergeCommit} belongs to no merged sync PR`);
  }
  const { source, problems, readError } = await readSyncSource({
    ...args,
    pullNumber: pull.number,
    headSha: pull.head?.sha,
  });
  if (readError) throw readError;
  if (problems.length > 0) {
    throw new SourceError(
      `the last merged sync PR #${pull.number} does not prove its standards commit: ${problems.join("; ")}`,
    );
  }
  return source;
}

async function requireCurrentSource(args) {
  const { source, standardsRoot } = args;
  if (!/^[0-9a-f]{40}$/u.test(source ?? "")) {
    throw new SourceError("no standards commit was read from the sync PR");
  }
  if (source === git(standardsRoot, "rev-parse", "HEAD")) return;
  if (!isAncestor(standardsRoot, source, "HEAD")) {
    throw new SourceError(`standards commit ${source} is not on standards main`);
  }
  const mergeCommit = lastSyncCommit(args);
  if (mergeCommit === "") return;
  const applied = await lastMergedSource(args, mergeCommit);
  if (!isAncestor(standardsRoot, applied, source)) {
    throw new SourceError(
      `standards commit ${source} is older than ${applied}, which this repository already has`,
    );
  }
}

async function checkoutSyncSource(input) {
  const { core, source, standardsRoot } = input;
  const withRetry = createRetry({
    sleep: input.sleep,
    now: input.now,
    log: (message) => core.warning(message),
  });
  try {
    await requireCurrentSource({ ...input, withRetry });
    git(standardsRoot, "checkout", "--quiet", "--detach", source);
  } catch (error) {
    core.setFailed(
      `Sync PR on chore/standards-sync: ${error.message}. ${error instanceof SourceError ? SOURCE_RULE : "Fix: re-run this job."}`,
    );
    return false;
  }
  core.info(`The sync PR was made from standards@${source}.`);
  return true;
}

module.exports = { checkoutSyncSource };
