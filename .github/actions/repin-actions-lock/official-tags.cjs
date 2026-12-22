"use strict";

const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const { isDeepStrictEqual } = require("node:util");

const { readLock } = require("./read-lock.cjs");

const FOLLOWED_OWNERS = ["actions", "anthropics", "github"];
const ATTEMPTS = 3;
const LOOKUP_TIMEOUT_MS = 20_000;
const DAY_MS = 86_400_000;
const PAGES = 10;

/** A missing field, or a truthy one such as the string "true", is not the JSON boolean true. */
const isJsonTrue = (value) => typeof value === "boolean" && value;

/**
 * Whose tags the lock follows, and how long a release waits first. An owner needs both a place in
 * FOLLOWED_OWNERS and `tier: auto` in standards' dependabot-policy, because that tier alone only says
 * Dependabot may merge its updates.
 */
function readPolicy(policyFile) {
  const { autoMerge, cooldownDays, fastTrack } = JSON.parse(
    fs.readFileSync(policyFile, "utf8"),
  );
  const owners = new Set(
    FOLLOWED_OWNERS.filter(
      (owner) => autoMerge.publishers[`${owner}/*`]?.tier === "auto",
    ),
  );
  const days = Math.max(cooldownDays.patch, cooldownDays.minor);
  if (owners.size === 0 || !(days >= 0)) {
    throw new Error("the policy names no official publisher or no wait");
  }
  const fast = new Set(fastTrack["github-actions"]);
  return {
    owners,
    waitMs: (owner) => (fast.has(`${owner}/*`) ? 0 : days * DAY_MS),
  };
}

/** A lock key as GitHub resolves it: OWNER/REPO in any case, the ref exactly as written. */
function lockKey(key) {
  const at = key.indexOf("@");
  return `${key.slice(0, at).toLowerCase()}${key.slice(at)}`;
}

function fixesCommit(key) {
  return /@[0-9a-f]{40}$/iu.test(key);
}

function parseOfficial(key, policy) {
  const match = /^([A-Za-z0-9-]+)\/([\w.-]+)@(.+)$/u.exec(key);
  if (!policy || !match || fixesCommit(key) || dotted(match[2])) return null;
  const owner = match[1].toLowerCase();
  if (!policy.owners.has(owner)) return null;
  return {
    repository: `${match[1]}/${match[2]}`,
    ref: match[3],
    waitMs: policy.waitMs(owner),
  };
}

function dotted(path) {
  return path.split("/").some((segment) => segment === "." || segment === "..");
}

const cacheFile = process.env.RELOCK_API_CACHE;
const cache = new Map(
  cacheFile && fs.existsSync(cacheFile)
    ? Object.entries(JSON.parse(fs.readFileSync(cacheFile, "utf8")))
    : [],
);

/** One REST read, shared through RELOCK_API_CACHE by every process of a run. Redirects are not followed. */
function apiGet(path) {
  if (cache.has(path)) return cache.get(path);
  const token = process.env.GH_TOKEN;
  let response;
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    const result = spawnSync(
      "curl",
      [
        "-q",
        "--silent",
        "--path-as-is",
        "--show-error",
        "--proto",
        "=https",
        "--max-time",
        "20",
        "--header",
        "@-",
        "--write-out",
        "\n%{http_code}",
        "--",
        `https://api.github.com/${path}`,
      ],
      {
        cwd: "/",
        encoding: "utf8",
        input: `Accept: application/vnd.github+json\n${token ? `Authorization: Bearer ${token}\n` : ""}`,
      },
    );
    const [, body, code] =
      /^([\s\S]*)\n(\d{3})$/u.exec(result.stdout ?? "") ?? [];
    const status = result.status === 0 ? Number(code) : 0;
    response = {
      status,
      body,
      error: result.error?.message ?? (result.stderr?.trim() || `HTTP ${code}`),
    };
    if (status !== 0 && status !== 429 && status < 500) break;
  }
  if (response.status === 200 || response.status === 404)
    remember(path, response);
  return response;
}

function remember(key, value) {
  cache.set(key, value);
  if (cacheFile) {
    fs.writeFileSync(cacheFile, JSON.stringify(Object.fromEntries(cache)));
  }
}

function apiJson(path, what) {
  const response = apiGet(path);
  if (response.status !== 200) {
    throw new Error(`could not read ${what}: ${response.error}`);
  }
  return JSON.parse(response.body);
}

const tagsByRepository = new Map();

