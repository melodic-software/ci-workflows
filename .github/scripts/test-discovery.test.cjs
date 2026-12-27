"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const {
  TOKEN_TESTS,
  describeResult,
  discoverShellTests,
  runShellTests,
} = require("./run-shell-tests.ts");
const { evaluate } = require("./actions-expression.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { flattenSteps } = require("./verify-actions-lock.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const WORKFLOW = ".github/workflows/_pr-test-contracts.yml";
const LANE_WORKFLOW = ".github/workflows/pr-require-checks.yml";
const LANE = "selector-contract";
const TEST_FILE = /(?:[-_.]test\.(?:[cm]?[jt]sx?|sh|bash|ps1|py)|(?:^|\/)test_\w+\.py)$/u;
const TEST_ROOTS = [".github/actions", ".github/scripts"];

const readWorkflow = (file) => parseWorkflow(fs.readFileSync(path.join(REPO_ROOT, file), "utf8"));

const jobStartsOnPr = (job) =>
  job.if === undefined ||
  Boolean(
    evaluate(String(job.if), {
      github: { event_name: "pull_request" },
      inputs: { skipped: "" },
    }),
  );

const workflowSteps = Object.values(readWorkflow(WORKFLOW).jobs)
  .filter(jobStartsOnPr)
  .flatMap((job) => flattenSteps(job.steps ?? []));

const readScripts = (directory) =>
  JSON.parse(fs.readFileSync(path.join(REPO_ROOT, directory, "package.json"), "utf8")).scripts;

const PLAIN_PATH = String.raw`[\w./][\w./-]*`;
const NODE_TARGET = `(?:'[^' ]+'|${PLAIN_PATH})`;
const COMMANDS_THAT_RUN_TESTS = [
  new RegExp(
    `^node --test (?:--test-concurrency=\\d+ )?(?:--test-shard=\\$\\{\\{ matrix\\.test-shard \\}\\} )?(?<files>${NODE_TARGET}(?: ${NODE_TARGET})*)$`,
    "u",
  ),
  new RegExp(`^(?:bash|pwsh -File) (?<files>${PLAIN_PATH})$`, "u"),
  new RegExp(
    `^python3 -B -m unittest discover -s (?<start>${PLAIN_PATH}) -p '(?<pattern>[^']+)'$`,
    "u",
  ),
];

function selectedByCommand(command, { rootDir, directory, scripts }) {
  const npm = /^npm (?:--prefix (?<prefix>\S+) )?(?:run )?(?<name>[\w:]+)$/u.exec(command);
  if (npm) {
    const { prefix, name } = npm.groups;
    const nextScripts = prefix ? readScripts(prefix) : scripts;
    return selectedByRun(nextScripts[name] ?? "", {
      rootDir,
      directory: prefix ?? directory,
      scripts: nextScripts,
    });
  }
  if (command === "node .github/scripts/run-shell-tests.ts") {
    return discoverShellTests(rootDir);
  }
  const targets = COMMANDS_THAT_RUN_TESTS.map((form) => form.exec(command)).find(Boolean)?.groups;
  if (!targets) return [];
  const patterns = targets.start
    ? [`${targets.start}/${targets.pattern}`]
    : targets.files.split(" ").map((word) => word.replaceAll("'", ""));
  return fs
    .globSync(patterns, { cwd: path.join(rootDir, directory) })
    .map((file) => path.posix.join(directory, file.replaceAll(path.sep, "/")));
}

function selectedByRun(run, context) {
  return run.split(/&&|\n/u).flatMap((command) => selectedByCommand(command.trim(), context));
}

const startsAndGates = (step) =>
  !step["continue-on-error"] &&
  !step["working-directory"] &&
  (step.if === undefined ||
    Boolean(
      evaluate(String(step.if), {
        github: { event_name: "pull_request" },
        inputs: { skipped: "" },
      }),
    ));

function unreachedTests(
  testFiles,
  { rootDir = REPO_ROOT, scripts = readScripts("."), steps = workflowSteps } = {},
) {
  const reached = new Set(
    steps
      .filter((step) => step.run && startsAndGates(step))
      .flatMap((step) => selectedByRun(step.run, { rootDir, directory: ".", scripts })),
  );
  return testFiles.filter((file) => !reached.has(file));
}

const trackedTests = execFileSync("git", ["ls-files", "-z"], {
  cwd: REPO_ROOT,
  encoding: "utf8",
})
  .split("\0")
  .filter((file) => TEST_FILE.test(file) && !file.startsWith("fixtures/"));

test("every tracked test file is run by a step", () => {
  const unreached = unreachedTests(trackedTests);
  assert.deepEqual(
    unreached,
    [],
    `No step of ${WORKFLOW} runs: ${unreached.join(", ")}. Every tracked test file must run in CI. Fix: name the file *.test.cjs, *.test.mjs, *.test.ts or *.test.sh under ${TEST_ROOTS.join(", ")}, where discovery finds it. If it cannot live there, add a step to ${WORKFLOW} that runs it from the repository root with one of: node --test <path>, node --test '<glob>', bash <path>, pwsh -File <path>, python3 -B -m unittest discover -s <directory> -p '<glob>'. Give the step no other flags, no working-directory, no continue-on-error, and no if that a pull request can never meet. Deleting the test, or changing this check to ignore it, is not a fix.`,
  );
});

test("a new test file in each root runs without a workflow change", () => {
  const rootDir = makeTemporaryDirectory("test-discovery-");
  const planted = TEST_ROOTS.flatMap((root) =>
    ["cjs", "mjs", "ts", "sh"].flatMap((extension) => [
      `${root}/planted.test.${extension}`,
      `${root}/new/deep/planted.test.${extension}`,
    ]),
  );
  for (const file of planted) {
    fs.mkdirSync(path.join(rootDir, path.dirname(file)), { recursive: true });
    fs.writeFileSync(path.join(rootDir, file), "");
  }
  assert.deepEqual(unreachedTests(planted, { rootDir }), []);
});

test("narrowed discovery is reported with the files it drops", () => {
  const resolver = ".github/actions/resolve-run-checks-options/resolve.test.ts";
  const shardExpr = ["$", "{{ matrix.test-shard }}"].join("");
  for (const narrowed of [
    `node --test --test-shard=${shardExpr} '.github/actions/**/*.test.cjs'`,
    `node --test '.github/actions/**/*.test.{cjs,mjs,ts}' --test-shard=${shardExpr}`,
    "node --test .github/actions/**/*.test.ts",
  ]) {
    assert.ok(
      unreachedTests(trackedTests, {
        steps: workflowSteps.map((step) =>
          step.name === "Test composite actions" ? { ...step, run: narrowed } : step,
        ),
      }).includes(resolver),
      narrowed,
    );
  }
  assert.ok(
    unreachedTests(trackedTests, {
      steps: workflowSteps.filter((step) => step.run !== "npm run test:shell"),
    }).includes(".github/actions/check-max-file-lines/run.test.sh"),
  );
});

test("a step that cannot start, cannot fail or runs no test reaches nothing", () => {
  const file = "tools/new.test.mjs";
  const rootDir = makeTemporaryDirectory("test-discovery-");
  fs.mkdirSync(path.join(rootDir, "tools"));
  fs.writeFileSync(path.join(rootDir, file), "");
  const isReachedBy = (step) => unreachedTests([file], { rootDir, steps: [step] }).length === 0;
  const run = `node --test ${file}`;
  const laneCondition = workflowSteps.find(
    (step) => step.run === "bash .github/actions/_shared/shell-files.test.sh",
  )?.if;
  assert.ok(laneCondition, "expected selector-contract lane condition on contract step");

  for (const step of [
    { run },
    { run, if: laneCondition },
    { run: "node --test 'tools/*.test.mjs'" },
  ]) {
    assert.ok(isReachedBy(step), JSON.stringify(step));
  }
  for (const step of [
    { run, if: `\${{ false }}` },
    { run, if: `\${{ github.event_name == 'schedule' }}` },
    { run, "continue-on-error": "true" },
    { run, "working-directory": "packages" },
    { run: `echo ${file}` },
    { run: "ls 'tools/*.test.mjs'" },
    { run: "node --test --test-name-pattern=zzz 'tools/*.test.mjs'" },
    { run: "node --test tools/*.test.mjs" },
    { run: `${run} || true` },
  ]) {
    assert.ok(!isReachedBy(step), JSON.stringify(step));
  }
});

test("a pull request that adds only a test file starts the lane that checks it", () => {
  const { filters } = readWorkflow(LANE_WORKFLOW).jobs["detect-changes"].steps.find(
    (step) => step.id === "detect",
  ).with;
  const scratch = makeTemporaryDirectory("test-discovery-");
  const changedFiles = path.join(scratch, "changed-files");
  const output = path.join(scratch, "output");
  for (const file of [
    "new.test.cjs",
    "tools/new.test.sh",
    "evals/deep/new.test.mjs",
    "packages/other/new-test.ts",
    "tools/new_test.py",
    "tests/test_new.py",
  ]) {
    assert.match(file, TEST_FILE);
    fs.writeFileSync(changedFiles, `${file}\n`);
    fs.writeFileSync(output, "");
    execFileSync("bash", [".github/actions/detect-changes/match.sh"], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        FILTERS: filters,
        EVENT_NAME: "pull_request",
        FILES_LIST_PATH: changedFiles,
        FILES_LIST_FAILED: "",
        GITHUB_OUTPUT: output,
      },
    });
    const { [LANE]: starts } = JSON.parse(
      /^results=(.+)$/mu.exec(fs.readFileSync(output, "utf8"))[1],
    );
    assert.equal(
      starts,
      "true",
      `A pull request that adds only ${file} skips the ${LANE} lane, so nothing checks that the file runs until a later pull request fails on it. Fix: add a pattern that matches the file to the ${LANE} filter in ${LANE_WORKFLOW}. Removing the name from this list is not a fix.`,
    );
  }
});

