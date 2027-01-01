import { readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { parseClosesIssue, parseIssueArtifactRef } from "#automation-core/capabilities/ad-hoc";
import { buildGithubApiHeaders } from "#automation-core/code-hosting";
import { sanitizeProseLine } from "#automation-core/presentation";

const AD_HOC_USER_AGENT = "melodic-ci-workflows-ad-hoc-agent";

function parseObject(text) {
  try {
    return JSON.parse(text) ?? {};
  } catch {
    return {};
  }
}

function startingIssueNumber(env) {
  const closesIssue = String(parseObject(env.OPTIONS_JSON)["closes-issue"] ?? "");
  const { issueNumber } = parseClosesIssue(closesIssue);
  if (issueNumber !== undefined) return issueNumber;
  const repository = env.GITHUB_REPOSITORY ?? "";
  const { ref } = parseIssueArtifactRef(env.ISSUE_ARTIFACT_REF ?? "", repository);
  if (!ref || `${ref.owner}/${ref.repo}`.toLowerCase() !== repository.toLowerCase()) {
    return undefined;
  }
  return ref.issueNumber;
}

function readResult(env) {
  try {
    return JSON.parse(readFileSync(path.join(env.REPORT_DIR ?? "", "result.json"), "utf8"));
  } catch {
    return {};
  }
}

function unpublishedCause(result) {
  if (result.publishBlockedReason) {
    return { reason: result.publishBlockedReason, nextStep: result.publishNextStep };
  }
  return {
    reason: "the run stored no result, so its log is the only source",
    nextStep: "Read the log of the run, then start it again.",
  };
}

const foundNothingToChange = (result) => result.outcome === "clean" && !result.publishBlockedReason;

function renderComment(result, env) {
  const server = env.GITHUB_SERVER_URL || "https://github.com";
  const repositoryUrl = `${server}/${env.GITHUB_REPOSITORY}`;
  const run = `[run](${repositoryUrl}/actions/runs/${env.GITHUB_RUN_ID})`;
  if (foundNothingToChange(result)) {
    return `The ad-hoc ${run} found nothing to change, so it opened no pull request.`;
  }
  const { reason, nextStep } = unpublishedCause(result);
  const baseBranch =
    parseObject(env.RESULTS_JSON)["resolve-ad-hoc"]?.outputs?.["base-branch"] || "main";
  const change = result.branch
    ? `[pushed branch](${repositoryUrl}/compare/${baseBranch}...${result.branch})`
    : `If the run stored one, it is the patch artifact of the ${run}, until it expires.`;
  return [
    result.outcome
      ? `The ad-hoc ${run} ${result.prNumber ? `failed after it opened #${result.prNumber}` : "ended without a pull request"}.`
      : `The result of the ad-hoc ${run} is missing.`,
    "",
    `- **Reason:** ${sanitizeProseLine(reason)}`,
    `- **Left to do:** ${sanitizeProseLine(nextStep ?? "")}`,
    `- **Change:** ${change}`,
  ].join("\n");
}

export async function runComment({ env = process.env, fetchImpl = fetch } = {}) {
  const issueNumber = startingIssueNumber(env);
  const result = readResult(env);
  if (issueNumber === undefined || result.shouldPublishPr) return;
  const apiUrl = (env.GITHUB_API_URL || "https://api.github.com").replace(/\/$/u, "");
  const url = `${apiUrl}/repos/${env.GITHUB_REPOSITORY}/issues/${issueNumber}/comments`;
  const response = await fetchImpl(url, {
    method: "POST",
    headers: buildGithubApiHeaders({
      token: env.GH_TOKEN,
      jsonBody: true,
      userAgent: AD_HOC_USER_AGENT,
    }),
    body: JSON.stringify({ body: renderComment(result, env) }),
  });
  if (!response.ok) {
    throw new Error(`Failed to comment on issue #${issueNumber} (HTTP ${response.status})`);
  }
  if (!foundNothingToChange(result)) {
    throw new Error(
      `The run did not finish a pull request; the reason is on issue #${issueNumber}`,
    );
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  runComment().catch((error) => {
    process.stderr.write(`::error::${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
