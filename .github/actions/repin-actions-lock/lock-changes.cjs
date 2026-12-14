"use strict";

const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { isDeepStrictEqual } = require("node:util");

const { parseWorkflow } = require("../../scripts/workflow-yaml.cjs");

// GitHub parses full YAML and parseWorkflow a subset; they agree on the lines gh-actions-lock writes:
// https://github.com/github/gh-actions-lock/blob/v0.5.1/internal/lockfile/state_marshal.go
const QUOTED = "'[ -&(-~]*'";
const LOCK_LINE = new RegExp(
  `^(?:#[ -~]*| *- ${QUOTED}| *[a-z_]+: (?:${QUOTED}|[1-9][0-9]{0,14})| *(?:[a-z_]+|${QUOTED}):(?: \\[\\])?)$`,
  "u",
);

function readLock(file) {
  const text = fs.readFileSync(file, "utf8");
  const odd = text
    .replace(/\n$/u, "")
    .split("\n")
    .findIndex((line) => !LOCK_LINE.test(line));
  if (odd >= 0) {
    throw new Error(
      `${path.basename(file)} line ${odd + 1} is not one gh-actions-lock writes`,
    );
  }
  const { dependencies, ...rest } = parseWorkflow(text);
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

/** Whether `to` is `from` or a later commit on the branch `history` last fetched. */
function advances(history, from, to) {
  const [old, next] = [from, to].map(
    (commit) => /^sha1-([0-9a-f]{40})$/u.exec(commit)?.[1],
  );
  if (!old || !next) return false;
  const isAncestor = (a, b) =>
    spawnSync("git", ["-C", history, "merge-base", "--is-ancestor", a, b])
      .status === 0;
  return isAncestor(old, next) && isAncestor(next, "FETCH_HEAD");
}

/**
 * Every change from lock `before` to lock `after` that advancing `repository` does not explain.
 * With `history`, a clone that last fetched the repository's main, its commit may only move forward
 * there: a commit that exists only in a fork resolves under the repository's name too.
 */
function unexplainedChanges(before, after, repository, history) {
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
      } else if (history && !advances(history, old.commit, next.commit)) {
        problems.push(
          `${key}: ${old.commit} -> ${next.commit} is not an advance on main`,
        );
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

function main([beforeFile, afterFile, repository, history]) {
  let problems;
  try {
    problems = unexplainedChanges(
      readLock(beforeFile),
      readLock(afterFile),
      repository,
      history,
    );
  } catch (error) {
    problems = [`the locks could not be compared: ${error.message}`];
  }
  for (const problem of problems) console.log(problem);
  return problems.length === 0 ? 0 : 1;
}

process.exitCode = main(process.argv.slice(2));
