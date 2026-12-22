"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const {
  checkHostedRunners,
  hostedLabel,
  main,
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

function strip(list) {
  return list.map((message) => message.split(". A private")[0]);
}

test("an input with no default or options, and an unresolved runner passed to another repository, fail closed", () => {
  const other = "someone/else/.github/workflows/build.yml@main";
  const root = makeRepository({
    ".github/workflows/ci.yml": workflow(
      [
        `  typed:\n    runs-on: \${{ inputs.runner }}\n    steps: []`,
        `  variable:\n    uses: ${other}\n    with:\n      runner: \${{ vars.RUNNER }}`,
        `  matrix:\n    strategy:\n      matrix:\n        os: [ubuntu-latest]\n    uses: ${other}\n    with:\n      runner: \${{ matrix.os }}`,
      ],
      "workflow_dispatch:\n    inputs:\n      runner:\n        type: string\n        required: true",
    ),
  });
  assert.deepEqual(strip(messages(root)), [
    `job 'typed' runs-on '\${{ inputs.runner }}' cannot be resolved offline, so it cannot be shown to avoid GitHub-hosted runners`,
    `job 'variable' passes ${other} runner '\${{ vars.RUNNER }}' cannot be resolved offline, so it cannot be shown to avoid GitHub-hosted runners`,
    `job 'matrix' passes GitHub-hosted runner 'ubuntu-latest' to ${other}`,
  ]);
});

test("matrix exclude removes a combination before its runner is checked", () => {
  const root = makeRepository({
    ".github/workflows/ci.yml": workflow([
      `  build:\n    strategy:\n      matrix:\n        os: [ubuntu-latest, ${MANAGED}]\n        node: [22, 24]\n        exclude:\n          - os: ubuntu-latest\n    runs-on: \${{ matrix.os }}\n    steps: []`,
      `  partial:\n    strategy:\n      matrix:\n        os: [ubuntu-latest, ${MANAGED}]\n        node: [22, 24]\n        exclude:\n          - os: ubuntu-latest\n            node: 22\n    runs-on: \${{ matrix.os }}\n    steps: []`,
    ]),
  });
  assert.deepEqual(strip(messages(root)), [
    "job 'partial' runs on GitHub-hosted runner 'ubuntu-latest'",
  ]);
});

test("an unresolved expression inside a runs-on list or labels object fails closed", () => {
  const root = makeRepository({
    ".github/workflows/ci.yml": workflow([
      `  list:\n    strategy:\n      matrix:\n        os: ["\${{ vars.RUNNER }}"]\n    runs-on: ["\${{ matrix.os }}"]\n    steps: []`,
      `  labels:\n    runs-on:\n      group: fleet\n      labels: ["\${{ vars.RUNNER }}"]\n    steps: []`,
    ]),
  });
  assert.deepEqual(strip(messages(root)), [
    `job 'list' runs-on '\${{ vars.RUNNER }}' cannot be resolved offline, so it cannot be shown to avoid GitHub-hosted runners`,
    `job 'labels' runs-on '\${{ vars.RUNNER }}' cannot be resolved offline, so it cannot be shown to avoid GitHub-hosted runners`,
  ]);
});

const SWITCHES = [
  `\${{ vars.PRIVATE_CI_RUNNER || 'melodic-ubuntu-24.04-x64' }}`,
  `\${{ vars.PRIVATE_CI_CONTROL_RUNNER || 'melodic-ubuntu-24.04-x64' }}`,
  `\${{ vars.PRIVATE_CI_REVIEW_RUNNER || 'melodic-review-ubuntu-24.04-x64' }}`,
];

test("the three exact private runner switches pass as runs-on, a matrix value and a reusable workflow input", () => {
  const callee = `name: Build\non:\n  workflow_call:\n    inputs:\n      runner:\n        type: string\n        required: true\njobs:\n  build:\n    runs-on: \${{ inputs.runner }}\n    steps: []\n`;
  const root = makeRepository({
    ".github/workflows/build.yml": callee,
    ".github/workflows/ci.yml": workflow(
      SWITCHES.flatMap((runner, index) => [
        `  direct-${index}:\n    runs-on: ${runner}\n    steps: []`,
        `  matrix-${index}:\n    strategy:\n      matrix:\n        os:\n          - ${runner}\n    runs-on: \${{ matrix.os }}\n    steps: []`,
        `  local-${index}:\n    uses: ./.github/workflows/build.yml\n    with:\n      runner: ${runner}`,
        `  other-${index}:\n    uses: someone/else/.github/workflows/build.yml@main\n    with:\n      runner: ${runner}`,
      ]),
    ),
  });
  assert.deepEqual(messages(root), []);
});

test("any other spelling of a private runner switch still fails closed", () => {
  const variants = [
    `\${{ vars.PRIVATE_CI_RUNNER }}`,
    `\${{ vars.PRIVATE_CI_RUNNER || 'ubuntu-24.04' }}`,
    `\${{ vars.PRIVATE_CI_RUNNER || 'melodic-review-ubuntu-24.04-x64' }}`,
    `\${{ vars.PRIVATE_CI_REVIEW_RUNNER || 'melodic-ubuntu-24.04-x64' }}`,
    `\${{ vars.PRIVATE_CI_RUNNER || 'melodic-ubuntu-24.04-x64' || 'ubuntu-24.04' }}`,
    `\${{ vars.PRIVATE_CI_OTHER_RUNNER || 'melodic-ubuntu-24.04-x64' }}`,
    `\${{ vars.private_ci_runner || 'melodic-ubuntu-24.04-x64' }}`,
    `\${{vars.PRIVATE_CI_RUNNER || 'melodic-ubuntu-24.04-x64'}}`,
  ];
  const root = makeRepository({
    ".github/workflows/ci.yml": workflow([
      ...variants.map(
        (runner, index) =>
          `  job-${index}:\n    runs-on: ${runner}\n    steps: []`,
      ),
      `  list:\n    runs-on:\n      - ubuntu-24.04\n      - ${SWITCHES[0]}\n    steps: []`,
    ]),
  });
  const found = strip(messages(root));
  assert.deepEqual(
    found.slice(0, -1),
    variants.map(
      (runner, index) =>
        `job 'job-${index}' runs-on '${runner}' cannot be resolved offline, so it cannot be shown to avoid GitHub-hosted runners`,
    ),
  );
  assert.equal(
    found.at(-1),
    "job 'list' runs on GitHub-hosted runner 'ubuntu-24.04'",
    "a hosted label beside a switch is still a finding",
  );
});