/** Each tag of `repository` itself and the commit it names. */
function readTags(repository) {
  const known = tagsByRepository.get(repository);
  if (known) return known;
  const cached = cache.get(`git ${repository}`);
  if (cached) {
    tagsByRepository.set(repository, new Map(cached));
    return tagsByRepository.get(repository);
  }
  let result;
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    result = spawnSync(
      "git",
      [
        "-c",
        "http.followRedirects=false",
        "ls-remote",
        `https://github.com/${repository}.git`,
        "refs/tags/*",
      ],
      {
        cwd: "/",
        encoding: "utf8",
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
        maxBuffer: 64 * 1024 * 1024,
        timeout: LOOKUP_TIMEOUT_MS,
      },
    );
    if (result.status === 0) break;
  }
  if (result.status !== 0) {
    throw new Error(
      `could not read the tags of ${repository}: ${result.error?.message ?? result.stderr.trim()}`,
    );
  }
  const named = new Map();
  const peeled = new Map();
  for (const line of result.stdout.split("\n")) {
    const match = /^([0-9a-f]{40})\trefs\/tags\/(.+?)(\^\{\})?$/u.exec(line);
    if (match) (match[3] ? peeled : named).set(match[2], match[1]);
  }
  const tags = new Map([...named, ...peeled]);
  tagsByRepository.set(repository, tags);
  remember(`git ${repository}`, [...tags]);
  return tags;
}

/** The commit `ref` names as a tag in `repository` itself, or undefined when it is no tag there. */
function tagTarget({ repository, ref }) {
  return readTags(repository).get(ref);
}

/**
 * Why `entry` is not the publisher's repository, or null when it is. git serves a transferred
 * repository under its old name, while the API answers that name with a redirect.
 */
function identityProblem({ repository }, entry) {
  const response = apiGet(`repos/${repository}`);
  if (response.status !== 200) {
    if (response.status >= 300 && response.status < 400) {
      return "its repository moved to another name";
    }
    throw new Error(`could not read ${repository}: ${response.error}`);
  }
  const { id, owner } = JSON.parse(response.body);
  const recorded =
    Number(entry.repo_id) === id &&
    (entry.owner_id === undefined || Number(entry.owner_id) === owner.id);
  return recorded ? null : "its repository is not the one the lock records";
}

function readRelease(repository, tag) {
  const path = `repos/${repository}/releases/tags/${encodeURIComponent(tag)}`;
  return apiGet(path).status === 404
    ? null
    : apiJson(path, `release ${tag} of ${repository}`);
}

function compareStatus(repository, base, head) {
  const path = `repos/${repository}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}?per_page=1`;
  return apiJson(path, `a comparison in ${repository}`).status;
}

function commitOf(lockCommit) {
  return /^sha1-([0-9a-f]{40})$/u.exec(lockCommit ?? "")?.[1];
}

/** Why `next` is not a later commit than `old` in the publisher's repository, or null when it is. */
function ancestryProblem({ repository }, old, next) {
  const [from, to] = [old, next].map(commitOf);
  if (from && to && compareStatus(repository, from, to) === "ahead") {
    return null;
  }
  return `${old} -> ${next} is not a later commit than the locked one`;
}

/**
 * Whether `commit` is on the publisher's default branch or a protected releases/* branch now.
 */
function onReleaseBranch(repository, commit) {
  const reaches = (branch) =>
    ["ahead", "identical"].includes(compareStatus(repository, commit, branch));
  const { default_branch: main } = apiJson(
    `repos/${repository}`,
    `the repository ${repository}`,
  );
  if (reaches(main)) return true;
  const refs = apiJson(
    `repos/${repository}/git/matching-refs/heads/releases/`,
    `the release branches of ${repository}`,
  );
  return refs
    .slice(0, PAGES)
    .map(({ ref }) => ref.slice("refs/heads/".length))
    .some((branch) => protectedBranch(repository, branch) && reaches(branch));
}

/** Whether `branch` of `repository` is protected now; a branch that is gone is not. */
function protectedBranch(repository, branch) {
  const response = apiGet(
    `repos/${repository}/branches/${encodeURIComponent(branch)}`,
  );
  if (response.status === 404) return false;
  if (response.status !== 200) {
    throw new Error(
      `could not read a branch of ${repository}: ${response.error}`,
    );
  }
  return isJsonTrue(JSON.parse(response.body).protected);
}

