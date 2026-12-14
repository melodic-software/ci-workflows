"use strict";

const fs = require("node:fs");
const { isDeepStrictEqual } = require("node:util");

const { parseWorkflow } = require("../../scripts/workflow-yaml.cjs");

function readLock(file) {
  const { dependencies, ...rest } = parseWorkflow(
    fs.readFileSync(file, "utf8"),
  );
  if (dependencies === null || typeof dependencies !== "object") {
    throw new Error(`${file} has no dependencies mapping`);
  }
  return { dependencies, rest };
}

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

/** Every change from lock `before` to lock `after` that advancing `repository` does not explain. */
function unexplainedChanges(before, after, repository) {
  const problems = [];
  if (!isDeepStrictEqual(before.rest, after.rest)) {
    problems.push("lines outside dependencies changed");
  }
  const own = `${repository.toLowerCase()}@`;
  const keys = new Set([
    ...Object.keys(before.dependencies),
    ...Object.keys(after.dependencies),
  ]);
  for (const key of keys) {
    const old = before.dependencies[key];
    const next = after.dependencies[key];
    if (isDeepStrictEqual(old, next)) continue;
    if (key.toLowerCase().startsWith(own)) {
      if (!keepsIdentity(old, next)) {
        problems.push(`${key}: more than its commit and uses changed`);
      }
      continue;
    }
    if ((!old || !next) && keyFixesCommit(key, old ?? next)) continue;
    problems.push(
      `${key}: ${old?.commit ?? "absent"} -> ${next?.commit ?? "absent"}`,
    );
  }
  return problems;
}

function main([beforeFile, afterFile, repository]) {
  let problems;
  try {
    problems = unexplainedChanges(
      readLock(beforeFile),
      readLock(afterFile),
      repository,
    );
  } catch (error) {
    problems = [`the locks could not be compared: ${error.message}`];
  }
  for (const problem of problems) console.log(problem);
  return problems.length === 0 ? 0 : 1;
}

process.exitCode = main(process.argv.slice(2));
