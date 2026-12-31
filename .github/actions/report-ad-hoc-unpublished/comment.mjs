import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { parseClosesIssue, parseIssueArtifactRef } from "#automation-core/capabilities/ad-hoc";
import { buildGithubApiHeaders } from "#automation-core/code-hosting";
import { sanitizeProseLine } from "#automation-core/presentation";

const AD_HOC_USER_AGENT = "melodic-ci-workflows-ad-hoc-agent";

function startingIssueNumber(env) {
  const { issueNumber } = parseClosesIssue(env.CLOSES_ISSUE);
  if (issueNumber !== undefined) return issueNumber;
  const repository = env.GITHUB_REPOSITORY ?? "";
  const { ref } = parseIssueArtifactRef(env.ISSUE_ARTIFACT_REF ?? "", repository);
  if (!ref || `${ref.owner}/${ref.repo}`.toLowerCase() !== repository.toLowerCase()) {
    return undefined;
  }
  return ref.issueNumber;
}

function unpublishedCause(env) {
  if (env.REFUSAL_REASON) {
    return {
      reason: env.REFUSAL_REASON,
      nextStep: "Remove this cause, then start the run again.",
    };
  }
  if (env.BLOCKED_REASON) return { reason: env.BLOCKED_REASON, nextStep: env.NEXT_STEP };
  if (env.RUN_OUTCOME === "skipped") {
    return {
      reason: "the run was skipped, because the ad-hoc stage is switched off",
      nextStep: "Switch the stage on, then start the run again.",
    };
  }
  return {
    reason: "the run failed before it could give a reason",
    nextStep: "Read the log of the job that failed, then start the run again.",
  };
}

function foundNothingToChange(env) {
  return env.RUN_OUTCOME === "clean" && !env.BLOCKED_REASON && !env.REFUSAL_REASON;
}

function renderComment(env) {
  const server = env.GITHUB_SERVER_URL || "https://github.com";
  const repositoryUrl = `${server}/${env.GITHUB_REPOSITORY}`;
  const run = `[run](${repositoryUrl}/actions/runs/${env.GITHUB_RUN_ID})`;
  if (foundNothingToChange(env)) {
    return `The ad-hoc ${run} found nothing to change, so it opened no pull request.`;
  }
  const { reason, nextStep } = unpublishedCause(env);
  const change = env.BRANCH
    ? `[pushed branch](${repositoryUrl}/compare/${env.BASE_BRANCH || "main"}...${env.BRANCH})`
    : `not pushed. A change that the agent made is the patch artifact of the ${run}, until it expires.`;
  return [
    `The ad-hoc ${run} ended without a pull request.`,
    "",
    `- **Reason:** ${sanitizeProseLine(reason)}`,
    `- **Left to do:** ${sanitizeProseLine(nextStep ?? "")}`,
    `- **Change:** ${change}`,
  ].join("\n");
}

export async function runComment({ env = process.env, fetchImpl = fetch } = {}) {
  const issueNumber = startingIssueNumber(env);
  if (issueNumber === undefined || env.PR_NUMBER) return;
  const apiUrl = (env.GITHUB_API_URL || "https://api.github.com").replace(/\/$/u, "");
  const url = `${apiUrl}/repos/${env.GITHUB_REPOSITORY}/issues/${issueNumber}/comments`;
  const response = await fetchImpl(url, {
    method: "POST",
    headers: buildGithubApiHeaders({
      token: env.GH_TOKEN,
      jsonBody: true,
      userAgent: AD_HOC_USER_AGENT,
    }),
    body: JSON.stringify({ body: renderComment(env) }),
  });
  if (!response.ok) {
    throw new Error(`Failed to comment on issue #${issueNumber} (HTTP ${response.status})`);
  }
  if (!foundNothingToChange(env)) {
    throw new Error(`No pull request was opened; the reason is on issue #${issueNumber}`);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  runComment().catch((error) => {
    process.stderr.write(`::error::${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
