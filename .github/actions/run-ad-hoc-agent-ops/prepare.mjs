#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import {
  isAdHocPrMode,
  MAX_ARTIFACT_BYTES,
  prepareAdHocContext,
} from "#automation-core/capabilities/ad-hoc";
import { buildGithubApiHeaders } from "#automation-core/code-hosting";
import { writeGithubOutputs, writeStepSummary } from "#automation-core/runtime";
import workflowCommands from "#scripts/workflow-commands";

import { hasTrustedArtifactProvenance } from "../../scripts/automation-work-ops.mjs";
import { resolveClosesIssue } from "./closes-issue.mjs";
import { stageContextFiles } from "./prepare-context.mjs";
import { readPrepareParams } from "./prepare-inputs.mjs";
import { fetchAllowlistedDocUrl, resolveContextRepoIds } from "./prepare-prefetch.mjs";
import { checkPrAdmission } from "./pull-request-admission.mjs";

const MAX_PR_PAGES = 20;
const PR_PAGE_SIZE = 100;
const AD_HOC_USER_AGENT = "melodic-ci-workflows-ad-hoc-agent";
const REFUSAL_TITLE = "Ad-hoc run refused";
const PR_COUNT_REMEDY =
  "Fix: verify repository access and pull-requests: read. Not a fix: raising the PR limits.";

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

export async function countOpenPullRequests({
  apiUrl,
  token,
  repository,
  capability,
  limit,
  fetchImpl = fetch,
}) {
  const { owner, repo } = splitRepo(repository);
  if (!token || !owner || !repo) {
    throw new Error(`Cannot count open PRs without a token and repository. ${PR_COUNT_REMEDY}`);
  }
  const prefix = `automation/ad-hoc-${capability}-`;
  const base = `${apiUrl.replace(/\/$/u, "")}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls`;
  let count = 0;
  for (let page = 1; page <= MAX_PR_PAGES; page += 1) {
    const response = await fetchImpl(`${base}?state=open&per_page=${PR_PAGE_SIZE}&page=${page}`, {
      headers: buildGithubApiHeaders({ token, userAgent: AD_HOC_USER_AGENT }),
    });
    if (!response.ok) {
      throw new Error(`Failed to list open PRs (HTTP ${response.status}). ${PR_COUNT_REMEDY}`);
    }
    const pulls = await response.json();
    if (!Array.isArray(pulls)) throw new Error(`Expected a list of open PRs. ${PR_COUNT_REMEDY}`);
    count += pulls.filter((pr) => isSameRepoMatchingPr(pr, repository, prefix)).length;
    if (count >= limit || pulls.length < PR_PAGE_SIZE) return count;
  }
  throw new Error(
    `Open PRs exceeded the ${MAX_PR_PAGES}-page scan. Fix: reduce the backlog. Not a fix: counting a partial result.`,
  );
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
  if (!matched && ref.artifactNumber === null && !ref.artifactName) {
    throw new Error(
      `${targetRepo}#${ref.issueNumber} has no Issue Artifact. issue_artifact_ref reads an artifact, not the text of the issue. Fix: name the issue in task_instructions, or use an artifact that a trusted run made. To close the issue, use closes_issue.`,
    );
  }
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
  const artifactNumber = resolveTrustedIssueArtifactNumber({ ref, token, targetRepo, execImpl });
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

async function refuseRun(preliminary, skipReason, env) {
  const ctx = preliminary.context;
  process.stdout.write(
    `::notice title=${REFUSAL_TITLE}::${workflowCommands.escapeData(skipReason)}\n`,
  );
  await writeStepSummary(`## ${REFUSAL_TITLE}\n\n${skipReason}`, env.GITHUB_STEP_SUMMARY ?? "");
  const outputs = {
    "should-run": "false",
    "can-publish": "false",
    "skip-reason": skipReason,
    capability: ctx.capability,
    mode: ctx.mode,
    hold: String(ctx.hold),
    "base-branch": ctx.base_branch,
    "head-sha": ctx.head_sha,
    "target-branch": "",
    "exclude-paths": JSON.stringify(ctx.exclude_paths),
    "context-repos": JSON.stringify(ctx.context_repos),
    "context-repo-ids": "",
    "context-dir": "",
    "artifact-name": "",
  };
  writeGithubOutputs(outputs, env.GITHUB_OUTPUT ?? "");
  return { decision: { ...preliminary, shouldRun: false, skipReason }, outputs };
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

async function checkModeAdmission({ params, context, workspace, countOpenPrs }) {
  if (context.mode === "verify" && !params.allowVerifyShell) {
    return {
      skipReason:
        "verify-shell-disabled: automation.json sets capabilities.ad-hoc-agent.allowVerifyShell to false. Fix: use readonly or enable allowVerifyShell after owner review. Not a fix: switching to draft-pr.",
    };
  }
  return isAdHocPrMode(context.mode)
    ? checkPrAdmission({ params, context, workspace, countOpenPrs })
    : {};
}

export async function runPrepare({
  env = process.env,
  countOpenPrs = countOpenPullRequests,
  fetchIssueArtifact = downloadIssueArtifactText,
  resolveBaseSha = resolveBranchHeadSha,
  fetchUrl = (url, options) => fetchAllowlistedDocUrl(url, fetch, options),
  resolveRepoIds = resolveContextRepoIds,
  loadCapabilityInstructions,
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

  const { context } = preliminary;
  const prMode = isAdHocPrMode(context.mode);
  const closesIssue = await resolveClosesIssue(params);
  const admission = await checkModeAdmission({
    params,
    context,
    workspace: env.GITHUB_WORKSPACE,
    countOpenPrs,
  });
  if (admission.skipReason) return refuseRun(preliminary, admission.skipReason, env);

  const resolvedHeadSha = await resolveBaseSha({
    apiUrl: params.apiUrl,
    token: params.token,
    repository: params.repository,
    baseBranch: context.base_branch,
    defaultBranch: params.defaultBranch,
    fallbackSha: params.headSha,
  });

  const decision = prepareAdHocContext({
    ...params,
    headSha: resolvedHeadSha,
    openPrCount: admission.openPrCount,
  });
  if (!decision.shouldRun) {
    const reason = `${decision.skipReason} for ${context.capability}. Fix: merge or close a PR for this capability, or use readonly. Not a fix: closing an unrelated PR.`;
    return refuseRun(decision, reason, env);
  }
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
    "closes-issue": closesIssue,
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
