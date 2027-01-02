"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { evaluate } = require("./actions-expression.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { flattenSteps } = require("./workflow-steps.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const GITHUB_DIR = path.join(__dirname, "..");
const ACTION_DIR = path.join(GITHUB_DIR, "actions/run-automation-script");
const DISPATCH = pathToFileURL(
  path.join(GITHUB_DIR, "actions/run-github-operation/dispatch.mjs"),
).href;
const PINNED = fs.readFileSync(path.join(GITHUB_DIR, "../.node-version"), "utf8").trim();

const readYaml = (file) => parseWorkflow(fs.readFileSync(file, "utf8"));

function writeFakeNode(directory, version) {
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(
    path.join(directory, "node"),
    `#!/bin/sh\n[ "$1" = --version ] && { echo v${version}; exit; }\necho "ran on ${version}"\n`,
    { mode: 0o755 },
  );
  return directory;
}

function runShellSteps(steps, env) {
  const root = makeTemporaryDirectory("pinned-node-");
  const added = path.join(root, "github-path");
  fs.writeFileSync(added, "");
  const old = writeFakeNode(path.join(root, "old"), "18.0.0");
  const cache = path.join(root, "tools");
  writeFakeNode(path.join(cache, "node", PINNED, "x64/bin"), PINNED);
  fs.writeFileSync(path.join(cache, "node", PINNED, "x64.complete"), "");
  return steps.map(({ run }) => {
    const addedByEarlierSteps = fs.readFileSync(added, "utf8").split("\n").filter(Boolean);
    const { status, stdout, stderr } = spawnSync("bash", ["-e", "-c", run], {
      cwd: path.join(GITHUB_DIR, ".."),
      encoding: "utf8",
      env: {
        PATH: [...addedByEarlierSteps.reverse(), old, "/usr/bin", "/bin"].join(":"),
        HOME: root,
        GITHUB_PATH: added,
        RUNNER_TEMP: root,
        RUNNER_TOOL_CACHE: cache,
        RUNNER_ARCH: "X64",
        ...env,
      },
    });
    assert.equal(status, 0, stderr);
    return stdout;
  });
}

test("every operation id reaches the function that serves it", async () => {
  const { OPERATIONS, dispatchAutomationScript } = await import(DISPATCH);
  const reached = new Error("the operation read its runtime");
  const runtime = new Proxy(
    {},
    {
      get(_, key) {
        if (key === "then") return undefined;
        throw reached;
      },
    },
  );
  const ids = Object.keys(OPERATIONS);
  const outcomes = await Promise.all(
    ids.map(async (id) => {
      try {
        await dispatchAutomationScript(id, runtime);
        return `${id}: returned`;
      } catch (error) {
        return error === reached ? id : `${id}: ${error.message}`;
      }
    }),
  );
  assert.ok(ids.includes("unblock:stage-publish"));
  assert.deepEqual(outcomes, ids);
});

test("an unknown or inherited operation id is refused by name", async () => {
  const { dispatchAutomationScript } = await import(DISPATCH);
  await assert.rejects(dispatchAutomationScript(" toString ", {}), {
    message: "Unsupported automation github-script operation: toString",
  });
  await assert.rejects(dispatchAutomationScript(undefined, {}), {
    message: "Unsupported automation github-script operation: ",
  });
});

test("the dispatcher allows every shell script that a workflow or an action names", () => {
  const stubs = makeTemporaryDirectory("dispatch-stubs-");
  for (const name of ["bash", "node"]) {
    fs.writeFileSync(path.join(stubs, name), "#!/bin/sh\n", { mode: 0o755 });
  }
  const scripts = fs
    .globSync(["workflows/*.yml", "actions/**/action.yml"], { cwd: GITHUB_DIR })
    .map((file) => readYaml(path.join(GITHUB_DIR, file)))
    .flatMap(({ jobs, runs }) => [runs, ...Object.values(jobs ?? {})])
    .flatMap((owner) => flattenSteps(owner?.steps ?? []))
    .filter(({ uses }) => uses === "$/.github/actions/run-automation-script")
    .map((step) => step.with.script)
    .filter((script) => !script.includes("${{"));
  assert.ok(scripts.includes("agent-stage-export-patch.sh"));
  const refused = [...new Set(scripts)].filter(
    (script) =>
      spawnSync("/bin/bash", [path.join(ACTION_DIR, "dispatch-bash.sh")], {
        env: { PATH: `${stubs}:/usr/bin:/bin`, AUTOMATION_SCRIPT: script },
      }).status !== 0,
  );
  assert.deepEqual(refused, []);
});

test("run-automation-script contains no uses, because the runner looks up the actions inside a composite action once per use, before the first step of the job", () => {
  const { steps } = readYaml(path.join(ACTION_DIR, "action.yml")).runs;
  assert.ok(steps.length > 0);
  assert.deepEqual(
    flattenSteps(steps).filter(({ uses }) => uses !== undefined),
    [],
  );
});

test("a payload script runs on the pinned Node when an older one comes first on PATH", () => {
  const steps = readYaml(path.join(ACTION_DIR, "action.yml")).runs.steps;
  const outputs = runShellSteps(steps, {
    GITHUB_ACTION_PATH: ACTION_DIR,
    AUTOMATION_SCRIPT: "stage-workflow-payload:pr-plan-stages",
  });
  assert.equal(outputs.at(-1), `ran on ${PINNED}\n`);
});

test("the action finds the pinned Node for exactly the shell scripts that run node", () => {
  const [ensure] = readYaml(path.join(ACTION_DIR, "action.yml")).runs.steps;
  const finds = (script) => evaluate(ensure.if, { inputs: { script } });
  const scripts = fs
    .readFileSync(path.join(ACTION_DIR, "dispatch-bash.sh"), "utf8")
    .match(/[\w-]+\.sh\b/gu);
  assert.ok(scripts.includes("automation-pr-diff-stage.sh"));
  for (const script of scripts) {
    const source = fs.readFileSync(path.join(__dirname, script), "utf8");
    assert.equal(finds(script), /\bnode "/u.test(source), script);
  }
  assert.equal(finds("stage-workflow-payload:pr-plan-stages"), true);
});

test("the embedded-script check runs on the pinned Node when an older one comes first on PATH", () => {
  const { steps } = readYaml(path.join(GITHUB_DIR, "workflows/_pr-test-contracts.yml")).jobs[
    "test-contracts"
  ];
  const outputs = runShellSteps(
    flattenSteps(steps).filter((step) =>
      /ensure-node\.sh|verify-actionlint-shellcheck\.ts/u.test(step.run ?? ""),
    ),
    {},
  );
  assert.equal(outputs.at(-1), `ran on ${PINNED}\n`);
});

const findsPinnedNode = (run) => /setup-pinned-node\/[\w-]+\.sh/u.test(run);
const isOneCommand = (run) =>
  /^bash "?[^\s"]*setup-pinned-node\/[\w-]+\.sh"?(?: "[^"]*")?$/u.test(run.trim());

test("no step finds the pinned Node and uses it, because GITHUB_PATH counts from the next step on", () => {
  const files = fs
    .globSync(["workflows/*.yml", "actions/**/action.yml"], { cwd: GITHUB_DIR })
    .sort();
  const mixed = files.flatMap((file) => {
    const { jobs, runs } = readYaml(path.join(GITHUB_DIR, file));
    return [runs, ...Object.values(jobs ?? {})]
      .flatMap((owner) => flattenSteps(owner?.steps ?? []))
      .filter(({ run }) => findsPinnedNode(run) && !isOneCommand(run))
      .map(({ name }) => `${file}: ${name}`);
  });
  assert.ok(files.length > 100);
  assert.deepEqual(mixed, []);
});
