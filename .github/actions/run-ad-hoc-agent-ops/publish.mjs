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

import { evaluateAdHocResult } from "#automation-core/capabilities/ad-hoc";
import { writeGithubOutputs } from "#automation-core/runtime";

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
  if (mode !== "draft-pr" || env.FINAL_REPORT !== "true") return "not-applicable";
  if (env.PUSHED === "true") {
    const operation = (env.AD_HOC_OPERATION ?? "evaluate").trim();
    const mintSkipped = (env.MINT_SKIP_STATUS ?? "").trim() !== "";
    if (operation !== "publish" || mintSkipped) return "pr-mint-skipped";
    return "pushed";
  }
  if (env.PUSH_RESULT === "failure" || env.PUSH_RESULT === "cancelled") return "failed";
  return "not-pushed";
}

function githubHeaders(token) {
  return {
    accept: "application/vnd.github+json",
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
    "user-agent": "melodic-ci-workflows-ad-hoc-agent",
  };
}

async function findExistingOpenPr({ apiUrl, token, owner, repo, headBranch, fetchImpl = fetch }) {
  const headQuery = encodeURIComponent(`${owner}:${headBranch}`);
  const url = `${apiUrl.replace(/\/$/u, "")}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls?state=open&head=${headQuery}&per_page=1`;
  const response = await fetchImpl(url, { headers: githubHeaders(token) });
  if (!response.ok) return null;
  const pulls = await response.json();
  if (!Array.isArray(pulls) || pulls.length === 0) return null;
  return {
    number: String(pulls[0]?.number ?? ""),
    url: String(pulls[0]?.html_url ?? ""),
  };
}

export async function ensureDraftPullRequest({
  apiUrl,
  token,
  repository,
  title,
  body,
  headBranch,
  baseBranch,
  fetchImpl = fetch,
}) {
  const [owner = "", repo = ""] = repository.split("/");
  if (!owner || !repo || !token) {
    throw new Error("Draft PR publication requires repository and scoped token");
  }
  const existing = await findExistingOpenPr({
    apiUrl,
    token,
    owner,
    repo,
    headBranch,
    fetchImpl,
  });
  if (existing?.number) return existing;
  const url = `${apiUrl.replace(/\/$/u, "")}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls`;
  const response = await fetchImpl(url, {
    method: "POST",
    headers: githubHeaders(token),
    body: JSON.stringify({
      title,
      body,
      head: headBranch,
      base: baseBranch,
      draft: true,
    }),
  });
  if (!response.ok) {
    const detail = await response.text();
    throw new Error(`Failed to open draft PR (HTTP ${response.status}): ${detail.slice(0, 300)}`);
  }
  const created = await response.json();
  return {
    number: String(created.number ?? ""),
    url: String(created.html_url ?? ""),
  };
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

async function maybeOpenDraftPr({ env, capability, mode, evaluation, openDraftPr }) {
  const shouldOpen =
    (env.AD_HOC_OPERATION ?? "evaluate").trim() === "publish" &&
    mode === "draft-pr" &&
    env.PUSHED === "true" &&
    evaluation.shouldPublishPr;
  if (!shouldOpen) return { number: "", url: "" };
  const runId = env.GITHUB_RUN_ID ?? env.RUN_ID ?? "run";
  return openDraftPr({
    apiUrl: (env.GITHUB_API_URL ?? "https://api.github.com").trim(),
    token: (env.GH_TOKEN ?? "").trim(),
    repository: (env.GITHUB_REPOSITORY ?? "").trim(),
    title: `chore(ad-hoc): ${capability} (${runId})`,
    body: evaluation.reportMarkdown,
    headBranch: (env.TARGET_BRANCH ?? "").trim(),
    baseBranch: (env.BASE_BRANCH ?? "main").trim(),
  });
}

function buildBaseOutputs(evaluation, reportDir) {
  const taskResult =
    evaluation.outcome === "failed"
      ? "failure"
      : evaluation.outcome === "skipped"
        ? "skipped"
        : "success";
  return {
    outcome: evaluation.outcome,
    "task-result": taskResult,
    "should-publish": String(evaluation.shouldPublishPr),
    "publish-blocked-reason": evaluation.publishBlockedReason,
    "harness-problems-count": String(evaluation.harnessProblems.length),
    "report-dir": reportDir,
  };
}

export async function runPublish({ env = process.env, openDraftPr = ensureDraftPullRequest } = {}) {
  const capability = (env.CAPABILITY ?? "simplify-code").trim();
  const mode = (env.MODE ?? "readonly").trim();
  const patchFile = findNonEmptyPatchFile(env.PATCH_PATH ?? "");
  const patchText = patchFile ? readFileSync(patchFile, "utf8") : "";
  const reportDir = (
    env.REPORT_DIR ?? path.join(env.RUNNER_TEMP ?? tmpdir(), "ad-hoc-report")
  ).trim();

  const evaluation = evaluateAdHocResult({
    capability,
    mode,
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
      evaluation,
      openDraftPr,
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const failedReason = `draft PR creation failed: ${detail}`;
    const failedResult = {
      ...evaluation.resultJson,
      outcome: "failed",
      shouldPublishPr: false,
      publishBlockedReason: failedReason,
    };
    writeFileSync(
      path.join(reportDir, "result.json"),
      `${JSON.stringify(failedResult, null, 2)}\n`,
    );
    appendFileSync(path.join(reportDir, "report.md"), `\n> **Publish Error:** ${failedReason}\n`);
    if (env.GITHUB_OUTPUT) {
      writeGithubOutputs(
        {
          outcome: "failed",
          "task-result": "failure",
          "should-publish": "false",
          "publish-blocked-reason": failedReason,
        },
        env.GITHUB_OUTPUT,
      );
    }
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
