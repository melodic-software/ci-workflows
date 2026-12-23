"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const repositoryRoot = path.join(__dirname, "..", "..");
const absolute = (file) => path.join(repositoryRoot, file);
const readWorkflow = (file) =>
  parseWorkflow(fs.readFileSync(absolute(file), "utf8"));

const gate = ".github/workflows/pr-require-checks.yml";
const filters = readWorkflow(gate).jobs["detect-changes"].steps.find(
  ({ id }) => id === "detect",
).with.filters;

const gatedSteps = {
  go: {
    workflow: ".github/workflows/pr-run-checks-go.yml",
    isGated: () => true,
  },
  dotnet: {
    workflow: ".github/workflows/_pr-test-contracts.yml",
    isGated: (step) => String(step.if).includes("',dotnet,'"),
  },
};

const trackedFiles = (directory) =>
  execFileSync("git", ["-C", repositoryRoot, "ls-files", "-z", directory], {
    encoding: "utf8",
  })
    .split("\0")
    .filter(Boolean);

function referencedFiles(file) {
  const text = fs.readFileSync(absolute(file), "utf8");
  const actions = [...text.matchAll(/\$\/(\.github\/actions\/[\w/-]+)/gu)].map(
    ([, action]) => action,
  );
  const relatives = [...text.matchAll(/(?:\.\.\/)+[\w./-]*\w/gu)].map(
    ([relative]) => path.join(path.dirname(file), relative),
  );
  return [...actions, ...relatives]
    .filter((target) => fs.existsSync(absolute(target)))
    .flatMap(trackedFiles);
}

function filesBehind({ workflow, isGated }) {
  const files = new Set(
    Object.values(readWorkflow(workflow).jobs)
      .flatMap(({ steps }) => steps)
      .flatMap((step) => step.parallel ?? [step])
      .filter((step) => step.uses?.startsWith("$/") && isGated(step))
      .flatMap(({ uses }) => trackedFiles(uses.slice(2))),
  );
  for (const file of files) {
    for (const referenced of referencedFiles(file)) files.add(referenced);
  }
  return [gate, workflow, ...files];
}

function startsGroup(group, changedFile) {
  const patterns = filters
    .split(/^(?=\S)/mu)
    .find((block) => block.startsWith(`${group}:`));
  assert.ok(patterns, `${gate} has no ${group} filter group`);
  const directory = makeTemporaryDirectory("filter-group-files-");
  const list = path.join(directory, "files");
  const output = path.join(directory, "output");
  fs.writeFileSync(list, `${changedFile}\n`);
  execFileSync("bash", [absolute(".github/actions/detect-changes/match.sh")], {
    env: {
      PATH: process.env.PATH,
      EVENT_NAME: "pull_request",
      FILTERS: patterns,
      FILES_LIST_PATH: list,
      GITHUB_OUTPUT: output,
    },
  });
  const results = /^results=(.*)$/mu.exec(fs.readFileSync(output, "utf8"));
  return JSON.parse(results[1])[group] === "true";
}

for (const [group, gated] of Object.entries(gatedSteps)) {
  test(`the ${group} filter group names every file its steps run`, () => {
    const files = filesBehind(gated);
    assert.ok(files.length > 2, `no gated step in ${gated.workflow}`);
    assert.deepEqual(
      files.filter((file) => !startsGroup(group, file)),
      [],
      `A change to these files would skip the ${group} steps that use them. Fix: add their folder to the \`${group}\` group under \`filters\` in ${gate}. Not a fix: leaving a file out of this test.`,
    );
  });

  test(`the ${group} filter group ignores a change its steps do not read`, () => {
    for (const file of [
      "docs/automation-policy.md",
      ".github/actions/typos/run.sh",
    ]) {
      assert.equal(startsGroup(group, file), false, file);
    }
  });
}
