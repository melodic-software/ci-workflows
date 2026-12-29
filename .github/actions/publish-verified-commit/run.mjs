#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { appendFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildCreateCommitOnBranchVariables,
  isExpectedHeadMismatchError,
} from "#automation-core/code-hosting";
import { writeGithubOutputs as writeCoreGithubOutputs } from "#automation-core/runtime";

import { mergeActionOptions } from "../../scripts/merge-action-options.mts";
import {
  executeCreateCommitOnBranch,
  executeVerifiedRestCommit,
  readRemoteBranchSha,
  repoRequest,
} from "./github-commit-api.mjs";
import { prepareStagedChanges } from "./staging.mjs";

async function resolveTargetBranchState({
  apiCtx,
  createBranch,
  resetToBase,
  baseSha,
  expectedHeadOid,
  fallbackHead,
}) {
  const abortAt = (headSha) => ({
    abort: true,
    headSha,
    targetHeadOid: "",
    useAtomicResetCommit: false,
  });
  const commitOn = (targetHeadOid, useAtomicResetCommit = false) => ({
    abort: false,
    headSha: "",
    targetHeadOid,
    useAtomicResetCommit,
  });

  let remoteSha = await readRemoteBranchSha(apiCtx);
  if (remoteSha === null) {
    if (!createBranch) return abortAt(fallbackHead);
    const createRes = await repoRequest(apiCtx, "POST", "git/refs", {
      ref: `refs/heads/${apiCtx.branch}`,
      sha: baseSha,
    });
    if (createRes.ok) return commitOn(baseSha);
    if (createRes.status !== 422) {
      throw new Error(
        `Failed to create refs/heads/${apiCtx.branch} (${String(createRes.status)}): ${String(createRes.data?.message || "")}`,
      );
    }
    remoteSha = await readRemoteBranchSha(apiCtx);
    if (!remoteSha) {
      throw new Error(`Failed to create or read refs/heads/${apiCtx.branch}`);
    }
  }

  const resets = createBranch && resetToBase && remoteSha !== baseSha;
  const checksHead = !createBranch || resets;
  if (checksHead && expectedHeadOid && remoteSha !== expectedHeadOid) {
    return abortAt(remoteSha);
  }
  return resets ? commitOn(baseSha, true) : commitOn(remoteSha);
}

function readTarget(opts) {
  const [owner, repo] = String(opts.repository || "").split("/");
  if (!owner || !repo) {
    throw new Error(`Invalid repository "${opts.repository}" (expected owner/repo)`);
  }
  if (!opts.token) {
    throw new Error("GH_TOKEN is required to create a verified commit");
  }
  return {
    apiUrl: opts.apiUrl || "https://api.github.com",
    token: opts.token,
    owner,
    repo,
    branch: opts.branch.trim(),
  };
}

function readCheckedOutSha(cwd) {
  return execFileSync("git", ["rev-parse", "HEAD"], {
    cwd,
    env: { ...process.env, GIT_NO_REPLACE_OBJECTS: "1" },
    encoding: "utf8",
  }).trim();
}

async function commitStaged(opts, apiCtx, staged, state) {
  const { additions, deletions } = staged;
  const { headline, body = "" } = opts;
  if (staged.hasExecutableModeChange || state.useAtomicResetCommit) {
    return executeVerifiedRestCommit({
      ...apiCtx,
      parentSha: state.targetHeadOid,
      headline,
      body,
      additions,
      deletions,
      force: state.useAtomicResetCommit,
    });
  }
  return executeCreateCommitOnBranch({
    graphqlUrl: opts.graphqlUrl || "https://api.github.com/graphql",
    token: opts.token,
    variables: buildCreateCommitOnBranchVariables({
      repositoryNameWithOwner: opts.repository,
      branchName: apiCtx.branch,
      expectedHeadOid: state.targetHeadOid,
      headline,
      body,
      additions: additions.map(({ path: p, contents }) => ({ path: p, contents })),
      deletions,
    }),
  });
}

function isHeadMismatch(error) {
  return isExpectedHeadMismatchError(error instanceof Error ? error.message : String(error));
}

