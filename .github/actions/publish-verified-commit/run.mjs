#!/usr/bin/env node
/**
 * Create a GitHub-verified signed commit on a target branch using GraphQL `createCommitOnBranch`
 * (with verified Git Data REST fallback only when a staged change introduces mode `100755`,
 * omitting `author`/`committer` so GitHub still signs the commit).
 */

import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildCreateCommitOnBranchVariables,
  CREATE_COMMIT_ON_BRANCH_MUTATION,
  isExpectedHeadMismatchError,
  parseGitRawCachedDiff,
  SYMLINK_MODE,
  validateStagedEntries,
} from "../../../packages/factory-core/src/shared/verified-commit.mjs";

/**
 * Encode branch segments for GitHub Git Refs REST paths.
 * @param {string} branch
 * @returns {string}
 */
function encodeRefPath(branch) {
  return branch.split("/").map(encodeURIComponent).join("/");
}

/**
 * Execute an authenticated GitHub REST API request.
 * @param {{
 *   readonly apiUrl: string;
 *   readonly token: string;
 *   readonly method: string;
 *   readonly endpoint: string;
 *   readonly body?: unknown;
 * }} req
 */
async function restRequest({ apiUrl, token, method, endpoint, body }) {
  const base = apiUrl.replace(/\/+$/u, "");
  const response = await fetch(`${base}/${endpoint.replace(/^\/+/u, "")}`, {
    method,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { message: text };
  }
  return { status: response.status, ok: response.ok, data };
}

/**
 * Read remote branch head SHA, returning `null` if the branch does not exist (`404`).
 * @param {{ readonly apiUrl: string; readonly token: string; readonly owner: string; readonly repo: string; readonly branch: string }} ctx
 * @returns {Promise<string | null>}
 */
async function readRemoteBranchSha(ctx) {
  const res = await restRequest({
    apiUrl: ctx.apiUrl,
    token: ctx.token,
    method: "GET",
    endpoint: `repos/${ctx.owner}/${ctx.repo}/git/ref/heads/${encodeRefPath(ctx.branch)}`,
  });
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new Error(
      `Failed to read refs/heads/${ctx.branch} (${String(res.status)}): ${String(res.data?.message || "")}`,
    );
  }
  return String(res.data?.object?.sha || "");
}

/**
 * Execute GraphQL `createCommitOnBranch` and return the created commit OID.
 * @param {{
 *   readonly graphqlUrl: string;
 *   readonly token: string;
 *   readonly variables: unknown;
 * }} req
 * @returns {Promise<string>}
 */
async function executeCreateCommitOnBranch({ graphqlUrl, token, variables }) {
  const response = await fetch(graphqlUrl, {
    method: "POST",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      query: CREATE_COMMIT_ON_BRANCH_MUTATION,
      variables,
    }),
  });
  const text = await response.text();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(
      `GraphQL createCommitOnBranch returned non-JSON (${String(response.status)})`,
    );
  }
  if (
    !response.ok ||
    (Array.isArray(parsed?.errors) && parsed.errors.length > 0)
  ) {
    const msg = Array.isArray(parsed?.errors)
      ? parsed.errors.map((e) => e.message).join("; ")
      : String(parsed?.message || `HTTP ${String(response.status)}`);
    throw new Error(`createCommitOnBranch failed: ${msg}`);
  }
  const oid = parsed?.data?.createCommitOnBranch?.commit?.oid;
  if (!oid || typeof oid !== "string") {
    throw new Error("createCommitOnBranch response missing commit.oid");
  }
  return oid;
}

/**
 * Verified commit via GitHub REST Git Data API when staged changes introduce mode `100755`
 * or when atomically replacing a branch ref on top of `baseSha` without pre-resetting it.
 * Omits `author` and `committer` so GitHub signs the commit with its web-flow key (`verified: true`).
 * @param {{
 *   readonly apiUrl: string;
 *   readonly token: string;
 *   readonly owner: string;
 *   readonly repo: string;
 *   readonly branch: string;
 *   readonly parentSha: string;
 *   readonly headline: string;
 *   readonly body: string;
 *   readonly additions: readonly { readonly path: string; readonly contents: string; readonly mode: string }[];
 *   readonly deletions: readonly { readonly path: string }[];
 *   readonly force?: boolean;
 * }} params
 * @returns {Promise<string>}
 */
