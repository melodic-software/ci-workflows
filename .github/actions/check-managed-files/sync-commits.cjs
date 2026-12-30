"use strict";

const { DEPENDABOT_USER_ID, WEB_FLOW_USER_ID } = require("#automation-core/code-hosting");
const { createRetry } = require("./retry.cjs");

const SYNC_BOT = "melodic-standards-sync[bot]";
const SYNC_BOT_EMAIL = "300666570+melodic-standards-sync[bot]@users.noreply.github.com";
const GITHUB_COMMITTER = "web-flow";
// pulls/{n}/commits lists at most 250 commits, so a list that long may be cut:
// https://docs.github.com/en/rest/pulls/pulls#list-commits-on-a-pull-request
const COMMIT_LIST_CAP = 250;
const SYNC_MESSAGE = /^chore: sync standards components \(([0-9a-f]{40})\)$/u;
const RERUN = "Re-run the standards sync to regenerate this PR; do not hand-edit a sync PR.";
const COMMITS_UNREAD =
  "The commits of this sync PR could not be read, so nothing was checked. Fix: re-run this job. If it fails again, correct the cause named above. Not a fix: hand-editing the sync PR or removing this check.";

function signatureProblems(commit) {
  const verification = commit.commit?.verification ?? {};
  if (verification.verified === true && verification.reason === "valid") {
    return [];
  }
  return [
    `signature verified=${verification.verified === true}, reason ${verification.reason ?? "(none)"}`,
  ];
}

function syncCommitProblems(commit) {
  const author = commit.author?.login ?? "(no GitHub account)";
  const email = commit.commit?.author?.email ?? "(none)";
  const committer = commit.committer?.login ?? "(no GitHub account)";
  const found = [];
  if (author !== SYNC_BOT) found.push(`author ${author}, not ${SYNC_BOT}`);
  if (email !== SYNC_BOT_EMAIL) found.push(`author email ${email}`);
  if (committer !== GITHUB_COMMITTER) {
    found.push(`committer ${committer}, not ${GITHUB_COMMITTER}`);
  }
  found.push(...signatureProblems(commit));
  return found;
}

function recordedSource(commit) {
  return SYNC_MESSAGE.exec(commit?.commit?.message ?? "")?.[1] ?? null;
}

function dependabotCommitProblems(commit) {
  const author = commit.author?.id ?? "(no GitHub account)";
  const committer = commit.committer?.id ?? "(no GitHub account)";
  const found = [];
  if (author !== DEPENDABOT_USER_ID) {
    found.push(`author id ${author}, not ${DEPENDABOT_USER_ID} (dependabot[bot])`);
  }
  if (committer !== WEB_FLOW_USER_ID) {
    found.push(`committer id ${committer}, not ${WEB_FLOW_USER_ID} (web-flow)`);
  }
  found.push(...signatureProblems(commit));
  return found;
}

function checkCommits(commits, headSha, commitProblems) {
  if (commits.length === 0) return ["the PR lists no commits"];
  const problems = [];
  if (commits.length >= COMMIT_LIST_CAP) {
    problems.push(
      `the PR lists ${commits.length} commits, the API cap, so the list may be incomplete`,
    );
  }
  for (const commit of commits) {
    for (const problem of commitProblems(commit)) {
      problems.push(`commit ${commit.sha}: ${problem}`);
    }
  }
  const head = commits.at(-1);
  if (head.sha !== headSha) {
    problems.push(`the last listed commit ${head.sha} is not the checked head ${headSha}`);
  }
  return problems;
}

async function readCommits(
  { github, core, owner, repo, pullNumber, headSha, sleep, now, withRetry },
  commitProblems,
) {
  const retry = withRetry ?? createRetry({ sleep, now, log: (message) => core.warning(message) });
  let commits;
  try {
    commits = await retry(
      () =>
        github.paginate(github.rest.pulls.listCommits, {
          owner,
          repo,
          pull_number: pullNumber,
          per_page: 100,
        }),
      "could not list the PR's commits",
    );
  } catch (error) {
    return { commits: [], problems: [error.message], readError: error };
  }
  return { commits, problems: checkCommits(commits, headSha, commitProblems) };
}

async function readSyncSource(args) {
  const { commits, problems, readError } = await readCommits(args, syncCommitProblems);
  const source = recordedSource(commits.at(-1));
  if (problems.length === 0 && source === null) {
    problems.push(`commit ${args.headSha}: its message names no standards commit`);
  }
  return { source, problems, readError };
}

async function verifySyncCommits(args) {
  const { source, problems, readError } = await readSyncSource(args);
  if (problems.length === 0) {
    args.core.setOutput("sync-source", source);
    return true;
  }
  for (const problem of problems) args.core.error(problem);
  args.core.setFailed(
    readError
      ? COMMITS_UNREAD
      : `Sync PR commits are not all the sync App's (${problems.length} problem(s) above). ${RERUN}`,
  );
  return false;
}

async function dependabotMode(args) {
  const { problems } = await readCommits(args, dependabotCommitProblems);
  if (problems.length === 0) {
    args.core.info("Every PR commit is a verified Dependabot commit: skip.");
    return "skip";
  }
  for (const problem of problems) args.core.warning(problem);
  args.core.info(
    "Not every PR commit is a verified Dependabot commit: checking for managed-file hand-edits.",
  );
  return "hand-edit";
}

module.exports = {
  SYNC_BOT,
  SYNC_BOT_EMAIL,
  dependabotMode,
  readSyncSource,
  recordedSource,
  verifySyncCommits,
};
