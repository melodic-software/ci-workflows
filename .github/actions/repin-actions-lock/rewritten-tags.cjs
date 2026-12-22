"use strict";

const fs = require("node:fs");
const { isDeepStrictEqual } = require("node:util");

const {
  fixesCommit,
  parseOfficial,
  readPolicy,
  usesPattern,
  withHolders,
} = require("./official-tags.cjs");
const { readLock } = require("./read-lock.cjs");

/** https://github.com/github/gh-actions-lock/blob/v0.5.1/docs/troubleshooting.md#unreachable-pin */
const REWRITTEN = new Set(["unreachable-pin", "tag-commit-mismatch"]);

function isMutableOwnKey(key, repository) {
  if (!repository || !key) return false;
  const prefix = `${repository.toLowerCase()}@`;
  return key.toLowerCase().startsWith(prefix) && !fixesCommit(key);
}

/**
 * Partition failed `--verify --json` error findings into:
 * - `aside`: official entries whose locked commit is off their tag's history (held as committed),
 * - `drifted`: mutable own-repository or official entries whose transitive lock closure is
 *   incomplete (`incomplete-lockfile`), safe to drop and re-lock once all other entries verify.
 */
function classifyFindings(lockFile, findingsFile, repository, policyFile) {
  const policy = policyFile ? readPolicy(policyFile) : null;
  const { dependencies } = readLock(lockFile);
  const { findings } = JSON.parse(fs.readFileSync(findingsFile, "utf8"));
  const errors = findings.filter(({ severity }) => severity === "error");
  if (errors.length === 0) {
    throw new Error("not only official or drifted entries: no finding");
  }
  const asideSeeds = [];
  const driftedSeeds = [];
  for (const finding of errors) {
    const { category, dependency, required_by: requiredBy } = finding;
    if (
      REWRITTEN.has(category) &&
      dependencies[dependency] &&
      policy &&
      parseOfficial(dependency, policy)
    ) {
      asideSeeds.push(dependency);
      continue;
    }
    if (
      category === "incomplete-lockfile" &&
      requiredBy &&
      dependencies[requiredBy] &&
      (isMutableOwnKey(requiredBy, repository) ||
        (policy && parseOfficial(requiredBy, policy)))
    ) {
      driftedSeeds.push(requiredBy);
      continue;
    }
    throw new Error(
      `not only official entries off their tag or drifted: ${category ?? "unknown"}`,
    );
  }
  const aside =
    asideSeeds.length > 0 ? withHolders(asideSeeds, dependencies) : [];
  const asideSet = new Set(aside);
  const drifted =
    driftedSeeds.length > 0
      ? withHolders(driftedSeeds, dependencies).filter(
          (key) => !asideSet.has(key),
        )
      : [];
  return { aside, drifted };
}

function writeKeySet(file, keys) {
  fs.writeFileSync(
    file,
    keys.length > 0 ? `${[usesPattern(keys), ...keys].join("\n")}\n` : "",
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
if (command === "classify") {
  const [lockFile, findingsFile, repository, policyFile, asideOut, driftedOut] =
    files;
  const { aside, drifted } = classifyFindings(
    lockFile,
    findingsFile,
    repository,
    policyFile,
  );
  writeKeySet(asideOut, aside);
  writeKeySet(driftedOut, drifted);
} else if (command === "find") {
  const [lockFile, policyFile, findingsFile] = files;
  const { aside, drifted } = classifyFindings(
    lockFile,
    findingsFile,
    "",
    policyFile,
  );
  if (drifted.length > 0 || aside.length === 0) {
    throw new Error("not only official entries off their tag");
  }
  console.log([usesPattern(aside), ...aside].join("\n"));
} else {
  const [committedFile, advancedFile, asideFile, waitingFile] = files;
  const lines = (file) =>
    fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
  const aside = lines(asideFile).slice(1);
  process.stdout.write(
    restoreEntries(committedFile, advancedFile, aside, lines(waitingFile)),
  );
}
