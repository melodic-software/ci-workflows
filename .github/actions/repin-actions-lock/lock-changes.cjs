"use strict";

const { spawnSync } = require("node:child_process");
const { isDeepStrictEqual, parseArgs } = require("node:util");

const {
  ancestryProblem,
  commitOf,
  fixesCommit,
  holdOf,
  identityProblem,
  lockKey,
  ownsKey,
  parseOfficial,
  readPolicy,
  tagTarget,
  usesProblem,
} = require("./official-tags.cjs");
const { readLock } = require("./read-lock.cjs");

function keyFixesCommit(key, entry) {
  const sha = /@([0-9a-f]{40})$/u.exec(key)?.[1];
  return sha !== undefined && entry.commit === `sha1-${sha}`;
}

function keepsIdentity(before, after) {
  if (!before || !after) return false;
  const { commit: _c, uses: _u, ...identity } = before;
  const { commit: _nextC, uses: _nextU, ...nextIdentity } = after;
  return isDeepStrictEqual(identity, nextIdentity);
}

/** Whether `to` is `from` or a later commit on the branch `history` last fetched. */
function advances(history, from, to) {
  const [old, next] = [from, to].map(commitOf);
  if (!old || !next) return false;
  const isAncestor = (a, b) =>
    spawnSync("git", ["-C", history, "merge-base", "--is-ancestor", a, b]).status === 0;
  return isAncestor(old, next) && isAncestor(next, "FETCH_HEAD");
}

function officialProblem(official, old, next, { gained, lost, wait, sources }) {
  if (!next) return lost ? null : "removed while no changed entry stopped using it";
  if (!old && !gained) return "added while no changed entry started using it";
  if (old && old.commit === next.commit) return "changed without moving";
  if (old && !keepsIdentity(old, next)) return "more than its commit and uses changed";
  const target = tagTarget(official);
  if (!target || next.commit !== `sha1-${target}`) {
    return `${old?.commit ?? "absent"} -> ${next.commit} is not the commit its tag points to`;
  }
  const moved =
    identityProblem(official, next) ??
    (old && ancestryProblem(official, old.commit, next.commit)) ??
    usesProblem(official, old, next, sources);
  if (moved) return moved;
  const hold = wait && holdOf(official);
  return hold ? (hold.wait ?? hold.stuck) : null;
}

/**
 * Every change from lock `before` to lock `after` that advancing `repository`, or an official tag
 * under `policy`, does not explain. With `history`, a clone that last fetched the repository's main,
 * its commit may only move forward there, and a tag's entry may only hold the commit the tag names in
 * its own repository: a commit that exists only in a fork resolves under the repository's name too.
 * With `wait`, that commit's release must also be as old as the policy asks. An official entry may
 * come or go only when a changed entry of `repository` or of an official tag, or a retired workflow,
 * starts or stops using it, directly or through official entries that come or go with it.
 */
function restChangesAllowed(beforeRest, afterRest, addedWorkflows, retiredWorkflows) {
  if (addedWorkflows.size + retiredWorkflows.size === 0) {
    return isDeepStrictEqual(beforeRest, afterRest);
  }
  const { workflows: beforeWf, ...beforeOther } = beforeRest;
  const { workflows: afterWf, ...afterOther } = afterRest;
  if (!isDeepStrictEqual(beforeOther, afterOther)) return false;
  if (
    beforeWf === null ||
    typeof beforeWf !== "object" ||
    afterWf === null ||
    typeof afterWf !== "object"
  ) {
    return false;
  }
  return Object.keys({ ...beforeWf, ...afterWf }).every(
    (key) =>
      isDeepStrictEqual(beforeWf[key], afterWf[key]) ||
      ((!Object.hasOwn(beforeWf, key) || retiredWorkflows.has(key)) &&
        (!Object.hasOwn(afterWf, key) || addedWorkflows.has(key))),
  );
}

