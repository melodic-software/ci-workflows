#!/usr/bin/env node

import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import {
  isAdHocPrMode,
  parseClosesIssue,
  parseIssueArtifactRef,
  renderAdHocPrBody,
} from "#automation-core/capabilities/ad-hoc";
import { buildGithubApiHeaders } from "#automation-core/code-hosting";
import { withBoundedRetry, writeGithubOutputs } from "#automation-core/runtime";
import workflowCommands from "#scripts/workflow-commands";

import { evaluateReport, recordPublishFailure } from "./report.mjs";

const AD_HOC_USER_AGENT = "melodic-ci-workflows-ad-hoc-agent";

function parseHoldEnv(env) {
  const raw = (env.HOLD_INPUT || env.HOLD || "").trim().toLowerCase();
  return raw === "true";
}

function resolveRelatedIssueRef(env) {
  const direct = Number.parseInt(String(env.ISSUE_NUMBER ?? "").trim(), 10);
  if (Number.isInteger(direct) && direct > 0) return `#${direct}`;
  const refRaw = (env.ISSUE_ARTIFACT_REF ?? "").trim();
  if (!refRaw) return undefined;
  const currentRepo = (env.GITHUB_REPOSITORY ?? "").trim();
  const parsed = parseIssueArtifactRef(refRaw, currentRepo);
  if (!parsed.ok || !parsed.ref) return undefined;
  const targetRepo = `${parsed.ref.owner}/${parsed.ref.repo}`;
  if (currentRepo && targetRepo.toLowerCase() === currentRepo.toLowerCase()) {
    return `#${parsed.ref.issueNumber}`;
  }
  return `${targetRepo}#${parsed.ref.issueNumber}`;
}

async function describeRefusal(action, response) {
  const detail = await response.text();
  return Object.assign(
    new Error(`Failed to ${action} (HTTP ${response.status}): ${detail.slice(0, 300)}`),
    { status: response.status, headers: response.headers },
  );
}

const toPullRequest = (data) => ({
  number: String(data?.number ?? ""),
  url: String(data?.html_url ?? ""),
  nodeId: String(data?.node_id ?? ""),
  isDraft: Boolean(data?.draft),
});

async function findExistingOpenPr({ apiUrl, token, owner, repo, headBranch, fetchImpl = fetch }) {
  const headQuery = encodeURIComponent(`${owner}:${headBranch}`);
  const url = `${apiUrl.replace(/\/$/u, "")}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls?state=open&head=${headQuery}&per_page=1`;
  const response = await fetchImpl(url, {
    headers: buildGithubApiHeaders({ token, jsonBody: true, userAgent: AD_HOC_USER_AGENT }),
  });
  if (!response.ok) throw await describeRefusal("look for an open PR", response);
  const pulls = await response.json();
  if (!Array.isArray(pulls) || pulls.length === 0) return null;
  return toPullRequest(pulls[0]);
}

const MARK_READY_FOR_REVIEW_MUTATION =
  "mutation($pullRequestId: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $pullRequestId }) { pullRequest { isDraft } } }";

async function markPullRequestReadyForReview({ apiUrl, token, pr, fetchImpl }) {
  const fail = (reason) =>
    attachPrContext(new Error(`Failed to mark PR #${pr.number} ready for review${reason}`), pr);
  if (!pr.nodeId) throw fail(": missing GraphQL node_id");
  const url = `${apiUrl.replace(/\/$/u, "")}/graphql`;
  const response = await fetchImpl(url, {
    method: "POST",
    headers: buildGithubApiHeaders({ token, jsonBody: true, userAgent: AD_HOC_USER_AGENT }),
    body: JSON.stringify({
      query: MARK_READY_FOR_REVIEW_MUTATION,
      variables: { pullRequestId: pr.nodeId },
    }),
  });
  if (!response.ok) {
    throw fail(` (HTTP ${response.status}): ${(await response.text()).slice(0, 300)}`);
  }
  const payload = await response.json();
  if (Array.isArray(payload?.errors) && payload.errors.length > 0) {
    const msg = payload.errors.map((e) => e?.message || "GraphQL error").join("; ");
    throw fail(`: ${msg}`);
  }
}

function attachPrContext(error, pr) {
  const wrapped = error instanceof Error ? error : new Error(String(error));
  wrapped.pr = { number: pr.number, url: pr.url };
  return wrapped;
}

async function describePullRequest({ apiUrl, token, owner, repo, pr, title, body, fetchImpl }) {
  const url = `${apiUrl.replace(/\/$/u, "")}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${encodeURIComponent(pr.number)}`;
  const response = await fetchImpl(url, {
    method: "PATCH",
    headers: buildGithubApiHeaders({ token, jsonBody: true, userAgent: AD_HOC_USER_AGENT }),
    body: JSON.stringify({ title, body }),
  });
  if (!response.ok) {
    const detail = await response.text();
    throw attachPrContext(
      new Error(
        `Failed to update the text of PR #${pr.number} (HTTP ${response.status}): ${detail.slice(0, 300)}`,
      ),
      pr,
    );
  }
}

