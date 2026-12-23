#!/usr/bin/env node
/**
 * Create a GitHub-verified signed commit on a target branch using GraphQL `createCommitOnBranch`
 * (with verified Git Data REST fallback when staged changes introduce mode `100755` or
 * atomically replace a branch ref on top of `baseSha`).
 */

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
  restRequest,
} from "./github-commit-api.mjs";
import { prepareStagedChanges } from "./staging.mjs";

/**
 * Resolve remote branch ref and optimistic-concurrency target OID for one attempt.
 * @param {{
 *   readonly apiCtx: { readonly apiUrl: string; readonly token: string; readonly owner: string; readonly repo: string; readonly branch: string };
 *   readonly createBranch: boolean;
 *   readonly resetToBase: boolean;
 *   readonly baseSha: string;
 *   readonly expectedHeadOid: string;
 *   readonly fallbackHead: string;
 * }} params
 */
async function resolveTargetBranchState({
  apiCtx,
  createBranch,
  resetToBase,
  baseSha,
  expectedHeadOid,
  fallbackHead,
}) {
  let remoteSha = await readRemoteBranchSha(apiCtx);
  if (remoteSha === null) {
    if (!createBranch) {
      return {
        abort: true,
        headSha: fallbackHead,
        targetHeadOid: "",
        useAtomicResetCommit: false,
      };
    }
    const createRes = await restRequest({
      apiUrl: apiCtx.apiUrl,
      token: apiCtx.token,
      method: "POST",
      endpoint: `repos/${apiCtx.owner}/${apiCtx.repo}/git/refs`,
      body: { ref: `refs/heads/${apiCtx.branch}`, sha: baseSha },
    });
    if (createRes.ok) {
      return {
        abort: false,
        headSha: baseSha,
        targetHeadOid: baseSha,
        useAtomicResetCommit: false,
      };
    }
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

  if (!createBranch) {
    if (expectedHeadOid && remoteSha !== expectedHeadOid) {
      return {
        abort: true,
        headSha: remoteSha,
        targetHeadOid: "",
        useAtomicResetCommit: false,
      };
    }
    return {
      abort: false,
      headSha: remoteSha,
      targetHeadOid: remoteSha,
      useAtomicResetCommit: false,
    };
  }
  if (resetToBase && remoteSha !== baseSha) {
    if (expectedHeadOid && remoteSha !== expectedHeadOid) {
      return {
        abort: true,
        headSha: remoteSha,
        targetHeadOid: "",
        useAtomicResetCommit: false,
      };
    }
    return {
      abort: false,
      headSha: remoteSha,
      targetHeadOid: baseSha,
      useAtomicResetCommit: true,
    };
  }
  return {
    abort: false,
    headSha: remoteSha,
    targetHeadOid: remoteSha,
    useAtomicResetCommit: false,
  };
}

/**
 * Stage changes from `patchFile` or `stageDir`, validate staged entries, and push a verified commit.
 * @param {{
 *   readonly cwd?: string;
 *   readonly token: string;
 *   readonly repository: string;
 *   readonly apiUrl?: string;
 *   readonly graphqlUrl?: string;
 *   readonly branch: string;
 *   readonly headline: string;
 *   readonly body?: string;
 *   readonly expectedHeadOid?: string;
 *   readonly baseSha?: string;
 *   readonly createBranch?: boolean;
 *   readonly resetToBase?: boolean;
 *   readonly maxAttempts?: number;
 *   readonly patchFile?: string;
 *   readonly structuredOutputFile?: string;
 *   readonly stageDir?: string;
 *   readonly stageSubdir?: string;
 *   readonly enforceRestrictedPaths?: boolean;
 *   readonly standardsDir?: string;
 * }} opts
 */
export async function createVerifiedCommit(opts) {
  const cwd = path.resolve(opts.cwd || process.cwd());
  const [owner, repo] = String(opts.repository || "").split("/");
  if (!owner || !repo) {
    throw new Error(
      `Invalid repository "${opts.repository}" (expected owner/repo)`,
    );
  }
  if (!opts.token) {
    throw new Error("GH_TOKEN is required to create a verified commit");
  }
  const apiUrl = opts.apiUrl || "https://api.github.com";
  const graphqlUrl = opts.graphqlUrl || "https://api.github.com/graphql";
  const branch = opts.branch.trim();
  const expectedHeadOid = (opts.expectedHeadOid || "").trim();
  const baseSha =
    (opts.baseSha || "").trim() ||
    execFileSync("git", ["rev-parse", "HEAD"], {
      cwd,
      encoding: "utf8",
    }).trim();
  const fallbackHead = expectedHeadOid || baseSha;
  const createBranch = Boolean(opts.createBranch);
  const resetToBase = Boolean(opts.resetToBase);
  const maxAttempts = Math.max(1, Math.min(5, Number(opts.maxAttempts || 1)));

  const staged = prepareStagedChanges({
    cwd,
    ...(opts.structuredOutputFile
      ? { structuredOutputFile: opts.structuredOutputFile }
      : {}),
    ...(opts.patchFile ? { patchFile: opts.patchFile } : {}),
    ...(opts.stageDir ? { stageDir: opts.stageDir } : {}),
    ...(opts.stageSubdir ? { stageSubdir: opts.stageSubdir } : {}),
    enforceRestrictedPaths: opts.enforceRestrictedPaths !== false,
    standardsDir: opts.standardsDir,
  });
  if (!staged.ready) {
    return {
      pushed: false,
      branch,
      headSha: fallbackHead,
      rejectedReason: staged.rejectedReason,
    };
  }

  const apiCtx = { apiUrl, token: opts.token, owner, repo, branch };
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const state = await resolveTargetBranchState({
      apiCtx,
      createBranch,
      resetToBase,
      baseSha,
      expectedHeadOid,
      fallbackHead,
    });
    if (state.abort) {
      return {
        pushed: false,
        branch,
        headSha: state.headSha,
        rejectedReason: "",
      };
    }

    try {
      const newOid =
        staged.hasExecutableModeChange || state.useAtomicResetCommit
          ? await executeVerifiedRestCommit({
              apiUrl,
              token: opts.token,
              owner,
              repo,
              branch,
              parentSha: state.targetHeadOid,
              headline: opts.headline,
              body: opts.body || "",
              additions: staged.additions,
              deletions: staged.deletions,
              force: state.useAtomicResetCommit,
            })
          : await executeCreateCommitOnBranch({
              graphqlUrl,
              token: opts.token,
              variables: buildCreateCommitOnBranchVariables({
                repositoryNameWithOwner: opts.repository,
                branchName: branch,
                expectedHeadOid: state.targetHeadOid,
                headline: opts.headline,
                body: opts.body || "",
                additions: staged.additions.map(({ path: p, contents }) => ({
                  path: p,
                  contents,
                })),
                deletions: staged.deletions,
              }),
            });
      return { pushed: true, branch, headSha: newOid, rejectedReason: "" };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (isExpectedHeadMismatchError(msg)) {
        if (attempt < maxAttempts) continue;
        if (!createBranch) {
          const movedSha = (await readRemoteBranchSha(apiCtx)) || fallbackHead;
          return {
            pushed: false,
            branch,
            headSha: movedSha,
            rejectedReason: "",
          };
        }
      }
      throw error;
    }
  }
  return { pushed: false, branch, headSha: fallbackHead, rejectedReason: "" };
}

