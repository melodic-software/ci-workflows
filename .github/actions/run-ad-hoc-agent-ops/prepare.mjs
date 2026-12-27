#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import {
  buildContextManifest,
  formatUntrustedIssueArtifactDocument,
  formatUntrustedPrefetchedDocument,
  isAdHocPrMode,
  MAX_ARTIFACT_BYTES,
  prefetchFilenameForUrl,
  prepareAdHocContext,
} from "#automation-core/capabilities/ad-hoc";
import { buildGithubApiHeaders } from "#automation-core/code-hosting";
import { writeGithubOutputs } from "#automation-core/runtime";

import { hasTrustedArtifactProvenance } from "../../scripts/automation-work-ops.mjs";
import { fetchAllowlistedDocUrl, resolveContextRepoIds } from "./prepare-prefetch.mjs";
import { prepareCapabilityInstructions } from "./prepare-prompts.mjs";

const MAX_PR_PAGES = 20;
const AD_HOC_USER_AGENT = "melodic-ci-workflows-ad-hoc-agent";

function splitRepo(repository) {
  const [owner = "", repo = ""] = String(repository || "").split("/");
  return { owner, repo };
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
      headers: buildGithubApiHeaders({ token, userAgent: AD_HOC_USER_AGENT }),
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
  const response = await fetchImpl(url, {
    headers: buildGithubApiHeaders({ token, userAgent: AD_HOC_USER_AGENT }),
  });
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

function listIssueArtifactEntries({ ref, token, targetRepo, execImpl = execFileSync }) {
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
      "number,name,creator,updatedByActor",
    ],
    {
      encoding: "utf8",
      env: { ...process.env, ...(token ? { GH_TOKEN: token } : {}) },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const parsed = JSON.parse(stdout);
  return Array.isArray(parsed) ? parsed : [];
}

function selectMatchingIssueArtifact(list, ref) {
  let matched = null;
  for (const item of list) {
    if (!Number.isInteger(item?.number)) continue;
    if (ref.artifactNumber !== null) {
      if (item.number === ref.artifactNumber) return item;
      continue;
    }
    if (ref.artifactName && item?.name !== ref.artifactName) continue;
    if (!matched || item.number >= matched.number) {
      matched = item;
    }
  }
  return matched;
}

function resolveTrustedIssueArtifactNumber({ ref, token, targetRepo, execImpl = execFileSync }) {
  const list = listIssueArtifactEntries({ ref, token, targetRepo, execImpl });
  const matched = selectMatchingIssueArtifact(list, ref);
  if (!matched) {
    throw new Error(
      `Issue artifact ${ref.artifactName ? `named "${ref.artifactName}"` : `#${ref.artifactNumber ?? "latest"}`} not found on ${targetRepo}#${ref.issueNumber}`,
    );
  }
  if (!hasTrustedArtifactProvenance(matched)) {
    throw new Error(
      `Issue artifact ${ref.canonical} rejected due to untrusted creator or editor provenance`,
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
  const artifactNumber = resolveTrustedIssueArtifactNumber({
    ref,
    token,
    targetRepo,
    execImpl,
  });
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

function envStr(env, key, fallback = "") {
  return (env[key] ?? fallback).trim();
}

function parseStrictHoldOption(raw) {
  if (typeof raw === "boolean") return raw;
  if (raw === undefined || raw === null || raw === "" || raw === "false") {
    return false;
  }
  if (raw === "true") {
    return true;
  }
  throw new Error(
    `Invalid hold option: expected true, false, or empty; got ${JSON.stringify(raw)}`,
  );
}

function readPrepareParams(env) {
  const defaultTemp = path.join(env.RUNNER_TEMP ?? tmpdir(), "ad-hoc-context");
  const rawHold = envStr(env, "HOLD_INPUT") || resolveOptionField(env, "HOLD", ["hold"]);
  return {
    repository: envStr(env, "GITHUB_REPOSITORY"),
    apiUrl: envStr(env, "GITHUB_API_URL", "https://api.github.com"),
    token: envStr(env, "GH_TOKEN"),
    eventName: env.EVENT_NAME ?? env.GITHUB_EVENT_NAME ?? "",
    capability: envStr(env, "CAPABILITY", "simplify-code"),
    mode: envStr(env, "MODE", "readonly"),
    hold: parseStrictHoldOption(rawHold),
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
    allowedPrefetchHosts: envStr(env, "ALLOWED_PREFETCH_HOSTS"),
    maxOpenPrs: resolveOptionField(env, "MAX_OPEN_PRS", ["max-open-prs", "maxOpenPrs"]),
    callerVisibility: envStr(env, "CALLER_REPO_VISIBILITY"),
    hasBroker: Boolean(envStr(env, "BROKER_URL") && envStr(env, "BROKER_AUDIENCE")),
    contextDir: envStr(env, "CONTEXT_DIR", defaultTemp),
    githubOutput: env.GITHUB_OUTPUT ?? "",
  };
}

async function stageContextFiles({
  decision,
  params,
  fetchIssueArtifact,
  fetchUrl,
  loadCapabilityInstructions = prepareCapabilityInstructions,
}) {
  if (!decision.shouldRun || !decision.context) {
    return { artifactName: "", context: decision.context };
  }
  const stagedInstructions = loadCapabilityInstructions({
    capability: decision.context.capability,
    mode: decision.context.mode,
  });
  const stagedContext = stagedInstructions
    ? {
        ...decision.context,
        capability_instructions_file: stagedInstructions.contextPath,
        upstream_prompts_sha: stagedInstructions.sourceCommit,
      }
    : decision.context;
  mkdirSync(params.contextDir, { recursive: true });
  if (stagedInstructions) {
    writeFileSync(
      path.join(params.contextDir, stagedInstructions.fileName),
      stagedInstructions.content,
      "utf8",
    );
  }
  writeFileSync(
    path.join(params.contextDir, "context.json"),
    `${JSON.stringify(stagedContext, null, 2)}\n`,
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
      const rawText = await fetchUrl(url, {
        allowedPrefetchHosts: params.allowedPrefetchHosts,
        repository: params.repository,
      });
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
  return {
    artifactName: `automation-ad-hoc-context-${stagedContext.capability}-${stagedContext.mode}-${params.runId}-${params.runAttempt}`,
    context: stagedContext,
  };
}

function failFastMissingBroker({ preliminary, params, resolvedHeadSha }) {
  const ctx = preliminary.context;
  const skipReason = `broker-not-configured: mode "${ctx.mode}" requires broker-url and broker-audience to publish a pull request`;
  const outputs = {
    "should-run": "false",
    "can-publish": "false",
    "skip-reason": skipReason,
    capability: ctx.capability,
    mode: ctx.mode,
    hold: String(ctx.hold),
    "base-branch": ctx.base_branch,
    "head-sha": resolvedHeadSha,
    "target-branch": "",
    "exclude-paths": JSON.stringify(ctx.exclude_paths),
    "context-repos": JSON.stringify(ctx.context_repos),
    "context-repo-ids": "",
    "context-dir": "",
    "artifact-name": "",
  };
  if (params.githubOutput) {
    writeGithubOutputs(outputs, params.githubOutput);
  }
  return {
    decision: {
      ...preliminary,
      shouldRun: false,
      skipReason,
    },
    outputs,
  };
}

function applyExternalContextHold(decision, preliminary) {
  const baseCtx = decision.context ?? preliminary.context;
  const hasExternalContext = Boolean(
    decision.parsedArtifactRef ||
      baseCtx.context_repos.length > 0 ||
      baseCtx.prefetch_urls.length > 0,
  );
  const effectiveHold = Boolean(baseCtx.hold || (baseCtx.mode === "pr" && hasExternalContext));
  const ctx = effectiveHold === baseCtx.hold ? baseCtx : { ...baseCtx, hold: effectiveHold };
  const effectiveDecision =
    decision.context && ctx !== baseCtx ? { ...decision, context: ctx } : decision;
  return { ctx, effectiveDecision };
}

export async function runPrepare({
  env = process.env,
  countOpenPrs = countOpenCapabilityPrs,
  fetchIssueArtifact = downloadIssueArtifactText,
  resolveBaseSha = resolveBranchHeadSha,
  fetchUrl = (url, options) => fetchAllowlistedDocUrl(url, fetch, options),
  resolveRepoIds = resolveContextRepoIds,
  loadCapabilityInstructions = prepareCapabilityInstructions,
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
          hold: String(String(params.hold).trim().toLowerCase() === "true"),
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

  const prMode = isAdHocPrMode(preliminary.context.mode);
  if (prMode && !params.hasBroker) {
    return failFastMissingBroker({ preliminary, params, resolvedHeadSha });
  }

  const openPrCount = prMode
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
  const { ctx, effectiveDecision } = applyExternalContextHold(decision, preliminary);
  const repoIds =
    effectiveDecision.shouldRun && ctx.context_repos.length > 0
      ? await resolveRepoIds({
          apiUrl: params.apiUrl,
          token: params.token,
          repos: ctx.context_repos,
          explicitIds: params.contextRepoIds,
          callerVisibility: params.callerVisibility,
        })
      : [];
  const { artifactName, context: stagedContext } = await stageContextFiles({
    decision: effectiveDecision,
    params,
    fetchIssueArtifact,
    fetchUrl,
    loadCapabilityInstructions,
  });
  const finalDecision =
    stagedContext && stagedContext !== effectiveDecision.context
      ? { ...effectiveDecision, context: stagedContext }
      : effectiveDecision;
  const canPublish = finalDecision.shouldRun && prMode && params.hasBroker;
  const outputs = {
    "should-run": String(finalDecision.shouldRun),
    "can-publish": String(canPublish),
    "skip-reason": finalDecision.skipReason,
    capability: ctx.capability,
    mode: ctx.mode,
    hold: String(ctx.hold),
    "base-branch": ctx.base_branch,
    "head-sha": ctx.head_sha,
    "target-branch": ctx.target_branch,
    "exclude-paths": JSON.stringify(ctx.exclude_paths),
    "context-repos": JSON.stringify(ctx.context_repos),
    "context-repo-ids": repoIds.join(","),
    "context-dir": finalDecision.shouldRun ? params.contextDir : "",
    "artifact-name": artifactName,
  };
  if (params.githubOutput) {
    writeGithubOutputs(outputs, params.githubOutput);
  }
  return { decision: finalDecision, outputs };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  runPrepare().catch((error) => {
    process.stderr.write(`::error::${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
