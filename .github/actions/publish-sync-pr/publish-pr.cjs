"use strict";

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { describeApiFailure } = require(
  path.join(__dirname, "..", "_shared", "describe-api-failure.cjs"),
);
const { holdsPreparedSync, malformedSyncIds } = require(
  path.join(__dirname, "..", "_shared", "sync-branch-state.cjs"),
);

const PR_ALREADY_EXISTS = "A pull request already exists for";
const NODE_NOT_RESOLVED = "Could not resolve to a node";
const MAX_BODY_LENGTH = 65536;
const TREE_CHUNK_SIZE = 100;
const WRITE_PACING_MS = 1000;
const RATE_LIMIT_RETRIES = 2;
const RATE_LIMIT_FLOOR_MS = 60 * 1000;

class PublishFailure extends Error {
  constructor(message) {
    super(message);
    this.name = "PublishFailure";
  }

  static of(operation, error) {
    return new PublishFailure(describeApiFailure(operation, error));
  }
}

async function attempt(operation, fn) {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof PublishFailure) throw error;
    throw PublishFailure.of(operation, error);
  }
}

function capturedGit(cwd, args, encoding = "utf8") {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding,
      maxBuffer: 256 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    const exit = Number.isInteger(error.status) ? error.status : "unknown";
    throw new PublishFailure(`git ${args[0]} failed (exit ${exit})`);
  }
}

function treeChanges(cwd, baseTree, preparedTree) {
  const raw = capturedGit(cwd, [
    "diff-tree",
    "-r",
    "-z",
    "--no-renames",
    baseTree,
    preparedTree,
  ]);
  const fields = raw.split("\0");
  const changes = [];
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const meta = /^:(\d{6}) (\d{6}) [0-9a-f]+ ([0-9a-f]+) ([A-Z])/u.exec(
      fields[index],
    );
    if (!meta) {
      throw new PublishFailure("git diff-tree printed an unexpected record");
    }
    const [, oldMode, newMode, dstSha, status] = meta;
    changes.push({
      path: fields[index + 1],
      mode: status === "D" ? oldMode : newMode,
      dstSha,
      deleted: status === "D",
    });
  }
  return changes;
}

function isRateLimited(error) {
  if (error?.status === 429) return true;
  if (error?.status !== 403) return false;
  const headers = error.response?.headers ?? {};
  return (
    headers["retry-after"] !== undefined ||
    headers["x-ratelimit-remaining"] === "0" ||
    /rate limit/iu.test(error.message ?? "")
  );
}

function rateLimitWait(error, retry, now) {
  const headers = error.response?.headers ?? {};
  const retryAfter = Number(headers["retry-after"]);
  if (headers["retry-after"] !== undefined && Number.isFinite(retryAfter)) {
    return Math.max(0, retryAfter * 1000);
  }
  const reset = Number(headers["x-ratelimit-reset"]);
  if (headers["x-ratelimit-remaining"] === "0" && Number.isFinite(reset)) {
    return Math.max(0, reset * 1000 - now());
  }
  return RATE_LIMIT_FLOOR_MS * 2 ** retry;
}

// Paced and retried per GitHub's REST guidance on secondary rate limits:
// https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api#handle-rate-limit-errors-appropriately
function contentWriter({ core, sleep, now }) {
  let written = false;
  return async (operation, fn) => {
    if (written) await sleep(WRITE_PACING_MS);
    written = true;
    for (let retry = 0; ; retry += 1) {
      try {
        return await fn();
      } catch (error) {
        if (!isRateLimited(error) || retry >= RATE_LIMIT_RETRIES) {
          throw PublishFailure.of(operation, error);
        }
        const wait = rateLimitWait(error, retry, now);
        core.info(
          `${operation} hit a rate limit (HTTP ${error.status}); waiting ${Math.ceil(wait / 1000)} s before retry ${retry + 1} of ${RATE_LIMIT_RETRIES}.`,
        );
        await sleep(wait);
      }
    }
  };
}

function isUnder(child, parent) {
  return child.startsWith(`${parent}/`);
}

function withoutReplacedSubtrees(entries) {
  const replaced = entries
    .filter((entry) => entry.sha !== null)
    .map((entry) => entry.path);
  return entries.filter(
    (entry) =>
      entry.sha !== null ||
      !replaced.some((parent) => isUnder(entry.path, parent)),
  );
}

