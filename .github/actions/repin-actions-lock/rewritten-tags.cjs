"use strict";

const fs = require("node:fs");
const { isDeepStrictEqual } = require("node:util");

const {
  parseOfficial,
  readPolicy,
  usesPattern,
  withHolders,
} = require("./official-tags.cjs");
const { readLock } = require("./read-lock.cjs");

/** https://github.com/github/gh-actions-lock/blob/v0.5.1/docs/troubleshooting.md#unreachable-pin */
const REWRITTEN = new Set(["unreachable-pin", "tag-commit-mismatch"]);

/** The official entries a failed `--verify --json` finds off their tag's history, and their users. */
function rewrittenEntries(lockFile, policyFile, findingsFile) {
  const policy = readPolicy(policyFile);
  const { dependencies } = readLock(lockFile);
  const { findings } = JSON.parse(fs.readFileSync(findingsFile, "utf8"));
  const errors = findings.filter(({ severity }) => severity === "error");
  const other = errors.find(
    ({ category, dependency }) =>
      !REWRITTEN.has(category) ||
      !dependencies[dependency] ||
      !parseOfficial(dependency, policy),
  );
  if (errors.length === 0 || other) {
    throw new Error(
      `not only official entries off their tag: ${other?.category ?? "no finding"}`,
    );
  }
  return withHolders(
    errors.map(({ dependency }) => dependency),
    dependencies,
  );
}

function blocks(file) {
  const text = fs.readFileSync(file, "utf8");
  const [head, body = ""] = text.split(/(?<=^dependencies:[^\n]*\n)/mu);
  const entries = body
    .split(/^(?= {4}')/mu)
    .filter(Boolean)
    .map((block) => [/'([^']+)'/u.exec(block)[1], block]);
  return { head, entries: new Map(entries) };
}

function keysByWorkflow({ rest }, kept = []) {
  return Object.fromEntries(
    Object.entries(rest.workflows).map(([name, keys]) => [
      name,
      (keys ?? []).filter((key) => !kept.includes(key)),
    ]),
  );
}

/**
 * Lock `advancedFile` with the entries set `aside`, and the `waiting` entries it still holds, as
 * `committedFile` has them, adding what those use.
 */
function restoreEntries(committedFile, advancedFile, aside, waiting) {
  const committed = readLock(committedFile);
  const advanced = readLock(advancedFile);
  if (
    !isDeepStrictEqual(
      keysByWorkflow(committed, aside),
      keysByWorkflow(advanced),
    )
  ) {
    throw new Error("the workflows changed by more than the kept entries");
  }
  const { head, entries: old } = blocks(committedFile);
  const { entries } = blocks(advancedFile);
  const kept = [...aside, ...waiting.filter((key) => entries.has(key))];
  for (const key of kept) entries.set(key, old.get(key));
  const needed = new Set(kept);
  for (const key of needed) {
    for (const use of committed.dependencies[key].uses ?? []) needed.add(use);
    if (!entries.has(key)) entries.set(key, old.get(key));
  }
  const sorted = [...entries.keys()].sort().map((key) => entries.get(key));
  return head + sorted.join("");
}

const [command, ...files] = process.argv.slice(2);
if (command === "find") {
  const keys = rewrittenEntries(...files);
  console.log([usesPattern(keys), ...keys].join("\n"));
} else {
  const [committedFile, advancedFile, asideFile, waitingFile] = files;
  const lines = (file) =>
    fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
  const aside = lines(asideFile).slice(1);
  process.stdout.write(
    restoreEntries(committedFile, advancedFile, aside, lines(waitingFile)),
  );
}