async function pushStaged(opts, apiCtx, staged, heads) {
  const createBranch = Boolean(opts.createBranch);
  const resetToBase = Boolean(opts.resetToBase);
  const maxAttempts = Math.max(1, Math.min(5, Number(opts.maxAttempts || 1)));
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const state = await resolveTargetBranchState({ apiCtx, createBranch, resetToBase, ...heads });
    if (state.abort) return { pushed: false, headSha: state.headSha };
    try {
      return { pushed: true, headSha: await commitStaged(opts, apiCtx, staged, state) };
    } catch (error) {
      const isLast = attempt >= maxAttempts;
      if (!isHeadMismatch(error) || (isLast && createBranch)) throw error;
      if (isLast) return { pushed: false, headSha: await readRemoteBranchSha(apiCtx) };
    }
  }
  return { pushed: false };
}

export async function createVerifiedCommit(opts) {
  const cwd = path.resolve(opts.cwd || process.cwd());
  const apiCtx = readTarget(opts);
  const { branch } = apiCtx;
  const expectedHeadOid = (opts.expectedHeadOid || "").trim();
  const baseSha = (opts.baseSha || "").trim() || readCheckedOutSha(cwd);
  const fallbackHead = expectedHeadOid || baseSha;

  const staged = prepareStagedChanges({
    cwd,
    structuredOutputFile: opts.structuredOutputFile,
    patchFile: opts.patchFile,
    expectedPatchSha256: opts.expectedPatchSha256 || "",
    requireExpectedPatchSha256: Boolean(opts.requireExpectedPatchSha256),
    stageDir: opts.stageDir,
    stageSubdir: opts.stageSubdir,
    enforceRestrictedPaths: opts.enforceRestrictedPaths !== false,
    disallowAgentInstructions: Boolean(opts.enforceCheckpointPaths),
    standardsDir: opts.standardsDir,
  });
  if (!staged.ready) {
    const { rejectedReason } = staged;
    return { pushed: false, branch, headSha: fallbackHead, rejectedReason };
  }

  const heads = { baseSha, expectedHeadOid, fallbackHead };
  const { pushed, headSha } = await pushStaged(opts, apiCtx, staged, heads);
  return { pushed, branch, headSha: headSha || fallbackHead, rejectedReason: "" };
}

function writeGithubOutputs(outputs) {
  const normalized = Object.fromEntries(
    Object.entries(outputs).map(([k, v]) => [k, String(v).replace(/[\r\n]+/gu, " ")]),
  );
  writeCoreGithubOutputs(normalized);
}

function sanitizeSummaryCell(value) {
  return String(value ?? "")
    .replaceAll(/[\r\n|]+/gu, " ")
    .replaceAll(/\s+/gu, " ")
    .trim();
}

export function formatCommitSummary(result) {
  const status = result.pushed ? "pushed" : "skipped";
  const shortSha = result.headSha ? result.headSha.slice(0, 7) : "none";
  const rows = [
    ["Status", `\`${status}\``],
    ["Branch", `\`${sanitizeSummaryCell(result.branch) || "unknown"}\``],
    ["Head SHA", `\`${sanitizeSummaryCell(shortSha)}\``],
  ];
  if (result.rejectedReason) {
    rows.push(["Reason", sanitizeSummaryCell(result.rejectedReason)]);
  }
  return [
    "### Verified Commit",
    "",
    "| Field | Value |",
    "| --- | --- |",
    ...rows.map(([field, value]) => `| ${field} | ${value} |`),
    "",
  ].join("\n");
}

function writeCommitSummary(result, summaryPath) {
  if (!summaryPath) return;
  try {
    if (statSync(summaryPath, { throwIfNoEntry: false })?.isDirectory()) return;
    appendFileSync(summaryPath, formatCommitSummary(result), "utf8");
  } catch {}
}