async function createSyncCommit({ github, core, owner, repo, env, write }) {
  const cwd = env.TARGET_PATH;
  const entries = [];
  for (const change of treeChanges(cwd, env.BASE_TREE, env.PREPARED_TREE)) {
    if (change.mode === "160000") {
      entries.push({
        path: change.path,
        mode: change.mode,
        type: "commit",
        sha: change.deleted ? null : change.dstSha,
      });
      continue;
    }
    let sha = null;
    if (!change.deleted) {
      const content = capturedGit(
        cwd,
        ["cat-file", "blob", change.dstSha],
        "buffer",
      );
      ({
        data: { sha },
      } = await write("create blob", () =>
        github.rest.git.createBlob({
          owner,
          repo,
          content: content.toString("base64"),
          encoding: "base64",
        }),
      ));
    }
    entries.push({ path: change.path, mode: change.mode, type: "blob", sha });
  }

  const treeEntries = withoutReplacedSubtrees(entries);
  let tree = env.BASE_TREE;
  for (let start = 0; start < treeEntries.length; start += TREE_CHUNK_SIZE) {
    ({
      data: { sha: tree },
    } = await write("create tree", () =>
      github.rest.git.createTree({
        owner,
        repo,
        base_tree: tree,
        tree: treeEntries.slice(start, start + TREE_CHUNK_SIZE),
      }),
    ));
  }
  if (tree !== env.PREPARED_TREE) {
    throw new PublishFailure(
      `the API built tree ${tree}, not the prepared tree ${env.PREPARED_TREE}`,
    );
  }

  const [subject, ...rest] = env.COMMIT_MESSAGE.split("\n");
  const body = rest.join("\n").replace(/^\n+/u, "");
  const message = body ? `${subject}\n\n${body}` : subject;
  const { data: commit } = await write("create commit", () =>
    github.rest.git.createCommit({
      owner,
      repo,
      parents: [env.BASE_SHA],
      tree,
      message,
    }),
  );
  core.info(
    `Created commit ${commit.sha}; verified: ${commit.verification?.verified}.`,
  );
  return commit.sha;
}

async function readBranchHead({ github, owner, repo, branch }) {
  try {
    const { data } = await github.rest.git.getRef({
      owner,
      repo,
      ref: `heads/${branch}`,
    });
    return data.object.sha;
  } catch (error) {
    if (error.status === 404) return null;
    throw PublishFailure.of("read sync branch", error);
  }
}

async function createBranch({ github, owner, repo, branch, sha }) {
  try {
    await github.rest.git.createRef({
      owner,
      repo,
      ref: `refs/heads/${branch}`,
      sha,
    });
  } catch (error) {
    const alreadyThere =
      error.status === 422 &&
      (await readBranchHead({ github, owner, repo, branch })) === sha;
    if (!alreadyThere) throw PublishFailure.of("create sync branch", error);
  }
}

async function addLabels(fn, { retryUnresolvedPull, sleep }) {
  for (let tries = 0; ; tries += 1) {
    try {
      return await fn();
    } catch (error) {
      const unresolved =
        error.status === 422 && error.message?.includes(NODE_NOT_RESOLVED);
      if (!retryUnresolvedPull || !unresolved || tries >= 2) {
        throw PublishFailure.of("add labels", error);
      }
      await sleep(1000 * 2 ** tries);
    }
  }
}

async function createOrUpdatePull({
  github,
  core,
  owner,
  repo,
  env,
  base,
  branchIsNew,
}) {
  let body = await attempt("read pull request body", () =>
    fs.readFileSync(env.BODY_PATH, "utf8"),
  );
  if (body.length > MAX_BODY_LENGTH) {
    core.warning(
      "Pull request body is too long. Truncating to 65536 characters.",
    );
    body = body.substring(0, MAX_BODY_LENGTH);
  }
  const head = `${owner}:${env.BRANCH}`;
  try {
    const { data: pull } = await github.rest.pulls.create({
      owner,
      repo,
      title: env.TITLE,
      head,
      head_repo: `${owner}/${repo}`,
      base,
      body,
      draft: false,
      maintainer_can_modify: true,
    });
    core.info(`Created pull request #${pull.number}.`);
    return { number: pull.number, url: pull.html_url, created: true };
  } catch (error) {
    if (!error.message?.includes(PR_ALREADY_EXISTS)) {
      throw PublishFailure.of("create pull request", error);
    }
  }
  const pulls = await attempt("list pull requests", () =>
    github.paginate(github.rest.pulls.list, {
      owner,
      repo,
      state: "open",
      head,
      base,
      per_page: 100,
    }),
  );
  const existing = pulls.find((pull) => pull.head?.label === head);
  if (!existing) {
    throw new PublishFailure("no open sync pull request was found");
  }
  const { data: pull } = await attempt("update pull request", () =>
    github.rest.pulls.update({
      owner,
      repo,
      pull_number: existing.number,
      title: env.TITLE,
      body,
    }),
  );
  core.info(`Updated pull request #${pull.number}.`);
  return { number: pull.number, url: pull.html_url, created: branchIsNew };
}