test("each shell test left out of discovery has its own step with a token", () => {
  for (const file of TOKEN_TESTS.keys()) {
    const step = workflowSteps.find(({ run }) => run === `bash ${file}`);
    assert.ok(
      step?.env?.GH_TOKEN,
      `${file} is in TOKEN_TESTS (.github/scripts/run-shell-tests.ts), so discovery leaves it out, but no step of ${WORKFLOW} runs it with a token. Fix: add a step with exactly "run: bash ${file}" and GH_TOKEN in its env. If the test needs no token, remove it from TOKEN_TESTS so that discovery runs it. Deleting the test is not a fix.`,
    );
  }
});

test("the shell runner reports every result and fails on any failing file", async () => {
  const rootDir = makeTemporaryDirectory("run-shell-tests-");
  const directory = path.join(rootDir, ".github", "scripts");
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, "good.test.sh"), "echo fine\n");
  fs.writeFileSync(path.join(directory, "bad.test.sh"), "echo broken >&2\nexit 3\n");
  const files = discoverShellTests(rootDir);
  assert.deepEqual(files, [".github/scripts/bad.test.sh", ".github/scripts/good.test.sh"]);
  const reports = new Map();
  const failed = await runShellTests(rootDir, files, (result) =>
    reports.set(result.file, describeResult(result)),
  );
  assert.deepEqual(failed, [".github/scripts/bad.test.sh"]);
  assert.match(
    reports.get(files[1]),
    /^::group::PASS .*good\.test\.sh .*\n::stop-commands::(?<token>.+)\nfine\n::\k<token>::\n::endgroup::\n$/u,
  );
  assert.match(
    reports.get(files[0]),
    /^::group::FAIL .*bad\.test\.sh .*\n::stop-commands::(?<token>.+)\nbroken\n::\k<token>::\n::endgroup::\n::error file=\.github\/scripts\/bad\.test\.sh::.* exited 3\..*is not a fix\.\n$/u,
  );
});

