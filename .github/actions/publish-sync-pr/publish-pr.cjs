"use strict";

const { isUtf8 } = require("node:buffer");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { describeApiFailure } = require(
  path.join(__dirname, "..", "_shared", "describe-api-failure.cjs"),
);
const { holdsPreparedSync, malformedSyncIds } = require(
  path.join(__dirname, "..", "_shared", "sync-branch-state.cjs"),
);
const { isQueued, readSyncPulls, reportDeferral } = require(
  path.join(__dirname, "..", "check-sync-merge-queue", "check-queue.cjs"),
);

const PR_ALREADY_EXISTS = "A pull request already exists for";
const NODE_NOT_RESOLVED = "Could not resolve to a node";
const BRANCH_MISSING = /Reference does not exist/iu;
const UPDATE_RULE_REFUSAL = /Cannot update this protected ref/iu;
const MAX_BODY_LENGTH = 65536;
const TREE_CHUNK_SIZE = 100;
const WRITE_PACING_MS = 1000;
const RATE_LIMIT_RETRIES = 2;
const RATE_LIMIT_FLOOR_MS = 60 * 1000;
const RATE_LIMIT_MAX_WAIT_MS = 300 * 1000;

class PublishFailure extends Error {
  branchIsGone = false;

  constructor(message) {
    super(message);
    this.name = "PublishFailure";
  }

  static of(operation, error) {
    return new PublishFailure(describeApiFailure(operation, error));
  }
}

