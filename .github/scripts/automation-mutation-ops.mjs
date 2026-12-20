import fs from "node:fs";
import process from "node:process";
import { upsertStickyComment } from "#automation-core/code-hosting";

const STICKY_MARKER = "<!-- automation-run-mutation-tests -->";

async function resolveTargetNumber({ github, owner, repo, context, env }) {
  const explicit = Number.parseInt(
    env.TARGET_ISSUE_OR_PR_NUMBER ||
      env.PR_NUMBER ||
      env.ISSUE_NUMBER ||
      String(context?.payload?.pull_request?.number || "") ||
      String(context?.payload?.issue?.number || "") ||
      String(context?.issue?.number || ""),
    10,
  );
  if (Number.isInteger(explicit) && explicit > 0) {
    return explicit;
  }
  const commitSha = env.HEAD_SHA || context?.sha || "";
  if (
    commitSha &&
    typeof github?.rest?.repos?.listPullRequestsAssociatedWithCommit ===
      "function"
  ) {
    try {
      const { data } =
        await github.rest.repos.listPullRequestsAssociatedWithCommit({
          owner,
          repo,
          commit_sha: commitSha,
          per_page: 5,
        });
      const prs = Array.isArray(data) ? data : [];
      const preferred = prs.find((pr) => pr?.state === "open") ?? prs[0];
      if (
        preferred &&
        Number.isInteger(preferred.number) &&
        preferred.number > 0
      ) {
        return preferred.number;
      }
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Upsert a sticky `<!-- automation-run-mutation-tests -->` survivor report
 * on the triggering PR/issue (or commit-associated PR), and append to job summary.
 */
export async function publishMutationReport({
  github,
  context,
  core,
  env = process.env,
}) {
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