function writeGithubOutputs(outputs) {
  const normalized = Object.fromEntries(
    Object.entries(outputs).map(([k, v]) => [
      k,
      String(v).replace(/[\r\n]+/gu, " "),
    ]),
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
];

export function resolvePublishCommitEnv(rawEnv = process.env) {
  return mergeActionOptions({
    env: rawEnv,
    specs: PUBLISH_COMMIT_OPTION_SPECS,
    forbiddenKeys: ["token"],
  });
}

async function main() {
  const env = resolvePublishCommitEnv(process.env);
  const result = await createVerifiedCommit({
    cwd: process.cwd(),
    token: (env.GH_TOKEN || "").trim(),
    repository: (env.GITHUB_REPOSITORY || "").trim(),
    apiUrl: (env.GITHUB_API_URL || "https://api.github.com").trim(),
    graphqlUrl: (
      env.GITHUB_GRAPHQL_URL || "https://api.github.com/graphql"
    ).trim(),
    branch: (env.BRANCH || "").trim(),
    headline: (env.COMMIT_HEADLINE || "").trim(),
    body: (env.COMMIT_BODY || "").trim(),
    expectedHeadOid: (env.EXPECTED_HEAD_OID || "").trim(),
    baseSha: (env.BASE_SHA || "").trim(),
    createBranch: env.CREATE_BRANCH === "true",
    resetToBase: env.RESET_TO_BASE === "true",
    maxAttempts: Number.parseInt(env.MAX_ATTEMPTS || "1", 10) || 1,
    patchFile: (env.PATCH_FILE || "").trim(),
    structuredOutputFile: (env.STRUCTURED_OUTPUT_FILE || "").trim(),
    stageDir: (env.STAGE_DIR || "").trim(),
    stageSubdir: (env.STAGE_SUBDIR || "").trim(),
    enforceRestrictedPaths: env.ENFORCE_RESTRICTED_PATHS !== "false",
    standardsDir: (env.STANDARDS_DIR || "").trim(),
  });
  writeGithubOutputs({
    pushed: String(result.pushed),
    branch: result.branch,
    "head-sha": result.headSha,
    ...(result.rejectedReason
      ? { "rejected-reason": result.rejectedReason }
      : {}),
  });
  writeCommitSummary(result, env.GITHUB_STEP_SUMMARY || "");
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main().catch((error) => {
    process.stderr.write(
      `create-verified-commit: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exit(1);
  });
}
