#!/usr/bin/env node

import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import {
  evaluateAdHocResult,
  isAdHocPrMode,
  parseIssueArtifactRef,
  renderAdHocPrBody,
} from "#automation-core/capabilities/ad-hoc";
import { buildGithubApiHeaders } from "#automation-core/code-hosting";
import { writeGithubOutputs } from "#automation-core/runtime";
import { sanitizeTelemetryHarnessProblems } from "#automation-core/telemetry";

const AD_HOC_USER_AGENT = "melodic-ci-workflows-ad-hoc-agent";

function findFirstJsonFile(dirOrFile) {
  if (!dirOrFile || !existsSync(dirOrFile)) return "";
  if (statSync(dirOrFile).isFile()) return dirOrFile;
  const entries = readdirSync(dirOrFile, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    const candidate = path.join(dirOrFile, entry.name);
    if (entry.isFile() && entry.name.endsWith(".json")) return candidate;
  }
  return "";
}

function findNonEmptyPatchFile(dirOrFile) {
  if (!dirOrFile || !existsSync(dirOrFile)) return "";
  if (statSync(dirOrFile).isFile()) return statSync(dirOrFile).size > 0 ? dirOrFile : "";
  const entries = readdirSync(dirOrFile, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    const candidate = path.join(dirOrFile, entry.name);
    if (entry.isFile() && statSync(candidate).size > 0) return candidate;
  }
  return "";
}

