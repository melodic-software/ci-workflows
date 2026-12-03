"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const {
  checkHostedRunners,
  hostedLabel,
} = require("./check-hosted-runners.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.join(__dirname, "..", "..");
const SCRIPT = path.join(__dirname, "check-hosted-runners.cjs");
const MANAGED = "melodic-ubuntu-24.04-x64";

function makeRepository(files) {
  const root = makeTemporaryDirectory("check-hosted-runners-");
  for (const [relativePath, content] of Object.entries(files)) {
    const target = path.join(root, relativePath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, "utf8");
  }
  return root;
}

function workflow(jobs, on = "pull_request:") {
  const body = Array.isArray(jobs) ? `${jobs.join("\n")}\n` : jobs;
  return `name: CI\non:\n  ${on}\njobs:\n${body}`;
}

function messages(root, selfRoot = makeRepository({})) {
  return checkHostedRunners({ root, selfRoot }).findings.map(
    (finding) => finding.message,
  );
}

test("every label the GitHub-hosted runner reference lists is hosted; self-hosted and managed targets are not", () => {
  for (const label of [
    "ubuntu-latest",
    "ubuntu-slim",
    "ubuntu-24.04-arm",
    "windows-2025-vs2026",
    "windows-11-arm",
    "macos-26-intel",
    "macos-latest-xlarge",
    "xcode-27",
  ]) {
    assert.equal(
      hostedLabel([label]),
      label,
      `${label} is a GitHub-hosted label`,
    );
  }
  assert.equal(
    hostedLabel([MANAGED]),
    null,
    "the governed fleet label is self-hosted",
  );
  assert.equal(
    hostedLabel(["self-hosted", "ubuntu-24.04"]),
    null,
    "a self-hosted label set never reaches a hosted runner",
  );
  assert.equal(
    hostedLabel(null),
    null,
    "a runner group with no labels is not a hosted label",
  );
});

test("a private repository's job on a hosted label fails at the job line with the exception key", () => {
  const root = makeRepository({
    ".github/workflows/ci.yml": workflow(
      `  fleet:\n    runs-on: ${MANAGED}\n    steps: []\n  build:\n    runs-on: ubuntu-24.04\n    steps: []\n`,
    ),
  });
  const { findings } = checkHostedRunners({
    root,
    selfRoot: makeRepository({}),
  });
  assert.equal(findings.length, 1, "only the hosted job is a finding");
  assert.equal(findings[0].file, ".github/workflows/ci.yml");
  assert.equal(findings[0].line, 8, "line 8 holds the 'build:' job key");
  assert.match(
    findings[0].message,
    /^job 'build' runs on GitHub-hosted runner 'ubuntu-24\.04'/u,
  );
  assert.match(
    findings[0].message,
    /'\.github\/workflows\/ci\.yml#build' in \.github\/runner-policy\.json/u,
  );
});

test("runs-on lists, group objects, matrices and inputs resolve to the labels they select", () => {
  const root = makeRepository({
    ".github/workflows/ci.yml": workflow(
      [
        "  list-hosted:\n    runs-on: [ubuntu-latest]\n    steps: []",
        "  list-self-hosted:\n    runs-on: [self-hosted, ubuntu-24.04]\n    steps: []",
        "  group-only:\n    runs-on:\n      group: fleet\n    steps: []",
        "  group-labels:\n    runs-on:\n      group: fleet\n      labels: [windows-2025]\n    steps: []",
        `  matrix:\n    strategy:\n      matrix:\n        os: [${MANAGED}]\n        include:\n          - os: macos-15\n    runs-on: \${{ matrix.os }}\n    steps: []`,
        `  dispatch:\n    runs-on: \${{ inputs.runner }}\n    steps: []`,
        `  variable:\n    runs-on: \${{ vars.RUNNER }}\n    steps: []`,
      ],
      `workflow_dispatch:\n    inputs:\n      runner:\n        type: choice\n        default: ${MANAGED}\n        options: [${MANAGED}, ubuntu-22.04]`,
    ),
  });
  assert.deepEqual(
    messages(root).map((message) => message.split(". A private")[0]),
    [
      "job 'list-hosted' runs on GitHub-hosted runner 'ubuntu-latest'",
      "job 'group-labels' runs on GitHub-hosted runner 'windows-2025'",
      "job 'matrix' runs on GitHub-hosted runner 'macos-15'",
      "job 'dispatch' runs on GitHub-hosted runner 'ubuntu-22.04'",
      `job 'variable' runs-on '\${{ vars.RUNNER }}' cannot be resolved offline, so it cannot be shown to avoid GitHub-hosted runners`,
    ],
  );
});

test("a local reusable workflow is audited through each caller with the inputs it passes", () => {
  const callee = `name: Build\non:\n  workflow_call:\n    inputs:\n      runner:\n        type: string\n        default: ubuntu-24.04\njobs:\n  build:\n    runs-on: \${{ inputs.runner }}\n    steps: []\n`;
  const root = makeRepository({
    ".github/workflows/build.yml": callee,
    ".github/workflows/ci.yml": workflow(
      `  passes-fleet:\n    uses: ./.github/workflows/build.yml\n    with:\n      runner: ${MANAGED}\n  omits-runner:\n    uses: ./.github/workflows/build.yml\n`,
    ),
  });
  assert.deepEqual(
    messages(root).map((message) => message.split(". A private")[0]),
    [
      "job 'omits-runner' ./.github/workflows/build.yml job 'build': runs on GitHub-hosted runner 'ubuntu-24.04'",
    ],
  );
});

test("a ci-workflows reusable is read from this repository; another repository's is checked only by its runner input", () => {
  const selfRoot = makeRepository({
    ".github/workflows/pr-audit-workflows.yml": `name: PR Audit Workflows\non:\n  workflow_call:\n    inputs:\n      runner:\n        type: string\n        default: ubuntu-24.04\njobs:\n  zizmor:\n    runs-on: \${{ inputs.runner }}\n    steps: []\n`,
  });
  const audit =
    "melodic-software/ci-workflows/.github/workflows/pr-audit-workflows.yml@main";
  const other = "someone/else/.github/workflows/build.yml@main";
  const root = makeRepository({
    ".github/workflows/ci.yml": workflow([
      `  audit-fleet:\n    uses: ${audit}\n    with:\n      runner: ${MANAGED}`,
      `  audit-default:\n    uses: ${audit}`,
      `  other-hosted:\n    uses: ${other}\n    with:\n      runner: ubuntu-24.04`,
      `  other-default:\n    uses: ${other}`,
    ]),
  });
  assert.deepEqual(
    messages(root, selfRoot).map((message) => message.split(". A private")[0]),
    [
      `job 'audit-default' ${audit} job 'zizmor': runs on GitHub-hosted runner 'ubuntu-24.04'`,
      `job 'other-hosted' passes GitHub-hosted runner 'ubuntu-24.04' to ${other}`,
    ],
  );
});

test("a runner-policy exception exempts its job, and an unreadable policy file fails closed", () => {
  const files = {
    ".github/workflows/ci.yml": workflow(
      "  docker:\n    runs-on: ubuntu-24.04\n    steps: []\n  other:\n    runs-on: ubuntu-24.04\n    steps: []\n",
    ),
  };
  const exempt = makeRepository({
    ...files,
    ".github/runner-policy.json": JSON.stringify({
      exceptions: {
        ".github/workflows/ci.yml#docker": {
          reason: "docker-socket",
          justification: "x",
        },
      },
    }),
  });
  assert.deepEqual(
    messages(exempt).map((message) => message.split(" runs on")[0]),
    ["job 'other'"],
  );

  const broken = makeRepository({
    ...files,
    ".github/runner-policy.json": "{",
  });
  const [finding] = checkHostedRunners({
    root: broken,
    selfRoot: exempt,
  }).findings;
  assert.equal(finding.file, ".github/runner-policy.json");
  assert.match(finding.message, /could not be read/u);
});

test("the CLI skips a public repository, fails a private one, and refuses an unknown visibility", () => {
  const root = makeRepository({
    ".github/workflows/ci.yml": workflow(
      "  build:\n    runs-on: ubuntu-24.04\n    steps: []\n",
    ),
  });
  const run = (visibility) =>
    spawnSync(process.execPath, [SCRIPT], {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        INPUT_ROOT: root,
        INPUT_VISIBILITY: visibility,
      },
    });

  assert.equal(
    run("public").status,
    0,
    "public repositories get free hosted minutes",
  );
  for (const visibility of ["private", "internal"]) {
    const result = run(visibility);
    assert.equal(result.status, 1, `${visibility} repositories are enforced`);
    assert.match(
      result.stdout,
      /^::error file=\.github\/workflows\/ci\.yml,line=5,title=private-hosted-runner::job 'build'/mu,
    );
  }
  assert.equal(run("").status, 2, "a missing visibility fails closed");
});

test("pr-audit-workflows runs the check after checkout, fed the event's visibility", () => {
  const audit = parseWorkflow(
    fs.readFileSync(
      path.join(REPO_ROOT, ".github/workflows/pr-audit-workflows.yml"),
      "utf8",
    ),
  );
  const step = audit.jobs.zizmor.steps.find(
    (entry) => entry.uses === "$/.github/actions/check-hosted-runners",
  );
  assert.ok(step, "the zizmor job runs the check-hosted-runners action");
  assert.match(step.if, /steps\.checkout\.outcome == 'success'/u);
  const action = parseWorkflow(
    fs.readFileSync(
      path.join(REPO_ROOT, ".github/actions/check-hosted-runners/action.yml"),
      "utf8",
    ),
  );
  assert.equal(
    action.inputs.visibility.default,
    `\${{ github.event.repository.visibility }}`,
  );
});
