#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import {
  formatUntrustedIssueArtifactDocument,
  MAX_ARTIFACT_BYTES,
  prepareAdHocContext,
} from "#automation-core/capabilities/ad-hoc";
import { writeGithubOutputs } from "#automation-core/runtime";

function splitRepo(repository) {
  const [owner = "", repo = ""] = String(repository || "").split("/");
  return { owner, repo };
}

async function countOpenCapabilityPrs({ apiUrl, token, repository, capability }) {
  if (!token || !repository) return 0;
  const { owner, repo } = splitRepo(repository);
  if (!owner || !repo) return 0;
  const prefix = `automation/ad-hoc-${capability}-`;
  const url = `${apiUrl.replace(/\/$/u, "")}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls?state=open&per_page=100`;
  const response = await fetch(url, {
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "user-agent": "melodic-ci-workflows-ad-hoc-agent",
    },
  });
  if (!response.ok) {
    throw new Error(`Failed to list open PRs for cap check (HTTP ${response.status})`);
  }
  const pulls = await response.json();
  if (!Array.isArray(pulls)) return 0;
  return pulls.filter((pr) => typeof pr?.head?.ref === "string" && pr.head.ref.startsWith(prefix))
    .length;
}

function downloadIssueArtifactText({ ref, token, currentRepository }) {
  const targetRepo = `${ref.owner}/${ref.repo}`;
  if (targetRepo !== currentRepository) {
    throw new Error(
      `issue-artifact-ref (${targetRepo}) must target the current repository (${currentRepository})`,
    );
  }
  const workDir = mkdtempSync(path.join(tmpdir(), "ad-hoc-artifact-"));
  try {
    const args = [
      "issue",
      "artifact",
      "download",
      String(ref.issueNumber),
      "--repo",
      targetRepo,
      "--dir",
      workDir,
    ];
    if (ref.artifactNumber !== null) {
      args.push("--artifact", String(ref.artifactNumber));
    } else if (ref.artifactName) {
      args.push("--name", ref.artifactName);
    }
    execFileSync("gh", args, {
      encoding: "utf8",
      env: { ...process.env, ...(token ? { GH_TOKEN: token } : {}) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const files = readdirSync(workDir, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name)
      .sort();
    if (files.length === 0) {
      throw new Error(`No artifact file downloaded for ${ref.canonical}`);
    }
    return readFileSync(path.join(workDir, files[0]), "utf8").slice(0, MAX_ARTIFACT_BYTES);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

function resolveMaxOpenPrsInput(env) {
  if (env.MAX_OPEN_PRS !== undefined && env.MAX_OPEN_PRS !== "") return env.MAX_OPEN_PRS;
  const rawOpts = (env.OPTIONS_JSON ?? "").trim();
  if (!rawOpts) return undefined;
  try {
    const parsed = JSON.parse(rawOpts);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed["max-open-prs"] ?? parsed.maxOpenPrs)
      : undefined;
  } catch {
    return undefined;
  }
}

function readPrepareParams(env) {
  return {
    repository: (env.GITHUB_REPOSITORY ?? "").trim(),
    apiUrl: (env.GITHUB_API_URL ?? "https://api.github.com").trim(),
    token: (env.GH_TOKEN ?? "").trim(),
    eventName: env.EVENT_NAME ?? env.GITHUB_EVENT_NAME ?? "",
    capability: (env.CAPABILITY ?? "simplify-code").trim(),
    mode: (env.MODE ?? "readonly").trim(),
    baseBranch: env.BASE_BRANCH ?? "main",
    headSha: (env.HEAD_SHA ?? env.GITHUB_SHA ?? "").trim(),
    runId: (env.GITHUB_RUN_ID ?? env.RUN_ID ?? "0").trim(),
    runAttempt: (env.GITHUB_RUN_ATTEMPT ?? env.RUN_ATTEMPT ?? "1").trim(),
    taskInstructions: env.TASK_INSTRUCTIONS,
    issueArtifactRef: env.ISSUE_ARTIFACT_REF,
    excludePaths: env.EXCLUDE_PATHS,
    maxOpenPrs: resolveMaxOpenPrsInput(env),
    contextDir: (
      env.CONTEXT_DIR ?? path.join(env.RUNNER_TEMP ?? tmpdir(), "ad-hoc-context")
    ).trim(),
    githubOutput: env.GITHUB_OUTPUT ?? "",
  };
}

function stageContextFiles({ decision, params, fetchIssueArtifact }) {
  if (!decision.shouldRun || !decision.context) return "";
  mkdirSync(params.contextDir, { recursive: true });
  writeFileSync(
    path.join(params.contextDir, "context.json"),
    `${JSON.stringify(decision.context, null, 2)}\n`,
  );
  if (decision.parsedArtifactRef) {
    const rawArtifact = fetchIssueArtifact({
      ref: decision.parsedArtifactRef,
      token: params.token,
      currentRepository: params.repository,
    });
    writeFileSync(
      path.join(params.contextDir, "untrusted-issue-artifact.md"),
      formatUntrustedIssueArtifactDocument(decision.parsedArtifactRef, rawArtifact),
    );
  }
  return `automation-ad-hoc-context-${params.runId}-${params.runAttempt}`;
}

export async function runPrepare({
  env = process.env,
  countOpenPrs = countOpenCapabilityPrs,
  fetchIssueArtifact = downloadIssueArtifactText,
} = {}) {
  const params = readPrepareParams(env);
  const preliminary = prepareAdHocContext({ ...params, openPrCount: 0 });
  if (!preliminary.ok || !preliminary.context) {
    const message = preliminary.errors.join("; ");
    if (params.githubOutput) {
      writeGithubOutputs(
        {
          "should-run": "false",
          "can-publish": "false",
          "skip-reason": message || "invalid-input",
          capability: params.capability,
          mode: params.mode,
          "base-branch": params.baseBranch,
          "head-sha": params.headSha,
          "target-branch": "",
          "context-dir": "",
          "artifact-name": "",
        },
        params.githubOutput,
      );
    }
    throw new Error(`Invalid ad-hoc-agent input: ${message}`);
  }

  const openPrCount =
    preliminary.context.mode === "draft-pr"
      ? await countOpenPrs({
          apiUrl: params.apiUrl,
          token: params.token,
          repository: params.repository,
          capability: preliminary.context.capability,
        })
      : 0;

  const decision = prepareAdHocContext({ ...params, openPrCount });
  const artifactName = stageContextFiles({ decision, params, fetchIssueArtifact });
  const ctx = decision.context ?? preliminary.context;
  const hasBroker = Boolean((env.BROKER_URL ?? "").trim() && (env.BROKER_AUDIENCE ?? "").trim());
  const canPublish = decision.shouldRun && ctx.mode === "draft-pr" && hasBroker;
  const outputs = {
    "should-run": String(decision.shouldRun),
    "can-publish": String(canPublish),
    "skip-reason": decision.skipReason,
    capability: ctx.capability,
    mode: ctx.mode,
    "base-branch": ctx.base_branch,
    "head-sha": ctx.head_sha,
    "target-branch": ctx.target_branch,
    "context-dir": decision.shouldRun ? params.contextDir : "",
    "artifact-name": artifactName,
  };
  if (params.githubOutput) {
    writeGithubOutputs(outputs, params.githubOutput);
  }
  return { decision, outputs };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  runPrepare().catch((error) => {
    process.stderr.write(`::error::${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
