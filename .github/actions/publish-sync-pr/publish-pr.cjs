"use strict";

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");

const PR_ALREADY_EXISTS = "A pull request already exists for";
const NODE_NOT_RESOLVED = "Could not resolve to a node";
const MAX_BODY_LENGTH = 65536;
const TREE_CHUNK_SIZE = 100;

function capturedGit(cwd, args, encoding = "utf8") {
  return execFileSync("git", args, {
    cwd,
    encoding,
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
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
    if (!meta) throw new Error("git diff-tree printed an unexpected record.");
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

async function createSyncCommit({ github, core, owner, repo, env }) {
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
      } = await github.rest.git.createBlob({
        owner,
        repo,
        content: content.toString("base64"),
        encoding: "base64",
      }));
    }
    entries.push({ path: change.path, mode: change.mode, type: "blob", sha });
  }

  let tree = env.BASE_TREE;
  for (let start = 0; start < entries.length; start += TREE_CHUNK_SIZE) {
    ({
      data: { sha: tree },
    } = await github.rest.git.createTree({
      owner,
      repo,
      base_tree: tree,
      tree: entries.slice(start, start + TREE_CHUNK_SIZE),
    }));
  }
  if (tree !== env.PREPARED_TREE) {
    core.warning(
      `The tree created through the API (${tree}) differs from the prepared tree (${env.PREPARED_TREE}).`,
    );
  }

  const [subject, ...rest] = env.COMMIT_MESSAGE.split("\n");
  const body = rest.join("\n").replace(/^\n+/u, "");
  const { data: commit } = await github.rest.git.createCommit({
    owner,
    repo,
    parents: [env.BASE_SHA],
    tree,
    message: `${subject}\n\n${body}`,
  });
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
    throw error;
  }
}

async function retryUnresolvedNode(fn, { retry, sleep }) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      const unresolved =
        error.status === 422 && error.message?.includes(NODE_NOT_RESOLVED);
      if (!retry || !unresolved || attempt >= 2) throw error;
      await sleep(1000 * 2 ** attempt);
    }
  }
}

async function createOrUpdatePull({ github, core, owner, repo, env, base }) {
  let body = fs.readFileSync(env.BODY_PATH, "utf8");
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
    if (!error.message?.includes(PR_ALREADY_EXISTS)) throw error;
  }
  const pulls = await github.paginate(github.rest.pulls.list, {
    owner,
    repo,
    state: "open",
    head,
    base,
    per_page: 100,
  });
  const existing = pulls.find((pull) => pull.head?.label === head);
  if (!existing) {
    throw new Error(`Failed to find the open pull request for ${head}.`);
  }
  const { data: pull } = await github.rest.pulls.update({
    owner,
    repo,
    pull_number: existing.number,
    title: env.TITLE,
    body,
  });
  core.info(`Updated pull request #${pull.number}.`);
  return { number: pull.number, url: pull.html_url, created: false };
}

async function publishSyncPr({
  github,
  core,
  env = process.env,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  const owner = env.OWNER;
  const repo = env.REPO;
  const branch = env.BRANCH;
  const shas = ["BASE_SHA", "BASE_TREE", "PREPARED_TREE"];
  const malformed = shas.filter(
    (name) => !/^[0-9a-f]{40}$/u.test(env[name] ?? ""),
  );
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
    const { data: head } = await github.rest.git.getCommit({
      owner,
      repo,
      commit_sha: remoteHead,
    });
    const current =
      head.tree.sha === env.PREPARED_TREE &&
      head.parents.length === 1 &&
      head.parents[0].sha === env.BASE_SHA;
    action = current ? "not-updated" : "updated";
  }

  if (action === "created" || action === "updated") {
    headSha = hasChanges
      ? await createSyncCommit({ github, core, owner, repo, env })
      : env.BASE_SHA;
    if (remoteHead === null) {
      await github.rest.git.createRef({
        owner,
        repo,
        ref: `refs/heads/${branch}`,
        sha: headSha,
      });
      core.info(`Created branch ${branch} at ${headSha}.`);
    } else {
      await github.rest.git.updateRef({
        owner,
        repo,
        ref: `heads/${branch}`,
        sha: headSha,
        force: true,
      });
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

  const { data: target } = await github.rest.repos.get({ owner, repo });
  const pull = await createOrUpdatePull({
    github,
    core,
    owner,
    repo,
    env,
    base: target.default_branch,
  });
  const labels = (env.LABELS ?? "")
    .split(/[\n,]/u)
    .map((label) => label.trim())
    .filter(Boolean);
  if (labels.length > 0) {
    await retryUnresolvedNode(
      () =>
        github.rest.issues.addLabels({
          owner,
          repo,
          issue_number: pull.number,
          labels,
        }),
      { retry: pull.created, sleep },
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

module.exports = { publishSyncPr, treeChanges };