/**
 * Whether a workflow run came from a push to the publisher's own default or protected releases/*
 * branch. A fork's pull request runs under the fork's repository and any branch name it chose, and
 * a tag push runs under the tag's name. So a branch that shares a tag's name never dates a commit,
 * and its releases stay stuck until the tag is gone.
 */
function releasePush(repository, run) {
  const { id, default_branch: main } = apiJson(
    `repos/${repository}`,
    `the repository ${repository}`,
  );
  const branch = run.head_branch ?? "";
  return (
    run.event === "push" &&
    run.head_repository?.id === id &&
    !readTags(repository).has(branch) &&
    (branch === main ||
      (/^releases\/[^/]+$/u.test(branch) &&
        protectedBranch(repository, branch)))
  );
}

const USES = /(?:^|[\s{,-])uses:\s*["']?([^"'\s#,}]+)/gmu;
const PATH_SEGMENT = /^[\w.-]+$/u;

function isWorkflowPath(actionPath) {
  return /\.ya?ml$/u.test(actionPath);
}

function extractUsesValues(text) {
  return [...text.matchAll(USES)].map(([, uses]) => uses);
}

function parseRemoteUses(uses) {
  const match = /^([\w.-]+\/[\w.-]+)((?:\/[^@]*)?)@(.+)$/u.exec(uses);
  if (!match || dotted(`${match[1]}${match[2]}`)) return null;
  return {
    repository: match[1],
    path: match[2].replace(/^\/+|\/+$/gu, ""),
    ref: match[3],
  };
}

/**
 * Validate and normalize a repository-relative action directory path (after stripping `./` or `$/`).
 * Rejects `@ref` suffixes, empty or dot segments, and reusable workflow files.
 */
function normalizeRelativeActionPath(rawPath) {
  if (rawPath.includes("@")) return null;
  const segments = rawPath.split("/");
  while (segments.length > 0 && segments.at(-1) === "") segments.pop();
  if (segments.length === 0) return null;
  const valid = segments.every(
    (segment) =>
      PATH_SEGMENT.test(segment) && segment !== "." && segment !== "..",
  );
  if (!valid) return null;
  const normalized = segments.join("/");
  return isWorkflowPath(normalized) ? null : normalized;
}

/** Extract a `$/...` self-repository action directory path, or null when not one. */
function parseSelfRepoActionPath(uses) {
  if (!uses.startsWith("$/")) return null;
  return normalizeRelativeActionPath(uses.slice(2));
}

/** Extract a `./...` or `$/...` in-repository action directory path, or null when not one. */
function parseInRepoActionPath(uses) {
  if (!uses.startsWith("./") && !uses.startsWith("$/")) return null;
  return normalizeRelativeActionPath(uses.slice(2));
}

function isSameActionSource(uses, repository, ref) {
  return (
    uses.repository.toLowerCase() === repository.toLowerCase() &&
    uses.ref === ref
  );
}

function enqueueUnique(queue, seen, value) {
  if (seen.has(value)) return;
  seen.add(value);
  queue.push(value);
}

function localActionText(root, dir) {
  for (const name of ["action.yml", "action.yaml"]) {
    const file = `${root}/${dir}/${name}`;
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (stat?.isFile()) return fs.readFileSync(file, "utf8");
  }
  return "";
}

function collectLocalAndReferencedPaths(text, context) {
  for (const rawUses of extractUsesValues(text)) {
    const inRepoPath = parseInRepoActionPath(rawUses);
    if (inRepoPath) {
      if (!context.seen.has(inRepoPath)) {
        context.seen.add(inRepoPath);
        context.texts.push(localActionText(context.root, inRepoPath));
      }
      continue;
    }
    const remote = parseRemoteUses(rawUses);
    if (
      remote &&
      isSameActionSource(remote, context.repository, context.ref) &&
      !isWorkflowPath(remote.path)
    ) {
      context.paths.add(remote.path);
    }
  }
}

/**
 * The action paths of `repository`@`ref` that the lock's `workflows` under `root` use, directly or
 * through their local (`./`) or self-repository (`$/`) actions. A reusable workflow is left out:
 * the lock records only what an action's own steps use. With none found, the repository's root action.
 */
function referencedPaths({ repository, ref }, root, workflows = []) {
  const texts = workflows
    .filter((file) => /^\.github\/workflows\/[^/]+\.ya?ml$/u.test(file))
    .map((file) => {
      const stat = fs.lstatSync(`${root}/${file}`, { throwIfNoEntry: false });
      return stat?.isFile() ? fs.readFileSync(`${root}/${file}`, "utf8") : "";
    });
  const context = {
    repository,
    ref,
    root,
    seen: new Set(),
    texts,
    paths: new Set(),
  };
  for (const text of texts) collectLocalAndReferencedPaths(text, context);
  return context.paths.size > 0 ? [...context.paths] : [""];
}

function readActionFile(repository, path, commit) {
  const files = ["action.yml", "action.yaml"].map((name) =>
    path ? `${path}/${name}` : name,
  );
  for (const file of files) {
    const api = `repos/${repository}/contents/${file
      .split("/")
      .map(encodeURIComponent)
      .join("/")}?ref=${commit}`;
    if (apiGet(api).status === 404) continue;
    const { content } = apiJson(api, `an action file of ${repository}`);
    return Buffer.from(content, "base64").toString("utf8");
  }
  throw new Error(`${repository} has no action file at ${path || "its root"}`);
}

function recordDeclaredUse(rawUses, context) {
  const selfPath = parseSelfRepoActionPath(rawUses);
  if (selfPath) {
    enqueueUnique(context.queue, context.seen, selfPath);
    return;
  }
  const remote = parseRemoteUses(rawUses);
  if (!remote) return;
  if (isSameActionSource(remote, context.repository, context.ref)) {
    if (!isWorkflowPath(remote.path)) {
      enqueueUnique(context.queue, context.seen, remote.path);
    }
    return;
  }
  context.declared.add(lockKey(`${remote.repository}@${remote.ref}`));
}

/**
 * The actions the files of `repository`@`ref` that `root` uses declare at `commit`, as lock keys,
 * following both explicit same-repo `repository/path@ref` references and `$/...` self-repository
 * composite actions they use in turn.
 */
function declaredUses({ repository, ref }, commit, root, workflows) {
  const queue = referencedPaths({ repository, ref }, root, workflows);
  const context = {
    repository,
    ref,
    queue,
    seen: new Set(queue),
    declared: new Set(),
  };
  for (const actionPath of queue) {
    const actionText = readActionFile(repository, actionPath, commit);
    for (const rawUses of extractUsesValues(actionText)) {
      recordDeclaredUse(rawUses, context);
    }
  }
  return context.declared;
}

/** Why the `uses` of `next` are not what its files declare, or null when unchanged or equal. */
function usesProblem(entry, old, next, { root, workflows } = {}) {
  const [was, is] = [old?.uses, next.uses].map(
    (uses) => new Set((uses ?? []).map(lockKey)),
  );
  if (isDeepStrictEqual(was, is)) return null;
  const declared = declaredUses(entry, commitOf(next.commit), root, workflows);
  return isDeepStrictEqual(declared, is)
    ? null
    : "its uses are not what its action file declares at that commit";
}

/** When GitHub, not the publisher, first ran a workflow for a push of `commit`, or null with none. */
function firstPushed(repository, commit) {
  let first = null;
  for (let page = 1; page <= PAGES; page += 1) {
    const { total_count: total, workflow_runs: runs } = apiJson(
      `repos/${repository}/actions/runs?head_sha=${commit}&per_page=100&page=${page}`,
      `the workflow runs of ${repository}`,
    );
    for (const run of runs) {
      if (!releasePush(repository, run)) continue;
      const time = Date.parse(run.created_at);
      if (first === null || time < first) first = time;
    }
    if (runs.length === 0 || page * 100 >= total) break;
  }
  return first;
}

/**
 * Whether the commit an official tag names must stay out of the lock for now: `wait` clears by
 * itself, `stuck` needs a person. The release of a tag that moves dates its first commit, so it
 * counts only when immutable. A release that is not immutable can be moved to any commit, so its
 * date counts only once the commit's first push run is as old as the wait.
 */
function holdOf({ repository, ref, waitMs }) {
  const target = tagTarget({ repository, ref });
  const releases = [...readTags(repository)]
    .filter(([, commit]) => commit === target)
    .map(([tag]) => readRelease(repository, tag))
    .filter(
      (release) =>
        release &&
        !release.draft &&
        !release.prerelease &&
        (release.tag_name !== ref || isJsonTrue(release.immutable)),
    );
  if (releases.length === 0) {
    return { stuck: "no published release names its commit" };
  }
  const mutable = releases.some((release) => !isJsonTrue(release.immutable));
  const dated = mutable && waitMs > 0;
  if (dated && !onReleaseBranch(repository, target)) {
    return {
      stuck: "its commit is on no default or protected releases/* branch",
    };
  }
  const checked = dated ? firstPushed(repository, target) : null;
  const counted = releases.filter(
    (release) =>
      isJsonTrue(release.immutable) ||
      waitMs === 0 ||
      (checked !== null && Date.now() - checked >= waitMs),
  );
  if (counted.length === 0) {
    return checked === null
      ? { stuck: "no push run dates its commit" }
      : { wait: "its commit is younger than the policy's wait" };
  }
  const youngest = Math.max(
    ...counted.map((release) => Date.parse(release.published_at)),
  );
  return Date.now() - youngest >= waitMs
    ? null
    : { wait: "its release is younger than the policy's wait" };
}

function withHolders(roots, dependencies) {
  const keys = new Set(roots);
  for (const held of keys) {
    for (const [holder, { uses }] of Object.entries(dependencies)) {
      if (uses?.includes(held)) keys.add(holder);
    }
  }
  return [...keys];
}

function usesPattern(keys) {
  const quote = (text) => text.replace(/[\\^$.*+?()[\]{}|#]/gu, "\\$&");
  const names = keys.map((key) => {
    const at = key.indexOf("@");
    return `${quote(key.slice(0, at))}(/[^@[:space:]]*)?@${quote(key.slice(at + 1))}`;
  });
  return `uses:[[:space:]]+["']?(${names.join("|")})(["'[:space:],}]|$)`;
}

/** Prints `move KEY`, `wait KEY` or `stuck KEY` for each official entry behind its tag. */
function classify(lockFile, policy) {
  const { dependencies } = readLock(lockFile);
  let status = 0;
  for (const [key, entry] of Object.entries(dependencies)) {
    const official = parseOfficial(key, policy);
    if (!official) continue;
    try {
      const target = tagTarget(official);
      if (!target || entry.commit === `sha1-${target}`) continue;
      const moved =
        identityProblem(official, entry) ??
        ancestryProblem(official, entry.commit, `sha1-${target}`);
      const hold = moved ? { stuck: moved } : holdOf(official);
      if (hold) console.error(`${key} stays: ${hold.wait ?? hold.stuck}`);
      console.log(`${hold ? Object.keys(hold)[0] : "move"}\t${key}`);
    } catch (error) {
      console.error(error.message);
      status = 1;
    }
  }
  return status;
}

/** Prints each of `keys` the lock still holds at another commit than its tag names. */
function pending(lockFile, policy, keys) {
  const { dependencies } = readLock(lockFile);
  for (const key of keys) {
    const official = parseOfficial(key, policy);
    const target = official && dependencies[key] && tagTarget(official);
    if (target && dependencies[key].commit !== `sha1-${target}`)
      console.log(key);
  }
}

/** Prints `ci-workflows` and `official` when `repository`'s or an official entry differs. */
function advancedKinds(policy, beforeFile, afterFile, repository) {
  const before = readLock(beforeFile).dependencies;
  const after = readLock(afterFile).dependencies;
  const own = `${repository.toLowerCase()}@`;
  const kinds = new Set();
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (isDeepStrictEqual(before[key], after[key])) continue;
    if (key.toLowerCase().startsWith(own)) kinds.add("ci-workflows");
    if (parseOfficial(key, policy)) kinds.add("official");
  }
  for (const kind of kinds) console.log(kind);
}

if (require.main === module) {
  const [command, policyFile, ...rest] = process.argv.slice(2);
  const policy = readPolicy(policyFile);
  if (command === "check") {
    process.exitCode = 0;
  } else if (command === "classify") {
    process.exitCode = classify(rest[0], policy);
  } else if (command === "kinds") {
    advancedKinds(policy, ...rest);
  } else if (command === "pending") {
    pending(rest[0], policy, rest.slice(1));
  } else if (command === "pattern") {
    const [lockFile, ...keys] = rest;
    console.log(
      usesPattern(withHolders(keys, readLock(lockFile).dependencies)),
    );
  } else {
    console.error(`official-tags.cjs: unknown command ${command}`);
    process.exitCode = 2;
  }
}

module.exports = {
  ancestryProblem,
  declaredUses,
  fixesCommit,
  holdOf,
  identityProblem,
  lockKey,
  parseOfficial,
  readPolicy,
  tagTarget,
  usesPattern,
  usesProblem,
  withHolders,
};
