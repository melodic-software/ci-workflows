import fs from "node:fs";
import process from "node:process";

const STICKY_MARKER = "<!-- automation-run-mutation-tests -->";
const TRUSTED_LOGINS = new Set([
  "github-actions[bot]",
  "github-actions",
  "melodic-automation-lanes[bot]",
  "melodic-automation-lanes",
]);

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

  let existingId = null;
  for (let page = 1; page <= 5; page += 1) {
    const { data } = await github.rest.issues.listComments({
      owner,
      repo,
      issue_number: targetNumber,
      per_page: 100,
      page,
    });
    const list = Array.isArray(data) ? data : [];
    for (const comment of list) {
      const login = comment.user?.login || "";
      if (
        TRUSTED_LOGINS.has(login) &&
        typeof comment.body === "string" &&
        comment.body.includes(STICKY_MARKER)
      ) {
        existingId = comment.id;
      }
    }
    if (list.length < 100) break;
  }

  if (existingId !== null) {
    await github.rest.issues.updateComment({
      owner,
      repo,
      comment_id: existingId,
      body: commentBody,
    });
    core.setOutput("published-comment-id", String(existingId));
    return;
  }

  const { data: created } = await github.rest.issues.createComment({
    owner,
    repo,
    issue_number: targetNumber,
    body: commentBody,
  });
  core.setOutput("published-comment-id", String(created.id));
}