function readStructuredOutput(outputPath) {
  const file = findFirstJsonFile(outputPath);
  if (!file) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function parseExcludePathsJson(raw) {
  if (!raw?.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((item) => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function resolvePushStatus(env, mode) {
  if (!isAdHocPrMode(mode) || env.FINAL_REPORT !== "true") return "not-applicable";
  if (env.PUSHED === "true") {
    const operation = (env.AD_HOC_OPERATION ?? "evaluate").trim();
    const mintSkipped = (env.MINT_SKIP_STATUS ?? "").trim() !== "";
    if (operation !== "publish" || mintSkipped) return "pr-mint-skipped";
    return "pushed";
  }
  if (env.PUSH_RESULT === "failure" || env.PUSH_RESULT === "cancelled") return "failed";
  return "not-pushed";
}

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

async function findExistingOpenPr({ apiUrl, token, owner, repo, headBranch, fetchImpl = fetch }) {
  const headQuery = encodeURIComponent(`${owner}:${headBranch}`);
  const url = `${apiUrl.replace(/\/$/u, "")}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls?state=open&head=${headQuery}&per_page=1`;
  const response = await fetchImpl(url, {
    headers: buildGithubApiHeaders({ token, jsonBody: true, userAgent: AD_HOC_USER_AGENT }),
  });
  if (!response.ok) return null;
  const pulls = await response.json();
  if (!Array.isArray(pulls) || pulls.length === 0) return null;
  return {
    number: String(pulls[0]?.number ?? ""),
    url: String(pulls[0]?.html_url ?? ""),
    nodeId: String(pulls[0]?.node_id ?? ""),
    isDraft: Boolean(pulls[0]?.draft),
  };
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

async function applyLabelsWithRollback({
  apiUrl,
  token,
  owner,
  repo,
  pr,
  labels,
  closeOnLabelFailure,
  fetchImpl,
}) {
  try {
    await applyPullRequestLabels({
      apiUrl,
      token,
      owner,
      repo,
      prNumber: pr.number,
      labels,
      fetchImpl,
    });
  } catch (labelError) {
    if (!closeOnLabelFailure) throw labelError;
    try {
      await closePullRequestFailClosed({
        apiUrl,
        token,
        owner,
        repo,
        prNumber: pr.number,
        fetchImpl,
      });
    } catch (closeError) {
      const labelMsg = labelError instanceof Error ? labelError.message : String(labelError);
      const closeMsg = closeError instanceof Error ? closeError.message : String(closeError);
      throw new Error(`${labelMsg}; fail-closed PR close also failed: ${closeMsg}`);
    }
    throw labelError;
  }
}

async function applyLabelsAndFinalizePr({
  apiUrl,
  token,
  owner,
  repo,
  pr,
  labels,
  promoteToReady,
  closeOnLabelFailure = false,
  fetchImpl,
}) {
  try {
    if (labels.length > 0) {
      await applyLabelsWithRollback({
        apiUrl,
        token,
        owner,
        repo,
        pr,
        labels,
        closeOnLabelFailure,
        fetchImpl,
      });
    }
    if (promoteToReady) {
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

async function applyPullRequestLabels({
  apiUrl,
  token,
  owner,
  repo,
  prNumber,
  labels,
  fetchImpl = fetch,
}) {
  if (!prNumber || !Array.isArray(labels) || labels.length === 0) return;
  const url = `${apiUrl.replace(/\/$/u, "")}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${encodeURIComponent(String(prNumber))}/labels`;
  const response = await fetchImpl(url, {
    method: "POST",
    headers: buildGithubApiHeaders({ token, jsonBody: true, userAgent: AD_HOC_USER_AGENT }),
    body: JSON.stringify({ labels }),
  });
  if (!response.ok) {
    const detail = await response.text();
    throw new Error(
      `Failed to apply label(s) [${labels.join(", ")}] to PR #${prNumber} (HTTP ${response.status}): ${detail.slice(0, 300)}`,
    );
  }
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
  labels = [],
  fetchImpl = fetch,
}) {
  const [owner = "", repo = ""] = repository.split("/");
  if (!owner || !repo || !token) {
    throw new Error("Pull request publication requires repository and scoped token");
  }
  const requiresHoldRollback = !draft && labels.length > 0;
  const existing = await findExistingOpenPr({
    apiUrl,
    token,
    owner,
    repo,
    headBranch,
    fetchImpl,
  });
  if (existing?.number) {
    await applyLabelsAndFinalizePr({
      apiUrl,
      token,
      owner,
      repo,
      pr: existing,
      labels,
      promoteToReady: !draft && existing.isDraft,
      fetchImpl,
    });
    return { number: existing.number, url: existing.url };
  }
  const url = `${apiUrl.replace(/\/$/u, "")}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls`;
  const response = await fetchImpl(url, {
    method: "POST",
    headers: buildGithubApiHeaders({ token, jsonBody: true, userAgent: AD_HOC_USER_AGENT }),
    body: JSON.stringify({
      title,
      body,
      head: headBranch,
      base: baseBranch,
      draft: Boolean(draft),
    }),
  });
  if (!response.ok) {
    const detail = await response.text();
    throw new Error(`Failed to open PR (HTTP ${response.status}): ${detail.slice(0, 300)}`);
  }
  const created = await response.json();
  const pr = {
    number: String(created.number ?? ""),
    url: String(created.html_url ?? ""),
    nodeId: String(created.node_id ?? ""),
  };
  if (pr.number) {
    await applyLabelsAndFinalizePr({
      apiUrl,
      token,
      owner,
      repo,
      pr,
      labels,
      promoteToReady: false,
      closeOnLabelFailure: requiresHoldRollback,
      fetchImpl,
    });
  }
  return { number: pr.number, url: pr.url };
}

function writeReportArtifacts({ reportDir, evaluation, patchFile, env }) {
  mkdirSync(reportDir, { recursive: true });
  writeFileSync(
    path.join(reportDir, "result.json"),
    `${JSON.stringify(evaluation.resultJson, null, 2)}\n`,
  );
  writeFileSync(path.join(reportDir, "report.md"), evaluation.reportMarkdown);
  if (patchFile !== "" && env.PUSHED === "true") {
    copyFileSync(patchFile, path.join(reportDir, "changes.patch"));
  }
  if (env.WRITE_SUMMARY === "true" && env.GITHUB_STEP_SUMMARY) {
    appendFileSync(env.GITHUB_STEP_SUMMARY, `${evaluation.reportMarkdown}\n`);
  }
}

async function maybeOpenDraftPr({ env, capability, mode, hold, evaluation, openDraftPr }) {
  const shouldOpen =
    (env.AD_HOC_OPERATION ?? "evaluate").trim() === "publish" &&
    isAdHocPrMode(mode) &&
    env.PUSHED === "true" &&
    evaluation.shouldPublishPr;
  if (!shouldOpen) return { number: "", url: "" };
  const runId = env.GITHUB_RUN_ID ?? env.RUN_ID ?? "run";
  const relatedIssueRef = resolveRelatedIssueRef(env);
  const prBody = renderAdHocPrBody({
    capability,
    mode,
    hold,
    output: evaluation.output,
    benchmarkGate: evaluation.benchmarkGate,
    ...(relatedIssueRef === undefined ? {} : { relatedIssueRef }),
  });
  return openDraftPr({
    apiUrl: (env.GITHUB_API_URL ?? "https://api.github.com").trim(),
    token: (env.GH_TOKEN ?? "").trim(),
    repository: (env.GITHUB_REPOSITORY ?? "").trim(),
    title: `chore(ad-hoc): ${capability} (${runId})`,
    body: prBody,
    headBranch: (env.TARGET_BRANCH ?? "").trim(),
    baseBranch: (env.BASE_BRANCH ?? "main").trim(),
    draft: mode === "draft-pr",
    labels: mode === "pr" && hold ? ["needs-human"] : [],
  });
}

function buildBaseOutputs(evaluation, reportDir) {
  const taskResult =
    evaluation.outcome === "failed"
      ? "failure"
      : evaluation.outcome === "skipped"
        ? "skipped"
        : "success";
  const sanitizedProblems = sanitizeTelemetryHarnessProblems(evaluation.harnessProblems) ?? [];
  return {
    outcome: evaluation.outcome,
    "task-result": taskResult,
    "should-publish": String(evaluation.shouldPublishPr),
    "publish-blocked-reason": evaluation.publishBlockedReason,
    "harness-problems-count": String(sanitizedProblems.length),
    "harness-problems-json":
      sanitizedProblems.length === 0 ? "" : JSON.stringify(sanitizedProblems.slice(0, 5)),
    "report-dir": reportDir,
  };
}

function recordPublishFailure({ reportDir, evaluation, env, error }) {
  const detail = error instanceof Error ? error.message : String(error);
  const partialPr = error && typeof error === "object" ? error.pr : null;
  const partialOutputs = partialPr?.number
    ? { "pr-number": partialPr.number, "pr-url": partialPr.url || "" }
    : {};
  const partialFields = partialPr?.number
    ? { prNumber: partialPr.number, prUrl: partialPr.url || "" }
    : {};
  const failedReason = `PR creation failed: ${detail}`;
  const failedResult = {
    ...evaluation.resultJson,
    outcome: "failed",
    shouldPublishPr: false,
    publishBlockedReason: failedReason,
    ...partialFields,
  };
  writeFileSync(path.join(reportDir, "result.json"), `${JSON.stringify(failedResult, null, 2)}\n`);
  appendFileSync(path.join(reportDir, "report.md"), `\n> **Publish Error:** ${failedReason}\n`);
  if (env.GITHUB_OUTPUT) {
    writeGithubOutputs(
      {
        outcome: "failed",
        "task-result": "failure",
        "should-publish": "false",
        "publish-blocked-reason": failedReason,
        ...partialOutputs,
      },
      env.GITHUB_OUTPUT,
    );
  }
}

export async function runPublish({ env = process.env, openDraftPr = ensureDraftPullRequest } = {}) {
  const capability = (env.CAPABILITY ?? "simplify-code").trim();
  const mode = (env.MODE ?? "readonly").trim();
  const hold = parseHoldEnv(env);
  const patchFile = findNonEmptyPatchFile(env.PATCH_PATH ?? "");
  const patchText = patchFile ? readFileSync(patchFile, "utf8") : "";
  const reportDir = (
    env.REPORT_DIR ?? path.join(env.RUNNER_TEMP ?? tmpdir(), "ad-hoc-report")
  ).trim();

  const evaluation = evaluateAdHocResult({
    capability,
    mode,
    hold,
    rawOutput: readStructuredOutput(env.STRUCTURED_OUTPUT_PATH ?? ""),
    hasNonEmptyPatch: patchFile !== "",
    patchText,
    excludePaths: parseExcludePathsJson(env.EXCLUDE_PATHS_JSON),
    agentOutcome: (env.AGENT_OUTCOME ?? "failure").trim(),
    openPrLimitReached: env.OPEN_PR_LIMIT_REACHED === "true",
    pushStatus: resolvePushStatus(env, mode),
  });

  writeReportArtifacts({ reportDir, evaluation, patchFile, env });
  const baseOutputs = buildBaseOutputs(evaluation, reportDir);
  if (env.GITHUB_OUTPUT) {
    writeGithubOutputs(baseOutputs, env.GITHUB_OUTPUT);
  }

  let pr;
  try {
    pr = await maybeOpenDraftPr({
      env,
      capability,
      mode,
      hold,
      evaluation,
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
    process.stderr.write(`::error::${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
