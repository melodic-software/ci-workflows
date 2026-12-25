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

const MAX_PR_PAGES = 20;

function splitRepo(repository) {
  const [owner = "", repo = ""] = String(repository || "").split("/");
  return { owner, repo };
}

function githubHeaders(token) {
  return {
    accept: "application/vnd.github+json",
    authorization: `Bearer ${token}`,
    "user-agent": "melodic-ci-workflows-ad-hoc-agent",
  };
}

function isSameRepoMatchingPr(pr, repository, prefix) {
  return (
    pr?.head?.repo?.full_name === repository &&
    typeof pr?.head?.ref === "string" &&
    pr.head.ref.startsWith(prefix)
  );
}

export async function countOpenCapabilityPrs({
  apiUrl,
  token,
  repository,
  capability,
  limit,
  fetchImpl = fetch,
}) {
  if (!token || !repository) return 0;
  const { owner, repo } = splitRepo(repository);
  if (!owner || !repo) return 0;
  const prefix = `automation/ad-hoc-${capability}-`;
  const base = `${apiUrl.replace(/\/$/u, "")}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls`;
  let count = 0;
  for (let page = 1; page <= MAX_PR_PAGES; page += 1) {
    const response = await fetchImpl(`${base}?state=open&per_page=100&page=${page}`, {
      headers: githubHeaders(token),
    });
    if (!response.ok) {
      throw new Error(`Failed to list open PRs for cap check (HTTP ${response.status})`);
    }
    const pulls = await response.json();
    if (!Array.isArray(pulls) || pulls.length === 0) break;
    count += pulls.filter((pr) => isSameRepoMatchingPr(pr, repository, prefix)).length;
    if (count >= limit || pulls.length < 100) break;
  }
  return count;
}

async function resolveBranchHeadSha({
  apiUrl,
  token,
  repository,
  baseBranch,
  defaultBranch,
  fallbackSha,
  fetchImpl = fetch,
}) {
  if (!baseBranch || baseBranch === defaultBranch || !token || !repository) {
    return fallbackSha;
  }
  const { owner, repo } = splitRepo(repository);
  if (!owner || !repo) return fallbackSha;
  const refPath = baseBranch.split("/").map(encodeURIComponent).join("/");
  const url = `${apiUrl.replace(/\/$/u, "")}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/ref/heads/${refPath}`;
  const response = await fetchImpl(url, { headers: githubHeaders(token) });
  if (!response.ok) {
    throw new Error(`Failed to resolve base-branch "${baseBranch}" (HTTP ${response.status})`);
  }
  const data = await response.json();
  const sha = typeof data?.object?.sha === "string" ? data.object.sha.trim() : "";
  if (!/^[0-9a-f]{40}$/iu.test(sha)) {
    throw new Error(`Resolved ref for base-branch "${baseBranch}" has no valid commit SHA`);
  }
  return sha;
}