function firstFrame(error) {
  const frame = String(error?.stack ?? "")
    .split("\n")
    .find((line) => /^\s+at /u.test(line));
  const location = /\(([^()]+:\d+:\d+)\)$|at ([^\s()]+:\d+:\d+)$/u.exec(
    frame?.trim() ?? "",
  );
  const where = location?.[1] ?? location?.[2];
  return where ? ` at ${path.basename(where)}` : "";
}

async function publishSyncPr({
  github,
  core,
  env = process.env,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = Date.now,
}) {
  try {
    await publish({ github, core, env, sleep, now });
  } catch (error) {
    core.setFailed(
      error instanceof PublishFailure
        ? `Publishing the sync PR stopped: ${error.message}.`
        : `Publishing the sync PR stopped on an unexpected ${error?.name ?? "error"}${firstFrame(error)}.`,
    );
  }
}

async function publish({ github, core, env, sleep, now }) {
  const owner = env.OWNER;
  const repo = env.REPO;
  const branch = env.BRANCH;
  const malformed = malformedSyncIds(env);
  if (malformed.length > 0) {
    core.setFailed(`${malformed.join(", ")} is not a commit or tree id.`);
    return;
  }
  const hasChanges = env.PREPARED_TREE !== env.BASE_TREE;
  core.setOutput("pull-request-branch", branch);
  core.setOutput("pull-request-operation", "none");

  const remoteHead = await readBranchHead({ github, owner, repo, branch });
  let action;
  let headSha = remoteHead ?? env.BASE_SHA;
  if (remoteHead === null) {
    action = hasChanges ? "created" : "none";
  } else if (!hasChanges) {
    action = remoteHead === env.BASE_SHA ? "not-updated" : "updated";
  } else {
    const { data: head } = await attempt("read sync branch commit", () =>
      github.rest.git.getCommit({ owner, repo, commit_sha: remoteHead }),
    );
    const current = holdsPreparedSync({
      env,
      headTree: head.tree.sha,
      headParents: head.parents.map((parent) => parent.sha),
    });
    action = current ? "not-updated" : "updated";
  }

  if (action === "created" || action === "updated") {
    headSha = hasChanges
      ? await createSyncCommit({
          github,
          core,
          owner,
          repo,
          env,
          write: contentWriter({ core, sleep, now }),
        })
      : env.BASE_SHA;
    if (remoteHead === null) {
      await createBranch({ github, owner, repo, branch, sha: headSha });
      core.info(`Created branch ${branch} at ${headSha}.`);
    } else {
      const movedTo = await readBranchHead({ github, owner, repo, branch });
      if (movedTo !== remoteHead) {
        throw new PublishFailure(
          `the sync branch moved from ${remoteHead} after this run first read it, so it was not reset; a push after this check and before the reset would still be overwritten`,
        );
      }
      await attempt("update sync branch", () =>
        github.rest.git.updateRef({
          owner,
          repo,
          ref: `heads/${branch}`,
          sha: headSha,
          force: true,
        }),
      );
      core.info(`Updated branch ${branch} to ${headSha}.`);
    }
  } else if (action === "not-updated") {
    core.info(`Branch ${branch} already holds this sync and was not updated.`);
  } else {
    core.info(`No changes to sync; branch ${branch} was not created.`);
  }
  core.setOutput("pull-request-head-sha", headSha);

  if (!hasChanges) {
    if (remoteHead !== null) {
      core.info(`Branch ${branch} no longer differs from the default branch.`);
    }
    return;
  }

  const { data: target } = await attempt("read target repository", () =>
    github.rest.repos.get({ owner, repo }),
  );
  const pull = await createOrUpdatePull({
    github,
    core,
    owner,
    repo,
    env,
    base: target.default_branch,
    branchIsNew: remoteHead === null,
  });
  const labels = (env.LABELS ?? "")
    .split(/[\n,]/u)
    .map((label) => label.trim())
    .filter(Boolean);
  if (labels.length > 0) {
    await addLabels(
      () =>
        github.rest.issues.addLabels({
          owner,
          repo,
          issue_number: pull.number,
          labels,
        }),
      { retryUnresolvedPull: pull.created, sleep },
    );
  }
  core.setOutput("pull-request-number", String(pull.number));
  core.setOutput("pull-request-url", pull.url);
  if (pull.created) {
    core.setOutput("pull-request-operation", "created");
  } else if (action === "updated") {
    core.setOutput("pull-request-operation", "updated");
  }
}

module.exports = { publishSyncPr };