const PUBLISH_COMMIT_OPTION_SPECS = [
  { key: "branch", envVar: "BRANCH", defaultValue: "" },
  { key: "commit-headline", envVar: "COMMIT_HEADLINE", defaultValue: "" },
  { key: "commit-body", envVar: "COMMIT_BODY", defaultValue: "" },
  {
    key: "expected-head-oid",
    envVar: "EXPECTED_HEAD_OID",
    defaultValue: "",
  },
  { key: "base-sha", envVar: "BASE_SHA", defaultValue: "" },
  { key: "create-branch", envVar: "CREATE_BRANCH", defaultValue: "false" },
  { key: "reset-to-base", envVar: "RESET_TO_BASE", defaultValue: "false" },
  { key: "max-attempts", envVar: "MAX_ATTEMPTS", defaultValue: "1" },
  { key: "patch-file", envVar: "PATCH_FILE", defaultValue: "" },
  {
    key: "structured-output-file",
    envVar: "STRUCTURED_OUTPUT_FILE",
    defaultValue: "",
  },
  { key: "stage-dir", envVar: "STAGE_DIR", defaultValue: "" },
  { key: "stage-subdir", envVar: "STAGE_SUBDIR", defaultValue: "" },
  {
    key: "enforce-restricted-paths",
    envVar: "ENFORCE_RESTRICTED_PATHS",
    defaultValue: "true",
  },
  {
    key: "enforce-checkpoint-paths",
    envVar: "ENFORCE_CHECKPOINT_PATHS",
    defaultValue: "false",
  },
  {
    key: "expected-patch-sha256",
    envVar: "EXPECTED_PATCH_SHA256",
    defaultValue: "",
  },
];

export function resolvePublishCommitEnv(rawEnv = process.env) {
  return mergeActionOptions({
    env: rawEnv,
    specs: PUBLISH_COMMIT_OPTION_SPECS,
    forbiddenKeys: ["token"],
  });
}

function hasExplicitOptionKey(optionsJson, key) {
  if (!optionsJson) return false;
  try {
    const parsed = JSON.parse(optionsJson);
    return parsed !== null && typeof parsed === "object" && Object.hasOwn(parsed, key);
  } catch {
    return false;
  }
}

async function main() {
  const env = resolvePublishCommitEnv(process.env);
  const text = (name, fallback = "") => (env[name] || fallback).trim();
  const requireExpectedPatchSha256 = hasExplicitOptionKey(
    process.env.OPTIONS_JSON || "",
    "expected-patch-sha256",
  );
  const result = await createVerifiedCommit({
    cwd: process.cwd(),
    token: text("GH_TOKEN"),
    repository: text("GITHUB_REPOSITORY"),
    apiUrl: text("GITHUB_API_URL"),
    graphqlUrl: text("GITHUB_GRAPHQL_URL"),
    branch: text("BRANCH"),
    headline: text("COMMIT_HEADLINE"),
    body: text("COMMIT_BODY"),
    expectedHeadOid: text("EXPECTED_HEAD_OID"),
    baseSha: text("BASE_SHA"),
    createBranch: env.CREATE_BRANCH === "true",
    resetToBase: env.RESET_TO_BASE === "true",
    maxAttempts: Number.parseInt(text("MAX_ATTEMPTS", "1"), 10) || 1,
    patchFile: text("PATCH_FILE"),
    structuredOutputFile: text("STRUCTURED_OUTPUT_FILE"),
    stageDir: text("STAGE_DIR"),
    stageSubdir: text("STAGE_SUBDIR"),
    enforceRestrictedPaths: env.ENFORCE_RESTRICTED_PATHS !== "false",
    enforceCheckpointPaths: env.ENFORCE_CHECKPOINT_PATHS === "true",
    expectedPatchSha256: text("EXPECTED_PATCH_SHA256"),
    requireExpectedPatchSha256,
    standardsDir: text("STANDARDS_DIR"),
  });
  writeGithubOutputs({
    pushed: String(result.pushed),
    branch: result.branch,
    "head-sha": result.headSha,
    ...(result.rejectedReason ? { "rejected-reason": result.rejectedReason } : {}),
  });
  writeCommitSummary(result, env.GITHUB_STEP_SUMMARY || "");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(
      `create-verified-commit: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exit(1);
  });
}
