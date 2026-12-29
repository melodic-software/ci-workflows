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

function advances(history, from, to) {
  const [old, next] = [from, to].map(commitOf);
  if (!old || !next) return false;
  const isAncestor = (a, b) =>
    spawnSync("git", ["-C", history, "merge-base", "--is-ancestor", a, b]).status === 0;
  return isAncestor(old, next) && isAncestor(next, "FETCH_HEAD");
}

function moveProblem(official, old, next, sources) {
  return (
    identityProblem(official, next) ??
    (old && ancestryProblem(official, old.commit, next.commit)) ??
    usesProblem(official, old, next, sources)
  );
}

function presenceProblem(old, next, { gained, lost }) {
  if (!next) return lost ? null : "removed while no changed entry stopped using it";
  if (!old) return gained ? null : "added while no changed entry started using it";
  if (old.commit === next.commit) return "changed without moving";
  return keepsIdentity(old, next) ? null : "more than its commit and uses changed";
}

function officialProblem(official, old, next, { gained, lost, wait, sources }) {
  const presence = presenceProblem(old, next, { gained, lost });
  if (presence || !next) return presence;
  const target = tagTarget(official);
  if (!target || next.commit !== `sha1-${target}`) {
    return `${old?.commit ?? "absent"} -> ${next.commit} is not the commit its tag points to`;
  }
  const moved = moveProblem(official, old, next, sources);
  if (moved) return moved;
  const hold = wait && holdOf(official);
  return hold ? (hold.wait ?? hold.stuck) : null;
}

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

const isOwnOrOfficial = (key, { repository, policy }) =>
  Boolean(parseOfficial(key, policy) || ownsKey(repository, key));

const usesOfWorkflows = (lock, files) =>
  files.flatMap((file) => lock.rest.workflows?.[file] ?? []).map(lockKey);

function addMissing(target, source, known) {
  for (const use of source) if (!known.has(use)) target.add(use);
}

function changedUses(before, after, keys, scope) {
  const { addedWorkflows, retiredWorkflows } = scope;
  const gained = new Set(
    usesOfWorkflows(
      after,
      [...addedWorkflows].filter((file) => retiredWorkflows.has(file)),
    ),
  );
  const lost = new Set(usesOfWorkflows(before, [...retiredWorkflows]));
  for (const key of keys) {
    const old = before.dependencies[key];
    const next = after.dependencies[key];
    if (!old || !next || !isOwnOrOfficial(key, scope) || old.commit === next.commit) continue;
    const [was, is] = [old, next].map((entry) => new Set((entry.uses ?? []).map(lockKey)));
    addMissing(gained, is, was);
    addMissing(lost, was, is);
  }
  return { gained, lost };
}

function reachUses(reached, entries) {
  for (let size = -1; size !== reached.size; ) {
    size = reached.size;
    for (const [key, { uses }] of entries) {
      if (reached.has(lockKey(key))) addMissing(reached, (uses ?? []).map(lockKey), reached);
    }
  }
}

function spreadUses(before, after, { gained, lost }, policy) {
  const officialOnlyIn = (lock, other) =>
    Object.entries(lock.dependencies).filter(
      ([key, entry]) => entry && !other.dependencies[key] && parseOfficial(key, policy),
    );
  reachUses(lost, officialOnlyIn(before, after));
  reachUses(gained, officialOnlyIn(after, before));
}

function findRenames(before, after, policy) {
  const afterKeys = new Map(Object.keys(after.dependencies).map((key) => [lockKey(key), key]));
  const renamed = new Map();
  for (const [key, old] of Object.entries(before.dependencies)) {
    const twin = afterKeys.get(lockKey(key));
    if (
      old &&
      twin &&
      !after.dependencies[key] &&
      !renamed.has(twin) &&
      !before.dependencies[twin] &&
      parseOfficial(twin, policy) &&
      after.dependencies[twin].commit === old.commit
    ) {
      renamed.set(twin, key);
    }
  }
  return renamed;
}

function ownProblem(key, old, next, history, sources) {
  if (!keepsIdentity(old, next)) return "more than its commit and uses changed";
  if (history && !advances(history, old.commit, next.commit)) {
    return `${old.commit} -> ${next.commit} is not an advance on main`;
  }
  const at = key.lastIndexOf("@");
  return usesProblem({ repository: key.slice(0, at), ref: key.slice(at + 1) }, old, next, sources);
}

function thirdPartyProblem(key, old, next) {
  if ((!old || !next) && keyFixesCommit(key, old ?? next)) return null;
  return `${old?.commit ?? "absent"} -> ${next?.commit ?? "absent"}`;
}

function unexplainedChanges(before, after, scope) {
  const { repository, history, policy, wait, root, addedWorkflows, retiredWorkflows } = scope;
  const keys = new Set([...Object.keys(before.dependencies), ...Object.keys(after.dependencies)]);
  const { gained, lost } = changedUses(before, after, keys, scope);
  spreadUses(before, after, { gained, lost }, policy);
  const afterWorkflows = Object.entries(after.rest.workflows ?? {});
  const stillUsed = new Set(
    [
      ...Object.values(after.dependencies).flatMap((entry) => entry.uses ?? []),
      ...afterWorkflows.flatMap(([, used]) => used ?? []),
    ].map(lockKey),
  );
  const renamed = findRenames(before, after, policy);
  const renamedFrom = new Set(renamed.values());
  const sourcesOf = (key) => ({
    root,
    workflows: afterWorkflows
      .filter(([, used]) => (used ?? []).includes(key))
      .map(([file]) => file),
  });

  const entryProblem = (key, old, next) => {
    const official = parseOfficial(key, policy);
    if (official) {
      return officialProblem(official, old, next, {
        gained: gained.has(lockKey(key)) || renamed.has(key),
        lost: lost.has(lockKey(key)),
        wait,
        sources: sourcesOf(key),
      });
    }
    if (!next && lost.has(lockKey(key))) return null;
    const pinned = old && next && fixesCommit(key);
    return ownsKey(repository, key) && !pinned
      ? ownProblem(key, old, next, history, sourcesOf(key))
      : thirdPartyProblem(key, old, next);
  };
  const problemOf = (key) => {
    const old = before.dependencies[key];
    const next = after.dependencies[key];
    if (isDeepStrictEqual(old, next)) return null;
    if (!next && renamedFrom.has(key)) return null;
    if (!next && stillUsed.has(lockKey(key))) return "removed while the lock still uses it";
    return entryProblem(key, old, next);
  };
  const problems = [...keys].flatMap((key) => {
    const problem = problemOf(key);
    return problem ? [`${key}: ${problem}`] : [];
  });
  return restChangesAllowed(before.rest, after.rest, addedWorkflows, retiredWorkflows)
    ? problems
    : ["lines outside dependencies changed", ...problems];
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
