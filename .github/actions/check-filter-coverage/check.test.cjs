"use strict";

const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { makeTemporaryDirectory } = require("../../scripts/temporary-directories.cjs");

const CHECK = path.join(__dirname, "check.cjs");
const WORKFLOW = ".github/workflows/pr-require-checks.yml";

const FILTERS = `code:
  .github/**
  # a comment
  src/**
  docs/adr/**
  *.json
manifests:
  package.json
`;

const indent = (text, width) => text.replace(/^(?=.)/gmu, " ".repeat(width));

const reusableCall = (filters, job = "pr-run-checks") => `  ${job}:
    uses: melodic-software/ci-workflows/.github/workflows/run-checks.yml@main
    with:
      filters: |
${indent(filters, 8)}`;

const detectStep = (filters) => `  detect-changes:
    runs-on: ubuntu-slim
    steps:
      - uses: actions/checkout@v7
      - uses: melodic-software/ci-workflows/.github/actions/detect-changes@main
        with:
          filters: |
${indent(filters, 12)}`;

const detectAction = "melodic-software/ci-workflows/.github/actions/detect-changes@main";

const filterStep = (filters) => `- uses: ${detectAction}
  with:
    filters: |
${indent(filters, 6)}`;

const parallelGroup = (...steps) => `- parallel:
${indent(steps.join(""), 4)}`;

const stepsJob = (...steps) => `  detect-changes:
    runs-on: ubuntu-slim
    steps:
${indent(steps.join(""), 6)}`;

const callerWorkflow = (...jobs) => `name: PR\n\njobs:\n${jobs.join("\n")}`;

function repository(files, workflow = callerWorkflow(reusableCall(FILTERS))) {
  const root = makeTemporaryDirectory("filter-coverage-test-");
  const git = (...args) => execFileSync("git", args, { cwd: root });
  for (const file of files) {
    fs.mkdirSync(path.join(root, path.dirname(file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), "");
  }
  if (workflow !== null) {
    fs.mkdirSync(path.join(root, path.dirname(WORKFLOW)), { recursive: true });
    fs.writeFileSync(path.join(root, WORKFLOW), workflow);
  }
  git("init", "-q");
  git("add", "-A");
  git(
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    "t",
  );
  return root;
}

function check(cwd, inputs = {}) {
  const { documentation = "", group = "code", workflow = WORKFLOW } = inputs;
  const run = spawnSync(process.execPath, [CHECK], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      INPUT_WORKFLOW: workflow,
      INPUT_GROUP: group,
      "INPUT_DOCUMENTATION-ROOTS": documentation,
    },
  });
  assert.equal(run.stderr, "");
  return { status: run.status, output: run.stdout };
}

const assertFails = ({ status, output }, expected) => {
  assert.equal(status, 1, output);
  assert.match(output, expected);
  assert.match(output, /Fix: .*Not a fix: /u);
};

test("a group covers by directory and by root glob", () => {
  const filters = FILTERS.replace("manifests:", "  [Mm]akefile\nmanifests:");
  const root = repository(
    ["src/a.js", "biome.json", "Makefile"],
    callerWorkflow(reusableCall(filters)),
  );
  const { status, output } = check(root);
  assert.equal(status, 0, output);
  assert.match(output, /except these documentation roots: none\./u);
});

test("a pattern that leaves out files of a directory does not cover it", () => {
  const files = ["src/a.js", "tools/README.md", "tools/deep/run.sh"];
  const partialPatterns = [
    "tools/README.md",
    "tools/deep/**",
    "tools/*/**",
    "tools/*-*",
    "tools/[0-9a-f]*",
    "tools/[!z]*",
    "**/*.sh",
  ];
  for (const partial of partialPatterns) {
    const filters = FILTERS.replace("manifests:", `  ${partial}\nmanifests:`);
    const root = repository(files, callerWorkflow(reusableCall(filters)));
    assertFails(check(root), /does not cover all of tools\/\*\*,/u);
  }
});

test("a documentation root may keep a pattern below it in the group", () => {
  const root = repository(["src/a.js", "docs/adr/1.md", "docs/guide.md"]);
  assertFails(check(root), /does not cover all of docs\/\*\*,/u);
  assert.equal(check(root, { documentation: "docs" }).status, 0);
});

test("every uncovered path is named with the pattern that covers it", () => {
  const root = repository(["src/a.js", "tools/deep/run.sh", "Makefile"]);
  const result = check(root);
  assertFails(result, /does not cover all of Makefile, tools\/\*\*,/u);
  assert.match(
    result.output,
    /^::error file=\.github\/workflows\/pr-require-checks\.yml::check-filter-coverage: job `pr-run-checks`: /u,
  );
});