function resolveIssueArtifactNumberByName({ ref, token, targetRepo, execImpl = execFileSync }) {
  const stdout = execImpl(
    "gh",
    [
      "issue",
      "artifact",
      "list",
      String(ref.issueNumber),
      "--repo",
      targetRepo,
      "--json",
      "number,name",
    ],
    {
      encoding: "utf8",
      env: { ...process.env, ...(token ? { GH_TOKEN: token } : {}) },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const parsed = JSON.parse(stdout);
  const list = Array.isArray(parsed) ? parsed : [];
  const matched = list.find(
    (item) => item?.name === ref.artifactName && Number.isInteger(item?.number),
  );
  if (!matched) {
    throw new Error(
      `Issue artifact named "${ref.artifactName}" not found on ${targetRepo}#${ref.issueNumber}`,
    );
  }
  return matched.number;
}

export function downloadIssueArtifactText({
  ref,
  token,
  currentRepository,
  execImpl = execFileSync,
}) {
  const targetRepo = `${ref.owner}/${ref.repo}`;
  if (targetRepo !== currentRepository) {
    throw new Error(
      `issue-artifact-ref (${targetRepo}) must target the current repository (${currentRepository})`,
    );
  }
  const artifactNumber =
    ref.artifactNumber === null
      ? ref.artifactName
        ? resolveIssueArtifactNumberByName({ ref, token, targetRepo, execImpl })
        : null
      : ref.artifactNumber;
  const workDir = mkdtempSync(path.join(tmpdir(), "ad-hoc-artifact-"));
  try {
    const args = ["issue", "artifact", "download", String(ref.issueNumber)];
    if (artifactNumber !== null) args.push(String(artifactNumber));
    args.push("--repo", targetRepo, "--dir", workDir);
    execImpl("gh", args, {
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

function envStr(env, key, fallback = "") {
  return (env[key] ?? fallback).trim();
}

function readPrepareParams(env) {
  const defaultTemp = path.join(env.RUNNER_TEMP ?? tmpdir(), "ad-hoc-context");
  return {
    repository: envStr(env, "GITHUB_REPOSITORY"),
    apiUrl: envStr(env, "GITHUB_API_URL", "https://api.github.com"),
    token: envStr(env, "GH_TOKEN"),
    eventName: env.EVENT_NAME ?? env.GITHUB_EVENT_NAME ?? "",
    capability: envStr(env, "CAPABILITY", "simplify-code"),
    mode: envStr(env, "MODE", "readonly"),
    baseBranch: envStr(env, "BASE_BRANCH", "main") || "main",
    defaultBranch: envStr(env, "DEFAULT_BRANCH", "main") || "main",
    headSha: envStr(env, "HEAD_SHA") || envStr(env, "GITHUB_SHA"),
    runId: envStr(env, "GITHUB_RUN_ID") || envStr(env, "RUN_ID", "0"),
    runAttempt: envStr(env, "GITHUB_RUN_ATTEMPT") || envStr(env, "RUN_ATTEMPT", "1"),
    taskInstructions: env.TASK_INSTRUCTIONS,
    issueArtifactRef: env.ISSUE_ARTIFACT_REF,
    excludePaths: env.EXCLUDE_PATHS,
    maxOpenPrs: resolveMaxOpenPrsInput(env),
    hasBroker: Boolean(envStr(env, "BROKER_URL") && envStr(env, "BROKER_AUDIENCE")),
    contextDir: envStr(env, "CONTEXT_DIR", defaultTemp),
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
  return `automation-ad-hoc-context-${decision.context.capability}-${decision.context.mode}-${params.runId}-${params.runAttempt}`;
}

export async function runPrepare({
  env = process.env,
  countOpenPrs = countOpenCapabilityPrs,
  fetchIssueArtifact = downloadIssueArtifactText,
  resolveBaseSha = resolveBranchHeadSha,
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
          "exclude-paths": "[]",
          "context-dir": "",
          "artifact-name": "",
        },
        params.githubOutput,
      );
    }
    throw new Error(`Invalid ad-hoc-agent input: ${message}`);
  }

  const resolvedHeadSha = await resolveBaseSha({
    apiUrl: params.apiUrl,
    token: params.token,
    repository: params.repository,
    baseBranch: preliminary.context.base_branch,
    defaultBranch: params.defaultBranch,
    fallbackSha: params.headSha,
  });

  const openPrCount =
    preliminary.context.mode === "draft-pr" && params.hasBroker
      ? await countOpenPrs({
          apiUrl: params.apiUrl,
          token: params.token,
          repository: params.repository,
          capability: preliminary.context.capability,
          limit: preliminary.context.max_open_prs,
        })
      : 0;

  const decision = prepareAdHocContext({ ...params, headSha: resolvedHeadSha, openPrCount });
  const artifactName = stageContextFiles({ decision, params, fetchIssueArtifact });
  const ctx = decision.context ?? preliminary.context;
  const canPublish = decision.shouldRun && ctx.mode === "draft-pr" && params.hasBroker;
  const outputs = {
    "should-run": String(decision.shouldRun),
    "can-publish": String(canPublish),
    "skip-reason": decision.skipReason,
    capability: ctx.capability,
    mode: ctx.mode,
    "base-branch": ctx.base_branch,
    "head-sha": ctx.head_sha,
    "target-branch": ctx.target_branch,
    "exclude-paths": JSON.stringify(ctx.exclude_paths),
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