test("detect-earlier-pass skippable-jobs matches unpartitioned called workflow job names", () => {
  const caller = readWorkflow(LANE_WORKFLOW);
  const step = flattenSteps(caller.jobs["detect-changes"].steps ?? []).find(
    (s) => s.id === "earlier-pass",
  );
  assert.ok(step?.with?.["skippable-jobs"], "expected earlier-pass skippable-jobs");
  const skippable = String(step.with["skippable-jobs"])
    .split(/\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  const valid = new Set();
  for (const job of Object.values(caller.jobs)) {
    if (!job.uses || !String(job.uses).startsWith("$/")) continue;
    const callerName = String(job.name ?? "");
    valid.add(callerName);
    const callee = readWorkflow(String(job.uses).slice(2));
    for (const [subId, subJob] of Object.entries(callee.jobs ?? {})) {
      const subName = String(subJob.name ?? subId).replace(/ \(.*\)$/u, "");
      valid.add(`${callerName} / ${subName}`);
    }
  }
  for (const entry of skippable) {
    assert.ok(
      valid.has(entry),
      `skippable-jobs entry ${JSON.stringify(entry)} does not match any unpartitioned called workflow job`,
    );
  }
});

test("matrix.test-shard jobs cover 1/N..N/N without gaps or duplicates", () => {
  const wf = readWorkflow(WORKFLOW);
  const shardExpr = ["$", "{{ matrix.test-shard }}"].join("");
  const shardedJobs = Object.entries(wf.jobs ?? {}).filter(([, job]) =>
    flattenSteps(job.steps ?? []).some((s) =>
      String(s.run ?? "").includes(`--test-shard=${shardExpr}`),
    ),
  );
  assert.ok(shardedJobs.length > 0, "expected at least one sharded matrix job");
  for (const [jobId, job] of shardedJobs) {
    const entries = (job.strategy?.matrix?.include ?? []).map((row) =>
      String(row["test-shard"] ?? ""),
    );
    assert.ok(entries.length >= 2, `${jobId}: expected >= 2 test-shard matrix entries`);
    const expected = entries.map((_, idx) => `${idx + 1}/${entries.length}`);
    assert.equal(
      new Set(entries).size,
      entries.length,
      `${jobId}: duplicate test-shard entries found`,
    );
    assert.deepEqual(
      new Set(entries),
      new Set(expected),
      `${jobId}: test-shard entries must cover 1/N..N/N`,
    );
  }
});
