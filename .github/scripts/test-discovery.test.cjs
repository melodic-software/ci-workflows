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
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const WORKFLOW = ".github/workflows/_pr-test-contracts.yml";
const TEST_FILE =
  /(?:[-_.]test\.(?:[cm]?[jt]sx?|sh|bash|ps1|py)|(?:^|\/)test_\w+\.py)$/u;
const TEST_ROOTS = [".github/actions", ".github/scripts", ".lefthook"];

const flattenSteps = (steps) =>
  steps.flatMap((step) => step.parallel ?? [step]);

const workflowSteps = flattenSteps(
  parseWorkflow(fs.readFileSync(path.join(REPO_ROOT, WORKFLOW), "utf8")).jobs[
    "test-contracts"
  ].steps,
);

const readScripts = (directory) =>
  JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, directory, "package.json"), "utf8"),
  ).scripts;

function selectedByCommand(command, { rootDir, directory, scripts }) {
  const npm =
    /^npm (?:--prefix (?<prefix>\S+) )?(?:run )?(?<name>[\w:]+)$/u.exec(
      command,
    );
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
  const unittest =
    /-m unittest discover -s (?<start>\S+) -p '(?<pattern>[^']+)'$/u.exec(
      command,
    );
  const patterns = unittest
    ? [`${unittest.groups.start}/${unittest.groups.pattern}`]
    : (command.match(/'[^']*'|[^\s']+/gu) ?? [])
        .filter((word) => word.startsWith("'") || !word.includes("*"))
        .map((word) => word.replaceAll("'", ""));
  return fs
    .globSync(patterns, { cwd: path.join(rootDir, directory) })
    .map((file) => path.posix.join(directory, file.replaceAll(path.sep, "/")));
}

function selectedByRun(run, context) {
  return run
    .split(/&&|\n/u)
    .flatMap((command) => selectedByCommand(command.trim(), context));
}

function unreachedTests(
  testFiles,
  {
    rootDir = REPO_ROOT,
    scripts = readScripts("."),
    steps = workflowSteps,
  } = {},
) {
  const reached = new Set(
    steps.flatMap((step) =>
      selectedByRun(step.run ?? "", { rootDir, directory: ".", scripts }),
    ),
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
    `No step of ${WORKFLOW} runs: ${unreached.join(", ")}. Every tracked test file must run in CI. Fix: name the file *.test.cjs, *.test.mjs, *.test.ts or *.test.sh under ${TEST_ROOTS.join(", ")}, where discovery finds it, or add a step to ${WORKFLOW} that runs it. Deleting the test, or changing this check to ignore it, is not a fix.`,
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
  for (const narrowed of [
    "node --test '.github/actions/**/*.test.cjs'",
    "node --test .github/actions/**/*.test.ts",
  ]) {
    assert.ok(
      unreachedTests(trackedTests, {
        scripts: { ...readScripts("."), "test:actions": narrowed },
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

test("each shell test left out of discovery has its own step with a token", () => {
  for (const file of TOKEN_TESTS.keys()) {
    const step = workflowSteps.find(({ run }) => run === `bash ${file}`);
    assert.ok(step?.env?.GH_TOKEN, `${file} has no step that sets GH_TOKEN`);
  }
});

test("the shell runner reports every result and fails on any failing file", async () => {
  const rootDir = makeTemporaryDirectory("run-shell-tests-");
  const directory = path.join(rootDir, ".github", "scripts");
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, "good.test.sh"), "echo fine\n");
  fs.writeFileSync(
    path.join(directory, "bad.test.sh"),
    "echo broken >&2\nexit 3\n",
  );
  const files = discoverShellTests(rootDir);
  assert.deepEqual(files, [
    ".github/scripts/bad.test.sh",
    ".github/scripts/good.test.sh",
  ]);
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
