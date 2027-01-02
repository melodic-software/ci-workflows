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
import { buildGithubApiHeaders, formatApprovalDemand } from "#automation-core/code-hosting";
import { withBoundedRetry, writeGithubOutputs } from "#automation-core/runtime";
import { PR_LABELS } from "#automation-core/work-tracking";
import { findDemandEnvironment } from "#scripts/find-demand-environment.mjs";
import workflowCommands from "#scripts/workflow-commands";

import { createRequest } from "../resolve-pr-review-trigger/request.mjs";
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

async function markPullRequestReadyForReview({
  apiUrl,
  token,
  nodeId,
  prNumber,
  fetchImpl = fetch,
}) {
  if (!nodeId) {
    throw new Error(`Cannot mark PR #${prNumber} ready for review: missing GraphQL node_id`);
  }
  const url = `${apiUrl.replace(/\/$/u, "")}/graphql`;
  const response = await fetchImpl(url, {
    method: "POST",
    headers: buildGithubApiHeaders({ token, jsonBody: true, userAgent: AD_HOC_USER_AGENT }),
    body: JSON.stringify({
      query: MARK_READY_FOR_REVIEW_MUTATION,
      variables: { pullRequestId: nodeId },
    }),
  });
  if (!response.ok) {
    const detail = await response.text();
    throw new Error(
      `Failed to mark PR #${prNumber} ready for review (HTTP ${response.status}): ${detail.slice(0, 300)}`,
    );
  }
  const payload = await response.json();
  if (Array.isArray(payload?.errors) && payload.errors.length > 0) {
    const msg = payload.errors.map((e) => e?.message || "GraphQL error").join("; ");
    throw new Error(`Failed to mark PR #${prNumber} ready for review: ${msg}`);
  }
}

function attachPrContext(error, pr) {
  const wrapped = error instanceof Error ? error : new Error(String(error));
  wrapped.pr = { number: pr.number, url: pr.url };
  return wrapped;
}

async function closePullRequestFailClosed({
  apiUrl,
  token,
  owner,
  repo,
  prNumber,
  fetchImpl = fetch,
}) {
  const url = `${apiUrl.replace(/\/$/u, "")}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${encodeURIComponent(String(prNumber))}`;
  const response = await fetchImpl(url, {
    method: "PATCH",
    headers: buildGithubApiHeaders({ token, jsonBody: true, userAgent: AD_HOC_USER_AGENT }),
    body: JSON.stringify({ state: "closed" }),
  });
  if (!response.ok) {
    const detail = await response.text();
    throw new Error(
      `Failed to close unheld PR #${prNumber} fail-closed (HTTP ${response.status}): ${detail.slice(0, 300)}`,
    );
  }
}

async function holdOrClose({ closeOnFailure, pr, hold, ...target }) {
  try {
    await holdPullRequest({ ...target, prNumber: pr.number, hold });
  } catch (holdError) {
    if (!closeOnFailure) throw holdError;
    try {
      await closePullRequestFailClosed({ ...target, prNumber: pr.number });
    } catch (closeError) {
      const holdMsg = holdError instanceof Error ? holdError.message : String(holdError);
      const closeMsg = closeError instanceof Error ? closeError.message : String(closeError);
      throw new Error(`${holdMsg}; fail-closed PR close also failed: ${closeMsg}`);
    }
    throw holdError;
  }
}

async function holdAndFinalizePr({ pr, hold, promoteToReady, closeOnHoldFailure, ...target }) {
  try {
    if (hold) await holdOrClose({ ...target, pr, hold, closeOnFailure: closeOnHoldFailure });
    if (promoteToReady) {
      const { apiUrl, token, fetchImpl } = target;
      await markPullRequestReadyForReview({
        apiUrl,
        token,
        nodeId: pr.nodeId,
        prNumber: pr.number,
        fetchImpl,
      });
    }
  } catch (error) {
    throw attachPrContext(error, pr);
  }
}

const describeHold = ({ environment }) =>
  environment
    ? {
        route: "comments",
        payload: { body: formatApprovalDemand("outside-text", environment) },
        action: "ask for an approval of",
      }
    : {
        route: "labels",
        payload: { labels: [PR_LABELS.NEEDS_HUMAN] },
        action: `apply label(s) [${PR_LABELS.NEEDS_HUMAN}] to`,
      };

async function holdPullRequest({ apiUrl, token, owner, repo, prNumber, hold, fetchImpl = fetch }) {
  const { route, payload, action } = describeHold(hold);
  const url = `${apiUrl.replace(/\/$/u, "")}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${encodeURIComponent(String(prNumber))}/${route}`;
  const response = await fetchImpl(url, {
    method: "POST",
    headers: buildGithubApiHeaders({ token, jsonBody: true, userAgent: AD_HOC_USER_AGENT }),
    body: JSON.stringify(payload),
  });
  if (!response.ok) {
    const detail = await response.text();
    throw new Error(
      `Failed to ${action} PR #${prNumber} (HTTP ${response.status}): ${detail.slice(0, 300)}`,
    );
  }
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
  hold,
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
  if (!isNew) await describePullRequest({ ...target, pr, title, body });
  if (pr.number) {
    await holdAndFinalizePr({
      ...target,
      pr,
      hold,
      promoteToReady: !isNew && !draft && pr.isDraft,
      closeOnHoldFailure: isNew && !draft,
    });
  }
  return { number: pr.number, url: pr.url };
}

function resolveRunUrl(env, runId) {
  if (!runId) return undefined;
  const server = env.GITHUB_SERVER_URL || "https://github.com";
  return `${server}/${env.GITHUB_REPOSITORY}/actions/runs/${runId}`;
}

function findAdHocEnvironment(env) {
  const apiUrl = (env.GITHUB_API_URL ?? "https://api.github.com").trim();
  const token = (env.READ_TOKEN ?? "").trim();
  const request = createRequest({ apiUrl, token });
  const base = {
    ref: (env.BASE_BRANCH ?? "main").trim(),
    repo: { default_branch: (env.DEFAULT_BRANCH ?? "").trim() },
  };
  return findDemandEnvironment({
    get: async (route) => (await request(route)).json(),
    readPull: async () => ({ base }),
    repository: (env.GITHUB_REPOSITORY ?? "").trim(),
    token,
    warn: (message) => process.stdout.write(`::warning::${workflowCommands.escapeData(message)}\n`),
  });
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
  findEnvironment,
}) {
  const shouldOpen =
    (env.AD_HOC_OPERATION ?? "evaluate").trim() === "publish" &&
    isAdHocPrMode(mode) &&
    env.PUSHED === "true" &&
    evaluation.shouldPublishPr;
  if (!shouldOpen) return { number: "", url: "" };
  const runId = env.GITHUB_RUN_ID ?? env.RUN_ID;
  const relatedIssueRef = resolveRelatedIssueRef(env);
  const isHeld = mode === "pr" && hold;
  const environment = isHeld ? await findEnvironment(env) : "";
  const prBody = renderAdHocPrBody({
    textRules,
    capability,
    mode,
    hold,
    approvalEnvironment: environment,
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
    draft: mode === "draft-pr",
    ...(isHeld && { hold: { environment } }),
  });
}

export async function runPublish({
  env = process.env,
  openDraftPr = ensureDraftPullRequest,
  findEnvironment = findAdHocEnvironment,
} = {}) {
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
      findEnvironment,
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
