import fs from "node:fs";
import process from "node:process";

import { upsertStickyComment } from "#automation-core/code-hosting";

const STICKY_MARKER = "<!-- automation-run-mutation-tests -->";

const isPositive = (value) => Number.isInteger(value) && value > 0;

async function findOpenPullRequest({ github, owner, repo, commitSha }) {
  const list = github?.rest?.repos?.listPullRequestsAssociatedWithCommit;
  if (!commitSha || typeof list !== "function") return null;
  try {
    const { data } = await github.rest.repos.listPullRequestsAssociatedWithCommit({
      owner,
      repo,
      commit_sha: commitSha,
      per_page: 5,
    });
    const open = (Array.isArray(data) ? data : []).find((pr) => pr?.state === "open");
    return isPositive(open?.number) ? open.number : null;
  } catch {
    return null;
  }
}

async function resolveTargetNumber({ github, owner, repo, context, env }) {
  const named = [
    env.TARGET_ISSUE_OR_PR_NUMBER,
    env.PR_NUMBER,
    env.ISSUE_NUMBER,
    context?.payload?.pull_request?.number,
    context?.payload?.issue?.number,
    context?.issue?.number,
  ].find(Boolean);
  const explicit = Number.parseInt(named, 10);
  if (isPositive(explicit)) return explicit;
  const commitSha = env.HEAD_SHA || context?.sha || "";
  return findOpenPullRequest({ github, owner, repo, commitSha });
}

export async function publishMutationReport({ github, context, core, env = process.env }) {
  const { owner, repo } = context.repo;
  const commentBody =
    env.COMMENT_BODY ||
    (env.SUMMARY_FILE && fs.existsSync(env.SUMMARY_FILE)
      ? fs.readFileSync(env.SUMMARY_FILE, "utf8")
      : "");
  if (commentBody && env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `${commentBody}\n`);
  }

  const targetNumber = await resolveTargetNumber({
    github,
    owner,
    repo,
    context,
    env,
  });
  if (!Number.isInteger(targetNumber) || targetNumber <= 0 || !commentBody) {
    core.setOutput("published-comment-id", "");
    core.setOutput("target-number", "");
    return;
  }
  core.setOutput("target-number", String(targetNumber));

  const { id } = await upsertStickyComment({
    github,
    repo: { owner, repo },
    issueNumber: targetNumber,
    body: commentBody,
    markers: [STICKY_MARKER],
    requireBotType: false,
    maxPages: 5,
  });
  core.setOutput("published-comment-id", id === null ? "" : String(id));
}
