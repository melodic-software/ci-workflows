#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import {
  ALLOWED_PREFETCH_HOSTS,
  buildContextManifest,
  formatUntrustedIssueArtifactDocument,
  formatUntrustedPrefetchedDocument,
  MAX_ARTIFACT_BYTES,
  MAX_PREFETCH_BYTES,
  prefetchFilenameForUrl,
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

function resolveOptionField(env, envKey, optKeys) {
  if (env[envKey] !== undefined && env[envKey] !== "") return env[envKey];
  const rawOpts = (env.OPTIONS_JSON ?? "").trim();
  if (!rawOpts) return undefined;
  try {
    const parsed = JSON.parse(rawOpts);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    for (const key of optKeys) {
      if (parsed[key] !== undefined && parsed[key] !== null) return parsed[key];
    }
    return undefined;
  } catch {
    return undefined;
  }
}

async function readBoundedResponseText(response, maxBytes) {
  if (!response.body) {
    return (await response.text()).slice(0, maxBytes);
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      const remaining = maxBytes - total;
      const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      chunks.push(slice);
      total += slice.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8");
}

async function fetchAllowlistedDocUrl(url, fetchImpl = fetch) {
  const response = await fetchImpl(url, {
    redirect: "manual",
    signal: AbortSignal.timeout(15_000),
    headers: {
      accept: "text/plain, text/markdown, text/html;q=0.8",
      "user-agent": "melodic-ci-workflows-prefetch",
    },
  });
  if (response.status >= 300 && response.status < 400) {
    const location = response.headers.get("location") ?? "";
    const target = new URL(location, url);
    if (
      target.protocol !== "https:" ||
      target.username !== "" ||
      target.password !== "" ||
      !ALLOWED_PREFETCH_HOSTS.has(target.hostname.toLowerCase())
    ) {
      throw new Error(`Prefetch URL "${url}" redirected to disallowed target "${target.hostname}"`);
    }
    const follow = await fetchImpl(target.toString(), {
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    if (!follow.ok) throw new Error(`Prefetch URL "${url}" failed (HTTP ${follow.status})`);
    return readBoundedResponseText(follow, MAX_PREFETCH_BYTES);
  }
  if (!response.ok) throw new Error(`Prefetch URL "${url}" failed (HTTP ${response.status})`);
  return readBoundedResponseText(response, MAX_PREFETCH_BYTES);
}

function parseExplicitRepoIds(raw) {
  if (raw === undefined || raw === null || raw === "") return [];
  const items = Array.isArray(raw) ? raw : String(raw).split(/[\s,]+/u);
  const ids = [];
  const seen = new Set();
  for (const item of items) {
    const text = String(item).trim();
    if (!text) continue;
    if (!/^[1-9][0-9]*$/u.test(text)) {
      throw new Error(`Invalid context-repo-ids entry "${text}": expected positive integer`);
    }
    const id = Number.parseInt(text, 10);
    if (!seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  if (ids.length > 20) {
    throw new Error("context-repo-ids may name at most 20 repositories");
  }
  return ids;
}

async function resolveContextRepoIds({ apiUrl, token, repos, explicitIds, fetchImpl = fetch }) {
  const parsedExplicit = parseExplicitRepoIds(explicitIds);
  if (parsedExplicit.length > 0) return parsedExplicit;
  if (!repos || repos.length === 0) return [];
  const ids = [];
  for (const slug of repos) {
    const { owner, repo } = splitRepo(slug);
    const url = `${apiUrl.replace(/\/$/u, "")}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
    const headers = token
      ? githubHeaders(token)
      : {
          accept: "application/vnd.github+json",
          "user-agent": "melodic-ci-workflows-ad-hoc-agent",
        };
    const response = await fetchImpl(url, {
      headers,
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      throw new Error(
        `Failed to resolve context_repo "${slug}" metadata (HTTP ${response.status}); for private sibling repos pass explicit context-repo-ids in options-json`,
      );
    }
    const data = await response.json();
    if (!Number.isSafeInteger(data?.id) || data.id <= 0) {
      throw new Error(`Resolved context_repo "${slug}" returned no numeric repository id`);
    }
    ids.push(data.id);
  }
  return ids;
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
    contextRepos: resolveOptionField(env, "CONTEXT_REPOS", [
      "context-repos",
      "contextRepos",
      "context_repos",
    ]),
    contextRepoIds: resolveOptionField(env, "CONTEXT_REPO_IDS", [
      "context-repo-ids",
      "contextRepoIds",
      "context_repo_ids",
    ]),
    prefetchUrls: resolveOptionField(env, "PREFETCH_URLS", [
      "prefetch-urls",
      "prefetchUrls",
      "prefetch_urls",
    ]),
    maxOpenPrs: resolveOptionField(env, "MAX_OPEN_PRS", ["max-open-prs", "maxOpenPrs"]),
    hasBroker: Boolean(envStr(env, "BROKER_URL") && envStr(env, "BROKER_AUDIENCE")),
    contextDir: envStr(env, "CONTEXT_DIR", defaultTemp),
    githubOutput: env.GITHUB_OUTPUT ?? "",
  };
}

async function stageContextFiles({ decision, params, fetchIssueArtifact, fetchUrl }) {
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
  const prefetchedRecords = [];
  if (decision.context.prefetch_urls.length > 0) {
    const fetchedDir = path.join(params.contextDir, "fetched");
    mkdirSync(fetchedDir, { recursive: true });
    for (let i = 0; i < decision.context.prefetch_urls.length; i += 1) {
      const url = decision.context.prefetch_urls[i];
      const rawText = await fetchUrl(url);
      const doc = formatUntrustedPrefetchedDocument(url, rawText);
      const fileName = prefetchFilenameForUrl(url, i);
      writeFileSync(path.join(fetchedDir, fileName), doc.content);
      prefetchedRecords.push({
        url,
        path: `.automation-context/fetched/${fileName}`,
        bytes: doc.bytes,
        sha256: doc.sha256,
      });
    }
  }
  if (prefetchedRecords.length > 0 || decision.context.context_repos.length > 0) {
    const manifest = buildContextManifest({
      contextRepos: [],
      prefetchedUrls: prefetchedRecords,
    });
    writeFileSync(
      path.join(params.contextDir, "MANIFEST.json"),
      `${JSON.stringify(manifest, null, 2)}\n`,
    );
  }
  return `automation-ad-hoc-context-${decision.context.capability}-${decision.context.mode}-${params.runId}-${params.runAttempt}`;
}

export async function runPrepare({
  env = process.env,
  countOpenPrs = countOpenCapabilityPrs,
  fetchIssueArtifact = downloadIssueArtifactText,
  resolveBaseSha = resolveBranchHeadSha,
  fetchUrl = fetchAllowlistedDocUrl,
  resolveRepoIds = resolveContextRepoIds,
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
          "context-repos": "[]",
          "context-repo-ids": "",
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

  const decision = prepareAdHocContext({
    ...params,
    headSha: resolvedHeadSha,
    openPrCount,
  });
  const ctx = decision.context ?? preliminary.context;
  const repoIds =
    decision.shouldRun && ctx.context_repos.length > 0
      ? await resolveRepoIds({
          apiUrl: params.apiUrl,
          token: params.token,
          repos: ctx.context_repos,
          explicitIds: params.contextRepoIds,
        })
      : [];
  const artifactName = await stageContextFiles({
    decision,
    params,
    fetchIssueArtifact,
    fetchUrl,
  });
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
    "context-repos": JSON.stringify(ctx.context_repos),
    "context-repo-ids": repoIds.join(","),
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