async function executeVerifiedRestCommit(params) {
  const parentRes = await restRequest({
    apiUrl: params.apiUrl,
    token: params.token,
    method: "GET",
    endpoint: `repos/${params.owner}/${params.repo}/git/commits/${params.parentSha}`,
  });
  if (!parentRes.ok) {
    throw new Error(
      `Failed to read parent commit ${params.parentSha} (${String(parentRes.status)})`,
    );
  }
  const baseTreeSha = String(parentRes.data?.tree?.sha || "");
  /** @type {{ path: string; mode: string; type: string; sha: string | null }[]} */
  const treeEntries = [];
  for (const add of params.additions) {
    const blobRes = await restRequest({
      apiUrl: params.apiUrl,
      token: params.token,
      method: "POST",
      endpoint: `repos/${params.owner}/${params.repo}/git/blobs`,
      body: { content: add.contents, encoding: "base64" },
    });
    if (!blobRes.ok || !blobRes.data?.sha) {
      throw new Error(
        `Failed to create blob for ${add.path} (${String(blobRes.status)})`,
      );
    }
    treeEntries.push({
      path: add.path,
      mode: add.mode,
      type: "blob",
      sha: String(blobRes.data.sha),
    });
  }
  for (const del of params.deletions) {
    treeEntries.push({
      path: del.path,
      mode: "100644",
      type: "blob",
      sha: null,
    });
  }
  const treeRes = await restRequest({
    apiUrl: params.apiUrl,
    token: params.token,
    method: "POST",
    endpoint: `repos/${params.owner}/${params.repo}/git/trees`,
    body: { base_tree: baseTreeSha, tree: treeEntries },
  });
  if (!treeRes.ok || !treeRes.data?.sha) {
    throw new Error(`Failed to create tree (${String(treeRes.status)})`);
  }
  const message = params.body
    ? `${params.headline}\n\n${params.body}`
    : params.headline;
  const commitRes = await restRequest({
    apiUrl: params.apiUrl,
    token: params.token,
    method: "POST",
    endpoint: `repos/${params.owner}/${params.repo}/git/commits`,
    body: {
      message,
      tree: String(treeRes.data.sha),
      parents: [params.parentSha],
    },
  });
  if (!commitRes.ok || !commitRes.data?.sha) {
    throw new Error(`Failed to create commit (${String(commitRes.status)})`);
  }
  const newSha = String(commitRes.data.sha);
  const patchRes = await restRequest({
    apiUrl: params.apiUrl,
    token: params.token,
    method: "PATCH",
    endpoint: `repos/${params.owner}/${params.repo}/git/refs/heads/${encodeRefPath(params.branch)}`,
    body: { sha: newSha, force: Boolean(params.force) },
  });
  if (!patchRes.ok) {
    throw new Error(
      `Failed to update refs/heads/${params.branch} (${String(patchRes.status)}): ${String(patchRes.data?.message || "")}`,
    );
  }
  return newSha;
}

/**
 * Clean staged/working-tree modifications after rejecting an unsafe patch.
 * @param {string} cwd
 */