test("adding the named patterns to the group clears the failure", () => {
  const files = ["src/a.js", "tools/deep/run.sh", "Makefile"];
  const filters = FILTERS.replace("manifests:", "  tools/**\n  Makefile\nmanifests:");
  const root = repository(files, callerWorkflow(reusableCall(filters)));
  assert.equal(check(root).status, 0);
});

test("documentation roots pass by name and by glob, and only as listed", () => {
  const root = repository(["src/a.js", "README.md", "GUIDE.md", "runbooks/a"]);
  const documentation = "*.md\n  runbooks  \n\n";
  const passed = check(root, { documentation });
  assert.equal(passed.status, 0, passed.output);
  assert.match(
    passed.output,
    /except these documentation roots: GUIDE\.md, README\.md, runbooks\./u,
  );
  assertFails(
    check(root, { documentation: "README.md\nrunbooks" }),
    /does not cover all of GUIDE\.md,/u,
  );
});

test("a documentation root made only of wildcards is rejected", () => {
  const root = repository(["src/a.js", "tools/run.sh"]);
  for (const blanket of ["*", ".*", "**", "**/*"]) {
    assertFails(
      check(root, { documentation: `README.md\n${blanket}` }),
      /`documentation-roots` lists [*./]+, which exempts paths without naming them/u,
    );
  }
});

test("a pattern of another group does not cover", () => {
  const root = repository(["src/a.js"]);
  assertFails(
    check(root, { group: "manifests" }),
    /`manifests` filter group does not cover all of \.github\/\*\*, src\/\*\*,/u,
  );
});

test("a detect-changes step declares groups too, and each declaration is checked", () => {
  const files = ["src/a.js", "tools/run.sh"];
  const wide = FILTERS.replace("manifests:", "  tools/**\nmanifests:");
  const covered = repository(files, callerWorkflow(detectStep(wide)));
  assert.equal(check(covered).status, 0);
  const uncovered = repository(files, callerWorkflow(detectStep(wide), reusableCall(FILTERS)));
  assertFails(check(uncovered), /job `pr-run-checks`: .* does not cover all of tools\/\*\*,/u);
});

test("a filter step in a parallel group declares groups", () => {
  const files = ["src/a.js", "tools/run.sh"];
  const wide = FILTERS.replace("manifests:", "  tools/**\nmanifests:");
  const grouped = (filters) =>
    callerWorkflow(stepsJob(parallelGroup("- run: 'true'\n", filterStep(filters))));
  const covered = check(repository(files, grouped(wide)));
  assert.equal(covered.status, 0, covered.output);
  assertFails(
    check(repository(files, grouped(FILTERS))),
    /job `detect-changes`: .* does not cover all of tools\/\*\*,/u,
  );
});

test("a parallel group between normal steps is checked like them", () => {
  const files = ["src/a.js", "tools/run.sh"];
  const wide = FILTERS.replace("manifests:", "  tools/**\nmanifests:");
  const between = (filters) =>
    callerWorkflow(
      stepsJob(filterStep(wide), parallelGroup(filterStep(filters)), filterStep(wide)),
    );
  assert.equal(check(repository(files, between(wide))).status, 0);
  assertFails(
    check(repository(files, between(FILTERS))),
    /job `detect-changes`: .* does not cover all of tools\/\*\*,/u,
  );
});

test("a missing group fails", () => {
  const root = repository(["src/a.js"]);
  assertFails(check(root, { group: "docs" }), /no job passes a `docs` group in its `filters`/u);
});

test("a group without patterns or with a rejected pattern fails", () => {
  const empty = "code:\nmanifests:\n  package.json\n";
  assertFails(
    check(repository(["src/a.js"], callerWorkflow(reusableCall(empty)))),
    /cannot evaluate the `code` group: .*no usable patterns/u,
  );
  const negated = "code:\n  !src/**\n";
  assertFails(
    check(repository(["src/a.js"], callerWorkflow(reusableCall(negated)))),
    /cannot evaluate the `code` group: .*'!' negation/u,
  );
});

test("a missing or malformed workflow fails", () => {
  assertFails(check(repository(["src/a.js"], null)), /cannot read this workflow: ENOENT/u);
  assertFails(
    check(repository(["src/a.js"], "jobs:\n\ttab: 1\n")),
    /cannot read this workflow: line 2: tab indentation/u,
  );
});

test("a directory without a commit fails and asks for a checkout", () => {
  const root = makeTemporaryDirectory("filter-coverage-test-");
  assertFails(check(root), /Fix: run actions\/checkout before this step/u);
});