function findOrOpenPullRequest(target, payload, retryOptions) {
  const { apiUrl, token, owner, repo, fetchImpl } = target;
  let isRequested = false;
  return withBoundedRetry(async () => {
    const found = await findExistingOpenPr({ ...target, headBranch: payload.head });
    if (found?.number) return { pr: found, isNew: isRequested };
    isRequested = true;
    const url = `${apiUrl.replace(/\/$/u, "")}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls`;
    const response = await fetchImpl(url, {
      method: "POST",
      headers: buildGithubApiHeaders({ token, jsonBody: true, userAgent: AD_HOC_USER_AGENT }),
      body: JSON.stringify(payload),
    });
    if (!response.ok) throw await describeRefusal("open PR", response);
    return { pr: toPullRequest(await response.json()), isNew: true };
  }, retryOptions);
}

export async function ensureDraftPullRequest({
  apiUrl,
  token,
  repository,
  title,
  body,
  headBranch,
  baseBranch,
  draft = true,
  isHeld = false,
  fetchImpl = fetch,
  retryOptions,
}) {
  const [owner = "", repo = ""] = repository.split("/");
  if (!owner || !repo || !token) {
    throw new Error("Pull request publication requires repository and scoped token");
  }
  const target = { apiUrl, token, owner, repo, fetchImpl };
  const { pr, isNew } = await findOrOpenPullRequest(
    target,
    { title, body, head: headBranch, base: baseBranch, draft: Boolean(draft) },
    retryOptions,
  );
  if (!isNew && isHeld && !pr.isDraft) {
    throw attachPrContext(
      new Error(
        `PR #${pr.number} is ready for review, so nothing holds the new commit of this run. Fix: convert it to a draft, or review the commit.`,
      ),
      pr,
    );
  }
  if (!isNew) await describePullRequest({ ...target, pr, title, body });
  if (!isNew && !draft && pr.isDraft) await markPullRequestReadyForReview({ ...target, pr });
  return { number: pr.number, url: pr.url };
}

function resolveRunUrl(env, runId) {
  if (!runId) return undefined;
  const server = env.GITHUB_SERVER_URL || "https://github.com";
  return `${server}/${env.GITHUB_REPOSITORY}/actions/runs/${runId}`;
}

async function maybeOpenDraftPr({
  env,
  capability,
  mode,
  hold,
  evaluation,
  textRules,
  title,
  openDraftPr,
}) {
  const shouldOpen =
    (env.AD_HOC_OPERATION ?? "evaluate").trim() === "publish" &&
    isAdHocPrMode(mode) &&
    env.PUSHED === "true" &&
    evaluation.shouldPublishPr;
  if (!shouldOpen) return { number: "", url: "" };
  const runId = env.GITHUB_RUN_ID ?? env.RUN_ID;
  const relatedIssueRef = resolveRelatedIssueRef(env);
  const prBody = renderAdHocPrBody({
    textRules,
    capability,
    mode,
    hold,
    runUrl: resolveRunUrl(env, runId),
    gaps: evaluation.gaps,
    output: evaluation.output,
    benchmarkGate: evaluation.benchmarkGate,
    ...(relatedIssueRef === undefined ? {} : { relatedIssueRef }),
    closesIssueNumber: parseClosesIssue(env.CLOSES_ISSUE).issueNumber,
  });
  return openDraftPr({
    apiUrl: (env.GITHUB_API_URL ?? "https://api.github.com").trim(),
    token: (env.GH_TOKEN ?? "").trim(),
    repository: (env.GITHUB_REPOSITORY ?? "").trim(),
    title: title || `chore(ad-hoc): ${capability} (${runId ?? "run"})`,
    body: prBody,
    headBranch: (env.TARGET_BRANCH ?? "").trim(),
    baseBranch: (env.BASE_BRANCH ?? "main").trim(),
    draft: evaluation.isDraftPr,
    isHeld: mode === "pr" && hold,
  });
}

export async function runPublish({ env = process.env, openDraftPr = ensureDraftPullRequest } = {}) {
  const capability = (env.CAPABILITY ?? "simplify-code").trim();
  const mode = (env.MODE ?? "readonly").trim();
  const hold = parseHoldEnv(env);
  const { evaluation, baseOutputs, reportDir, textRules } = evaluateReport({
    env,
    capability,
    mode,
    hold,
  });

  let pr;
  try {
    pr = await maybeOpenDraftPr({
      env,
      capability,
      mode,
      hold,
      evaluation,
      textRules,
      title: baseOutputs["pr-title"],
      openDraftPr,
    });
  } catch (error) {
    recordPublishFailure({ reportDir, evaluation, env, error });
    throw error;
  }
  const outputs = { ...baseOutputs, "pr-number": pr.number, "pr-url": pr.url };
  if (env.GITHUB_OUTPUT) {
    writeGithubOutputs({ "pr-number": pr.number, "pr-url": pr.url }, env.GITHUB_OUTPUT);
  }
  return { evaluation, outputs };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  runPublish().catch((error) => {
    process.stderr.write(
      `::error::${workflowCommands.escapeData(error instanceof Error ? error.message : String(error))}\n`,
    );
    process.exitCode = 1;
  });
}