function resetWorkingTree(cwd) {
  spawnSync("git", ["reset", "--hard", "HEAD"], { cwd, stdio: "ignore" });
  spawnSync("git", ["clean", "-fd"], { cwd, stdio: "ignore" });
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
  const enforceRestrictedPaths = opts.enforceRestrictedPaths !== false;

  if (opts.structuredOutputFile) {
    if (!fs.existsSync(opts.structuredOutputFile)) {
      return {
        pushed: false,
        branch,
        headSha: fallbackHead,
        rejectedReason: "",
      };
    }
    const data = JSON.parse(fs.readFileSync(opts.structuredOutputFile, "utf8"));
    if (data.status !== "fixed" || data.verification_passed !== true) {
      return {
        pushed: false,
        branch,
        headSha: fallbackHead,
        rejectedReason: "",
      };
    }
  }

  if (opts.patchFile) {
    if (
      !fs.existsSync(opts.patchFile) ||
      fs.statSync(opts.patchFile).size === 0
    ) {
      return {
        pushed: false,
        branch,
        headSha: fallbackHead,
        rejectedReason: "",
      };
    }
    const summaryRes = spawnSync(
      "git",
      ["apply", "--summary", opts.patchFile],
      {
        cwd,
        encoding: "utf8",
      },
    );
    if (summaryRes.status !== 0) {
      return {
        pushed: false,
        branch,
        headSha: fallbackHead,
        rejectedReason: "",
      };
    }
    if (
      new RegExp(`(^|[^0-9])${SYMLINK_MODE}([^0-9]|$)`, "u").test(
        summaryRes.stdout || "",
      )
    ) {
      return {
        pushed: false,
        branch,
        headSha: fallbackHead,
        rejectedReason: `patch contains symlink mode ${SYMLINK_MODE}`,
      };
    }
    const checkRes = spawnSync("git", ["apply", "--check", opts.patchFile], {
      cwd,
      stdio: "ignore",
    });
    if (checkRes.status !== 0) {
      return {
        pushed: false,
        branch,
        headSha: fallbackHead,
        rejectedReason: "",
      };
    }
    execFileSync("git", ["apply", opts.patchFile], { cwd, stdio: "inherit" });
    execFileSync("git", ["add", "-A"], { cwd, stdio: "inherit" });
  }

  if (opts.stageDir && opts.stageSubdir) {
    if (fs.existsSync(opts.stageDir)) {
      const targetDir = path.join(cwd, opts.stageSubdir);
      fs.mkdirSync(targetDir, { recursive: true });
      for (const name of fs.readdirSync(opts.stageDir)) {
        const src = path.join(opts.stageDir, name);
        if (!fs.statSync(src).isFile()) continue;
        fs.copyFileSync(src, path.join(targetDir, name));
      }
      execFileSync("git", ["add", opts.stageSubdir], { cwd, stdio: "inherit" });
    }
  }

  const rawDiff = execFileSync(
    "git",
    ["diff", "--cached", "--raw", "-z", "--no-renames"],
    { cwd, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
  );
  if (!rawDiff) {
    return { pushed: false, branch, headSha: fallbackHead, rejectedReason: "" };
  }

  const entries = parseGitRawCachedDiff(rawDiff);
  const validation = validateStagedEntries(entries, { enforceRestrictedPaths });
  if (!validation.ok) {
    resetWorkingTree(cwd);
    return {
      pushed: false,
      branch,
      headSha: fallbackHead,
      rejectedReason: validation.reason.slice(0, 240),
    };
  }

  /** @type {{ readonly path: string; readonly contents: string; readonly mode: string }[]} */
  const additions = [];
  /** @type {{ readonly path: string }[]} */
  const deletions = [];
  for (const entry of entries) {
    if (entry.status === "D") {
      deletions.push({ path: entry.path });
    } else {
      const contentBuf = execFileSync("git", ["show", `:0:${entry.path}`], {
        cwd,
        maxBuffer: 16 * 1024 * 1024,
      });
      additions.push({
        path: entry.path,
        contents: contentBuf.toString("base64"),
        mode: entry.newMode,
      });
    }
  }

  const apiCtx = { apiUrl, token: opts.token, owner, repo, branch };
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let remoteSha = await readRemoteBranchSha(apiCtx);
    let targetHeadOid = "";
    let useAtomicResetCommit = false;
    if (remoteSha === null) {
      if (!createBranch) {
        return {
          pushed: false,
          branch,
          headSha: fallbackHead,
          rejectedReason: "",
        };
      }
      const createRes = await restRequest({
        apiUrl,
        token: opts.token,
        method: "POST",
        endpoint: `repos/${owner}/${repo}/git/refs`,
        body: { ref: `refs/heads/${branch}`, sha: baseSha },
      });
      if (createRes.ok) {
        targetHeadOid = baseSha;
      } else if (createRes.status === 422) {
        remoteSha = await readRemoteBranchSha(apiCtx);
        if (!remoteSha) {
          throw new Error(`Failed to create or read refs/heads/${branch}`);
        }
        if (resetToBase && remoteSha !== baseSha) {
          if (expectedHeadOid && remoteSha !== expectedHeadOid) {
            return {
              pushed: false,
              branch,
              headSha: remoteSha,
              rejectedReason: "",
            };
          }
          targetHeadOid = baseSha;
          useAtomicResetCommit = true;
        } else {
          targetHeadOid = remoteSha;
        }
      } else {
        throw new Error(
          `Failed to create refs/heads/${branch} (${String(createRes.status)}): ${String(createRes.data?.message || "")}`,
        );
      }
    } else if (!createBranch) {
      if (expectedHeadOid && remoteSha !== expectedHeadOid) {
        return {
          pushed: false,
          branch,
          headSha: remoteSha,
          rejectedReason: "",
        };
      }
      targetHeadOid = remoteSha;
    } else if (resetToBase && remoteSha !== baseSha) {
      if (expectedHeadOid && remoteSha !== expectedHeadOid) {
        return {
          pushed: false,
          branch,
          headSha: remoteSha,
          rejectedReason: "",
        };
      }
      targetHeadOid = baseSha;
      useAtomicResetCommit = true;
    } else {
      targetHeadOid = remoteSha;
    }

    try {
      const newOid =
        validation.hasExecutableModeChange || useAtomicResetCommit
          ? await executeVerifiedRestCommit({
              apiUrl,
              token: opts.token,
              owner,
              repo,
              branch,
              parentSha: targetHeadOid,
              headline: opts.headline,
              body: opts.body || "",
              additions,
              deletions,
              force: useAtomicResetCommit,
            })
          : await executeCreateCommitOnBranch({
              graphqlUrl,
              token: opts.token,
              variables: buildCreateCommitOnBranchVariables({
                repositoryNameWithOwner: opts.repository,
                branchName: branch,
                expectedHeadOid: targetHeadOid,
                headline: opts.headline,
                body: opts.body || "",
                additions: additions.map(({ path: p, contents }) => ({
                  path: p,
                  contents,
                })),
                deletions,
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

/**
 * Append action outputs to `$GITHUB_OUTPUT` when set.
 * @param {Record<string, string>} outputs
 */
function writeGithubOutputs(outputs) {
  const outPath = process.env.GITHUB_OUTPUT;
  if (!outPath) return;
  const lines = Object.entries(outputs).map(
    ([k, v]) => `${k}=${String(v).replace(/[\r\n]+/gu, " ")}`,
  );
  fs.appendFileSync(outPath, `${lines.join("\n")}\n`, "utf8");
}

async function main() {
  const result = await createVerifiedCommit({
    cwd: process.cwd(),
    token: (process.env.GH_TOKEN || "").trim(),
    repository: (process.env.GITHUB_REPOSITORY || "").trim(),
    apiUrl: (process.env.GITHUB_API_URL || "https://api.github.com").trim(),
    graphqlUrl: (
      process.env.GITHUB_GRAPHQL_URL || "https://api.github.com/graphql"
    ).trim(),
    branch: (process.env.BRANCH || "").trim(),
    headline: (process.env.COMMIT_HEADLINE || "").trim(),
    body: (process.env.COMMIT_BODY || "").trim(),
    expectedHeadOid: (process.env.EXPECTED_HEAD_OID || "").trim(),
    baseSha: (process.env.BASE_SHA || "").trim(),
    createBranch: process.env.CREATE_BRANCH === "true",
    resetToBase: process.env.RESET_TO_BASE === "true",
    maxAttempts: Number.parseInt(process.env.MAX_ATTEMPTS || "1", 10) || 1,
    patchFile: (process.env.PATCH_FILE || "").trim(),
    structuredOutputFile: (process.env.STRUCTURED_OUTPUT_FILE || "").trim(),
    stageDir: (process.env.STAGE_DIR || "").trim(),
    stageSubdir: (process.env.STAGE_SUBDIR || "").trim(),
    enforceRestrictedPaths: process.env.ENFORCE_RESTRICTED_PATHS !== "false",
  });
  writeGithubOutputs({
    pushed: String(result.pushed),
    branch: result.branch,
    "head-sha": result.headSha,
    ...(result.rejectedReason
      ? { "rejected-reason": result.rejectedReason }
      : {}),
  });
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