async function asPublishFailure(operation, fn) {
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
  const raw = capturedGit(cwd, ["diff-tree", "-r", "-z", "--no-renames", baseTree, preparedTree]);
  const fields = raw.split("\0");
  const changes = [];
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const meta = /^:(\d{6}) (\d{6}) [0-9a-f]+ ([0-9a-f]+) ([A-Z])/u.exec(fields[index]);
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

// Waits and pacing follow GitHub's REST guidance on rate limits:
// https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api#handle-rate-limit-errors-appropriately
function apiCallers({ core, sleep, now }) {
  let waited = 0;
  const waitForLimit = async (operation, error, retry) => {
    if (retry >= RATE_LIMIT_RETRIES) {
      throw PublishFailure.of(operation, error);
    }
    const wait = rateLimitWait(error, retry, now);
    const seconds = Math.ceil(wait / 1000);
    const limited = `${operation} hit a rate limit (HTTP ${error.status})`;
    if (waited + wait > RATE_LIMIT_MAX_WAIT_MS) {
      throw new PublishFailure(
        `${limited} that needs a ${seconds} s wait, bringing this step's waits to ${Math.ceil((waited + wait) / 1000)} s, over the ${RATE_LIMIT_MAX_WAIT_MS / 1000} s limit`,
      );
    }
    core.info(
      `${limited}; waiting ${seconds} s before retry ${retry + 1} of ${RATE_LIMIT_RETRIES}.`,
    );
    waited += wait;
    await sleep(wait);
  };
  const limit = async (operation, fn) => {
    for (let retry = 0; ; retry += 1) {
      try {
        return await fn();
      } catch (error) {
        if (!isRateLimited(error)) throw error;
        await waitForLimit(operation, error, retry);
      }
    }
  };
  const attempt = (operation, fn) => asPublishFailure(operation, () => limit(operation, fn));
  let written = false;
  const write = async (operation, fn) => {
    if (written) await sleep(WRITE_PACING_MS);
    written = true;
    return attempt(operation, fn);
  };
  return { limit, attempt, write };
}

function isUnder(child, parent) {
  return child.startsWith(`${parent}/`);
}

function withoutReplacedSubtrees(entries) {
  const replaced = entries.filter((entry) => entry.sha !== null).map((entry) => entry.path);
  return entries.filter(
    (entry) => entry.sha !== null || !replaced.some((parent) => isUnder(entry.path, parent)),
  );
}

async function createSyncCommit({ github, core, owner, repo, env, api }) {
  const cwd = env.TARGET_PATH;
  const entries = [];
  for (const change of treeChanges(cwd, env.BASE_TREE, env.PREPARED_TREE)) {
    const isGitlink = change.mode === "160000";
    const entry = {
      path: change.path,
      mode: change.mode,
      type: isGitlink ? "commit" : "blob",
    };
    if (change.deleted || isGitlink) {
      entries.push({ ...entry, sha: change.deleted ? null : change.dstSha });
      continue;
    }
    const content = capturedGit(cwd, ["cat-file", "blob", change.dstSha], "buffer");
    if (isUtf8(content) && !content.includes(0)) {
      entries.push({ ...entry, content: content.toString("utf8") });
      continue;
    }
    const {
      data: { sha },
    } = await api.write("create blob", () =>
      github.rest.git.createBlob({
        owner,
        repo,
        content: content.toString("base64"),
        encoding: "base64",
      }),
    );
    entries.push({ ...entry, sha });
  }

  const treeEntries = withoutReplacedSubtrees(entries);
  let tree = env.BASE_TREE;
  for (let start = 0; start < treeEntries.length; start += TREE_CHUNK_SIZE) {
    ({
      data: { sha: tree },
    } = await api.write("create tree", () =>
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
  const { data: commit } = await api.write("create commit", () =>
    github.rest.git.createCommit({
      owner,
      repo,
      parents: [env.BASE_SHA],
      tree,
      message,
    }),
  );
  core.info(`Created commit ${commit.sha}; verified: ${commit.verification?.verified}.`);
  return commit.sha;
}

async function readBranchHead({ github, api, owner, repo, branch }) {
  try {
    const { data } = await api.limit("read sync branch", () =>
      github.rest.git.getRef({ owner, repo, ref: `heads/${branch}` }),
    );
    return data.object.sha;
  } catch (error) {
    if (error instanceof PublishFailure) throw error;
    if (error.status === 404) return null;
    throw PublishFailure.of("read sync branch", error);
  }
}

async function createBranch({ github, api, owner, repo, branch, sha }) {
  try {
    await api.limit("create sync branch", () =>
      github.rest.git.createRef({
        owner,
        repo,
        ref: `refs/heads/${branch}`,
        sha,
      }),
    );
  } catch (error) {
    if (error instanceof PublishFailure) throw error;
    const alreadyThere =
      error.status === 422 && (await readBranchHead({ github, api, owner, repo, branch })) === sha;
    if (!alreadyThere) throw PublishFailure.of("create sync branch", error);
  }
}

async function listSyncPulls({ github, api, owner, repo, branch, base }) {
  const pulls = await api.attempt("list pull requests", () =>
    github.paginate(github.rest.pulls.list, {
      owner,
      repo,
      state: "open",
      head: `${owner}:${branch}`,
      ...(base ? { base } : {}),
      per_page: 100,
    }),
  );
  return pulls.filter(
    (pull) =>
      pull.head?.label === `${owner}:${branch}` &&
      pull.head?.repo?.full_name === `${owner}/${repo}`,
  );
}

async function removeRefusedBranch({ github, api, core, owner, repo, branch, hasChanges }) {
  const pulls = await listSyncPulls({ github, api, owner, repo, branch });
  await api.attempt("delete sync branch", () =>
    github.rest.git.deleteRef({ owner, repo, ref: `heads/${branch}` }),
  );
  for (const pull of pulls) {
    try {
      await api.limit("close pull request", () =>
        github.rest.pulls.update({
          owner,
          repo,
          pull_number: pull.number,
          state: "closed",
        }),
      );
    } catch (error) {
      core.warning(
        `Could not confirm #${pull.number} closed after deleting its head branch: ${describeApiFailure("close pull request", error)}.`,
      );
    }
  }
  const closing = pulls.map((pull) => `#${pull.number}`).join(", ");
  const message = `${hasChanges ? "Replaced" : "Closed"} ${owner}/${repo}:${branch}: a branch rule refuses this token any update of it, so it was deleted${closing ? `, closing ${closing}` : ""}${hasChanges ? ", and a new pull request follows" : ""}.`;
  core.info(message);
  await core.summary.addRaw(`${message}\n`).write();
}

async function deferToMergeQueue({
  github,
  core,
  owner,
  repo,
  branch,
  from,
  startedAt,
  workflow,
  updateError,
}) {
  const isRefused = updateError.status === 422;
  const branchIsGone =
    updateError.branchIsGone || (isRefused && BRANCH_MISSING.test(updateError.message ?? ""));
  if (!isRefused && !branchIsGone) return false;
  const states = ["OPEN", "MERGED"];
  const pulls = await readSyncPulls({ github, core, owner, repo, branch, states });
  if (pulls === null) throw updateError;
  const startedSecond = Math.floor(startedAt / 1000) * 1000;
  const deferrals = {
    queued: pulls.filter((pull) => pull.state === "OPEN" && isQueued(pull)),
    merged: pulls.filter(
      (pull) =>
        pull.state === "MERGED" &&
        pull.headRefOid === from &&
        (branchIsGone || Date.parse(pull.mergedAt) >= startedSecond),
    ),
  };
  const state = Object.keys(deferrals).find((name) => deferrals[name].length > 0);
  if (!state) return false;
  await reportDeferral({ core, owner, repo, branch, pulls: deferrals[state], state, workflow });
  return true;
}

async function moveBranch({
  github,
  api,
  core,
  owner,
  repo,
  branch,
  from,
  to,
  hasChanges,
  startedAt,
  workflow,
}) {
  try {
    await api.limit("update sync branch", async () => {
      const movedTo = await readBranchHead({
        github,
        api,
        owner,
        repo,
        branch,
      });
      if (movedTo === to) return;
      if (movedTo !== from) {
        const moved = new PublishFailure(
          `the sync branch moved from ${from} after this run first read it, so it was not reset; a push after this check and before the reset would still be overwritten`,
        );
        moved.branchIsGone = movedTo === null;
        throw moved;
      }
      return github.rest.git.updateRef({
        owner,
        repo,
        ref: `heads/${branch}`,
        sha: to,
        force: true,
      });
    });
    core.info(`Updated branch ${branch} to ${to}.`);
    return { replaced: false, deferred: false };
  } catch (error) {
    const deferred = await asPublishFailure("update sync branch", () =>
      deferToMergeQueue({
        github,
        core,
        owner,
        repo,
        branch,
        from,
        startedAt,
        workflow,
        updateError: error,
      }),
    );
    if (deferred) return { replaced: false, deferred };
    if (error instanceof PublishFailure) throw error;
    if (!UPDATE_RULE_REFUSAL.test(error.message ?? "")) {
      throw PublishFailure.of("update sync branch", error);
    }
  }
  await removeRefusedBranch({
    github,
    api,
    core,
    owner,
    repo,
    branch,
    hasChanges,
  });
  if (hasChanges) {
    await createBranch({ github, api, owner, repo, branch, sha: to });
    core.info(`Created branch ${branch} at ${to}.`);
  }
  return { replaced: true, deferred: false };
}

async function addLabels(fn, { api, retryUnresolvedPull, sleep }) {
  for (let tries = 0; ; tries += 1) {
    try {
      return await api.limit("add labels", fn);
    } catch (error) {
      if (error instanceof PublishFailure) throw error;
      const unresolved = error.status === 422 && error.message?.includes(NODE_NOT_RESOLVED);
      if (!retryUnresolvedPull || !unresolved || tries >= 2) {
        throw PublishFailure.of("add labels", error);
      }
      await sleep(1000 * 2 ** tries);
    }
  }
}

async function createOrUpdatePull({ github, api, core, owner, repo, env, base, branchIsNew }) {
  let body = await asPublishFailure("read pull request body", () =>
    fs.readFileSync(env.BODY_PATH, "utf8"),
  );
  if (body.length > MAX_BODY_LENGTH) {
    core.warning("Pull request body is too long. Truncating to 65536 characters.");
    body = body.substring(0, MAX_BODY_LENGTH);
  }
  const head = `${owner}:${env.BRANCH}`;
  try {
    const { data: pull } = await api.limit("create pull request", () =>
      github.rest.pulls.create({
        owner,
        repo,
        title: env.TITLE,
        head,
        head_repo: `${owner}/${repo}`,
        base,
        body,
        draft: false,
        maintainer_can_modify: true,
      }),
    );
    core.info(`Created pull request #${pull.number}.`);
    return { number: pull.number, url: pull.html_url, created: true };
  } catch (error) {
    if (error instanceof PublishFailure) throw error;
    if (!error.message?.includes(PR_ALREADY_EXISTS)) {
      throw PublishFailure.of("create pull request", error);
    }
  }
  const [existing] = await listSyncPulls({
    github,
    api,
    owner,
    repo,
    branch: env.BRANCH,
    base,
  });
  if (!existing) {
    throw new PublishFailure("no open sync pull request was found");
  }
  const { data: pull } = await api.attempt("update pull request", () =>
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
  const location = /\(([^()]+:\d+:\d+)\)$|at ([^\s()]+:\d+:\d+)$/u.exec(frame?.trim() ?? "");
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

const PUBLISH_OPTION_KEYS = {
  branch: "BRANCH",
  title: "TITLE",
  labels: "LABELS",
  path: "TARGET_PATH",
  "body-path": "BODY_PATH",
};

function readOptions(json) {
  let options;
  try {
    options = JSON.parse(json);
  } catch {
    throw new PublishFailure("OPTIONS_JSON is not valid JSON");
  }
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new PublishFailure("OPTIONS_JSON must be a JSON object");
  }
  const resolved = {};
  for (const [key, value] of Object.entries(options)) {
    const envKey = PUBLISH_OPTION_KEYS[key];
    if (!envKey) {
      throw new PublishFailure(`OPTIONS_JSON contains unsupported key ${key}`);
    }
    if (value !== null && value !== undefined) {
      resolved[envKey] = String(value);
    }
  }
  return resolved;
}

function splitRepository(repository) {
  const match = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/u.exec(repository);
  if (!match) {
    throw new PublishFailure("REPOSITORY must be in owner/repo form");
  }
  return { OWNER: match[1], REPO: match[2] };
}

function resolvePublishEnv(rawEnv) {
  const { OPTIONS_JSON: json } = rawEnv;
  const hasOptions = typeof json === "string" && json.trim() !== "";
  const env = { ...rawEnv, ...(hasOptions ? readOptions(json) : {}) };
  const fallbacks = {
    TARGET_PATH: env.DEFAULT_TARGET_PATH,
    BODY_PATH: env.DEFAULT_BODY_PATH,
    ...((!env.OWNER || !env.REPO) && env.REPOSITORY ? splitRepository(env.REPOSITORY) : {}),
  };
  for (const [key, fallback] of Object.entries(fallbacks)) {
    if (!env[key] && fallback) env[key] = fallback;
  }
  return env;
}

async function chooseBranchAction({ github, api, owner, repo, env, hasChanges, remoteHead }) {
  if (remoteHead === null) return hasChanges ? "created" : "none";
  if (!hasChanges) return remoteHead === env.BASE_SHA ? "not-updated" : "updated";
  const { data: head } = await api.attempt("read sync branch commit", () =>
    github.rest.git.getCommit({ owner, repo, commit_sha: remoteHead }),
  );
  const current = holdsPreparedSync({
    env,
    headTree: head.tree.sha,
    headParents: head.parents.map((parent) => parent.sha),
  });
  return current ? "not-updated" : "updated";
}

async function writeBranch({ remoteHead, startedAt, hasChanges, ...target }) {
  const { github, core, owner, repo, env, api } = target;
  const branch = env.BRANCH;
  const headSha = hasChanges
    ? await createSyncCommit({ github, core, owner, repo, env, api })
    : env.BASE_SHA;
  if (remoteHead === null) {
    await createBranch({ github, api, owner, repo, branch, sha: headSha });
    core.info(`Created branch ${branch} at ${headSha}.`);
    return { headSha, replaced: false, deferred: false };
  }
  const move = await moveBranch({
    github,
    api,
    core,
    owner,
    repo,
    branch,
    from: remoteHead,
    to: headSha,
    hasChanges,
    startedAt,
    workflow: env.GITHUB_WORKFLOW,
  });
  return { headSha, ...move };
}

async function publishPull({ github, core, owner, repo, env, api, sleep, branchIsNew }) {
  const { data: target } = await api.attempt("read target repository", () =>
    github.rest.repos.get({ owner, repo }),
  );
  const base = target.default_branch;
  const pull = await createOrUpdatePull({ github, api, core, owner, repo, env, base, branchIsNew });
  const labels = (env.LABELS ?? "")
    .split(/[\n,]/u)
    .map((label) => label.trim())
    .filter(Boolean);
  if (labels.length > 0) {
    await addLabels(
      () => github.rest.issues.addLabels({ owner, repo, issue_number: pull.number, labels }),
      { api, retryUnresolvedPull: pull.created, sleep },
    );
  }
  core.setOutput("pull-request-number", String(pull.number));
  core.setOutput("pull-request-url", pull.url);
  return pull;
}

async function publish({ github, core, env: rawEnv, sleep, now }) {
  const env = resolvePublishEnv(rawEnv);
  const { OWNER: owner, REPO: repo, BRANCH: branch } = env;
  const malformed = malformedSyncIds(env);
  if (malformed.length > 0) {
    core.setFailed(`${malformed.join(", ")} is not a commit or tree id.`);
    return;
  }
  const api = apiCallers({ core, sleep, now });
  const target = { github, core, owner, repo, env, api };
  const hasChanges = env.PREPARED_TREE !== env.BASE_TREE;
  const startedAt = now();
  core.setOutput("pull-request-branch", branch);
  core.setOutput("pull-request-operation", "none");

  const remoteHead = await readBranchHead({ github, api, owner, repo, branch });
  const action = await chooseBranchAction({ ...target, hasChanges, remoteHead });
  let written = { headSha: remoteHead ?? env.BASE_SHA, replaced: false, deferred: false };
  if (action === "created" || action === "updated") {
    written = await writeBranch({ ...target, remoteHead, startedAt, hasChanges });
    if (written.deferred) return;
  } else if (action === "not-updated") {
    core.info(`Branch ${branch} already holds this sync and was not updated.`);
  } else {
    core.info(`No changes to sync; branch ${branch} was not created.`);
  }
  core.setOutput("pull-request-head-sha", written.headSha);

  const branchIsNew = remoteHead === null || written.replaced;
  if (!hasChanges) {
    if (!branchIsNew) core.info(`Branch ${branch} no longer differs from the default branch.`);
    return;
  }
  const pull = await publishPull({ ...target, sleep, branchIsNew });
  if (pull.created) {
    core.setOutput("pull-request-operation", "created");
  } else if (action === "updated") {
    core.setOutput("pull-request-operation", "updated");
  }
}

module.exports = { publishSyncPr };