test("the automation policy lists the three switches the check accepts", () => {
  const policy = fs.readFileSync(
    path.join(REPO_ROOT, "docs/automation-policy.md"),
    "utf8",
  );
  for (const runner of SWITCHES)
    assert.ok(policy.includes(`\`${runner}\``), runner);
});

function runMain(env, gh) {
  const calls = [];
  const lines = [];
  const status = main(env, {
    run: (command, args, childEnv) => {
      if (command !== "gh")
        return spawnSync(command, args, { encoding: "utf8", env: childEnv });
      calls.push({ args, token: childEnv.GH_TOKEN });
      return gh(args);
    },
    log: (line) => lines.push(line),
  });
  return { status, calls, output: lines.join("\n") };
}

test("an event with no repository visibility reads it once from the API", () => {
  const root = makeRepository({
    ".github/workflows/ci.yml": workflow([
      "  build:\n    runs-on: ubuntu-24.04\n    steps: []",
    ]),
  });
  const env = {
    INPUT_ROOT: root,
    INPUT_VISIBILITY: "",
    INPUT_TOKEN: "t0ken",
    GITHUB_REPOSITORY: "owner/name",
  };
  const answered = (visibility) => () => ({
    status: 0,
    stdout: `${visibility}\n`,
    stderr: "",
  });

  const publicRun = runMain(env, answered("public"));
  assert.equal(
    publicRun.status,
    0,
    "a public repository found by the API skips",
  );
  assert.deepEqual(publicRun.calls, [
    {
      args: ["api", "repos/owner/name", "--jq", ".visibility"],
      token: "t0ken",
    },
  ]);
  assert.equal(runMain(env, answered("private")).status, 1);
  const failed = runMain(env, () => ({
    status: 1,
    stdout: "",
    stderr: "HTTP 500",
  }));
  assert.equal(failed.status, 2, "a failed visibility read fails closed");
  assert.equal(
    runMain({ ...env, INPUT_VISIBILITY: "public" }, answered("private")).calls
      .length,
    0,
    "the event's visibility needs no API read",
  );
});

test("an exception needs a reason and justification, and is read from the base commit", () => {
  const exceptionFor = (entry) =>
    JSON.stringify({ exceptions: { ".github/workflows/ci.yml#build": entry } });
  const job = workflow(["  build:\n    runs-on: ubuntu-24.04\n    steps: []"]);

  const unjustified = makeRepository({
    ".github/workflows/ci.yml": job,
    ".github/runner-policy.json": exceptionFor({ reason: "docker-socket" }),
  });
  assert.deepEqual(
    checkHostedRunners({
      root: unjustified,
      selfRoot: unjustified,
    }).findings.map(
      (finding) =>
        `${finding.file}: ${finding.message.split(". A private")[0]}`,
    ),
    [
      ".github/runner-policy.json: exception '.github/workflows/ci.yml#build' in .github/runner-policy.json has no justification, so it exempts nothing",
      ".github/workflows/ci.yml: job 'build' runs on GitHub-hosted runner 'ubuntu-24.04'",
    ],
  );

  const root = makeRepository({ ".github/workflows/ci.yml": job });
  const git = (...args) =>
    assert.equal(
      spawnSync("git", ["-C", root, ...args], { encoding: "utf8" }).status,
      0,
      `git ${args.join(" ")}`,
    );
  git("init", "-q");
  git("add", ".");
  git(
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@t",
    "commit",
    "-q",
    "-m",
    "base",
  );
  const base = spawnSync("git", ["-C", root, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).stdout.trim();
  fs.writeFileSync(
    path.join(root, ".github/runner-policy.json"),
    exceptionFor({
      reason: "docker-socket",
      justification: "added by the head",
    }),
  );
  const env = { INPUT_ROOT: root, INPUT_VISIBILITY: "private" };
  const noGh = () => assert.fail("a local base commit needs no API read");
  assert.equal(
    runMain(env, noGh).status,
    0,
    "without a base, the checkout's exception applies",
  );
  const pr = runMain({ ...env, "INPUT_BASE-SHA": base }, noGh);
  assert.equal(pr.status, 1, "the head cannot exempt its own job");
  assert.match(pr.output, /job 'build' runs on GitHub-hosted runner/u);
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

  const runChecks = parseWorkflow(
    fs.readFileSync(
      path.join(REPO_ROOT, ".github", "workflows", "run-checks.yml"),
      "utf8",
    ),
  );
  const inlineStep = runChecks.jobs["run-checks"].steps.find(
    (entry) => entry.uses === "$/.github/actions/check-hosted-runners",
  );
  assert.ok(
    inlineStep,
    "run-checks.yml runs check-hosted-runners under run-zizmor",
  );
  assert.match(
    String(inlineStep.if ?? ""),
    /steps\.opts\.outputs\.zizmor == 'true'/u,
  );
});
