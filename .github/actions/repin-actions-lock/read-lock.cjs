"use strict";

const fs = require("node:fs");
const path = require("node:path");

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

/** The workflow files the lock names, each directly in .github/workflows. */
function lockedWorkflows(file) {
  const names = Object.keys(readLock(file).rest.workflows ?? {});
  if (names.length === 0) throw new Error(`${file} lists no workflows`);
  const outside = names.find(
    (name) => !/^\.github\/workflows\/[^/]+\.ya?ml$/u.test(name),
  );
  if (outside !== undefined) throw new Error(`${file} names ${outside}`);
  return names;
}

if (require.main === module) {
  console.log(lockedWorkflows(process.argv[2]).join("\n"));
}

module.exports = { readLock };