function unexplainedChanges(
  before,
  after,
  { repository, history, policy, wait, root, addedWorkflows, retiredWorkflows },
) {
  const problems = [];
  if (!restChangesAllowed(before.rest, after.rest, addedWorkflows, retiredWorkflows)) {
    problems.push("lines outside dependencies changed");
  }
  const keys = new Set([...Object.keys(before.dependencies), ...Object.keys(after.dependencies)]);
  const sourcesOf = (key) => ({
    root,
    workflows: Object.entries(after.rest.workflows ?? {})
      .filter(([, keys]) => (keys ?? []).includes(key))
      .map(([file]) => file),
  });
  const gained = new Set(
    [...addedWorkflows]
      .filter((file) => retiredWorkflows.has(file))
      .flatMap((file) => after.rest.workflows?.[file] ?? [])
      .map(lockKey),
  );
  const lost = new Set(
    [...retiredWorkflows].flatMap((file) => before.rest.workflows?.[file] ?? []).map(lockKey),
  );
  for (const key of keys) {
    const old = before.dependencies[key];
    const next = after.dependencies[key];
    const explained = parseOfficial(key, policy) || ownsKey(repository, key);
    if (!old || !next || !explained || old.commit === next.commit) continue;
    const [was, is] = [old, next].map((entry) => new Set((entry.uses ?? []).map(lockKey)));
    for (const use of is) if (!was.has(use)) gained.add(use);
    for (const use of was) if (!is.has(use)) lost.add(use);
  }
  for (let grew = true; grew; ) {
    grew = false;
    for (const key of keys) {
      const old = before.dependencies[key];
      const next = after.dependencies[key];
      if (!parseOfficial(key, policy) || Boolean(old) === Boolean(next)) {
        continue;
      }
      const [reached, uses] = old ? [lost, old.uses] : [gained, next.uses];
      if (!reached.has(lockKey(key))) continue;
      for (const use of (uses ?? []).map(lockKey)) {
        if (reached.has(use)) continue;
        reached.add(use);
        grew = true;
      }
    }
  }
  const stillUsed = new Set(
    [
      ...Object.values(after.dependencies).flatMap((entry) => entry.uses ?? []),
      ...Object.values(after.rest.workflows ?? {}).flatMap((keys) => keys ?? []),
    ].map(lockKey),
  );
  const afterKeys = new Map(Object.keys(after.dependencies).map((key) => [lockKey(key), key]));
  const renamed = new Map();
  const renamedFrom = new Set();
  for (const key of keys) {
    const old = before.dependencies[key];
    const twin = afterKeys.get(lockKey(key));
    if (
      old &&
      !after.dependencies[key] &&
      twin &&
      !renamed.has(twin) &&
      !before.dependencies[twin] &&
      parseOfficial(twin, policy) &&
      after.dependencies[twin].commit === old.commit
    ) {
      renamed.set(twin, key);
      renamedFrom.add(key);
    }
  }
  for (const key of keys) {
    const old = before.dependencies[key];
    const next = after.dependencies[key];
    if (isDeepStrictEqual(old, next)) continue;
    if (!next && renamedFrom.has(key)) continue;
    if (!next && stillUsed.has(lockKey(key))) {
      problems.push(`${key}: removed while the lock still uses it`);
      continue;
    }
    const official = parseOfficial(key, policy);
    if (official) {
      const problem = officialProblem(official, old, next, {
        gained: gained.has(lockKey(key)) || renamed.has(key),
        lost: lost.has(lockKey(key)),
        wait,
        sources: sourcesOf(key),
      });
      if (problem) problems.push(`${key}: ${problem}`);
      continue;
    }
    if (!next && lost.has(lockKey(key))) continue;
    const pinned = old && next && fixesCommit(key);
    if (ownsKey(repository, key) && !pinned) {
      if (!keepsIdentity(old, next)) {
        problems.push(`${key}: more than its commit and uses changed`);
      } else if (history && !advances(history, old.commit, next.commit)) {
        problems.push(`${key}: ${old.commit} -> ${next.commit} is not an advance on main`);
      } else {
        const at = key.lastIndexOf("@");
        const entry = { repository: key.slice(0, at), ref: key.slice(at + 1) };
        const problem = usesProblem(entry, old, next, sourcesOf(key));
        if (problem) problems.push(`${key}: ${problem}`);
      }
      continue;
    }
    if ((!old || !next) && keyFixesCommit(key, old ?? next)) continue;
    problems.push(`${key}: ${old?.commit ?? "absent"} -> ${next?.commit ?? "absent"}`);
  }
  return problems;
}

function main(args) {
  let problems;
  try {
    const {
      positionals: [beforeFile, afterFile, repository, history],
      values: {
        official,
        wait,
        root,
        "added-workflow": addedWorkflow = [],
        "changed-workflow": changedWorkflow = [],
        "retired-workflow": retiredWorkflow = [],
      },
    } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        official: { type: "string" },
        wait: { type: "boolean" },
        root: { type: "string" },
        "added-workflow": { type: "string", multiple: true },
        "changed-workflow": { type: "string", multiple: true },
        "retired-workflow": { type: "string", multiple: true },
      },
    });
    problems = unexplainedChanges(readLock(beforeFile), readLock(afterFile), {
      repository,
      history,
      policy: official && readPolicy(official),
      wait,
      root,
      addedWorkflows: new Set([...addedWorkflow, ...changedWorkflow]),
      retiredWorkflows: new Set([...retiredWorkflow, ...changedWorkflow]),
    });
  } catch (error) {
    problems = [`the locks could not be compared: ${error.message}`];
  }
  process.stdout.write(problems.map((problem) => `${problem}\n`).join(""));
  return problems.length === 0 ? 0 : 1;
}

process.exitCode = main(process.argv.slice(2));
