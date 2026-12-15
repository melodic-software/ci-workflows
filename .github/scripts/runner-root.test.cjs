const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const test = require("node:test");

const lanePort = require("../actions/run-claude-cli/runner-root.cjs");

const ROOT = path.resolve(__dirname, "../..");
const COPIES = [
  "packages/automation-core/src/shared/agent-execution/harnesses/claude-code/runner-root.ts",
  "packages/factory-core/src/slices/adapters/runner-root.ts",
];
const load = (file) => import(pathToFileURL(path.join(ROOT, file)).href);

const TREE = {
  10: { ppid: 9, exe: "/usr/bin/node" },
  9: { ppid: 8, exe: "/opt/runner/bin/Runner.Worker" },
  20: { ppid: 21, exe: "/usr/bin/node" },
  21: { exe: "/srv/runner/bin.2.321.0/Runner.Worker (deleted)" },
  30: { ppid: 31, exe: "/usr/bin/node" },
  31: { exe: "/opt/runner/Runner.Worker" },
};
const reader = {
  parentPid: (pid) => TREE[pid]?.ppid,
  executable: (pid) => TREE[pid]?.exe,
};
const SELF_HOSTED = {
  GITHUB_ACTIONS: "true",
  RUNNER_ENVIRONMENT: "self-hosted",
};

test("both engines have the same runner-root file", () => {
  const [automation, factory] = COPIES.map((file) =>
    fs.readFileSync(path.join(ROOT, file), "utf8"),
  );
  assert.equal(factory, automation);
});

test("the run-claude-cli port of runner-root behaves like the engines' copy", async () => {
  const engine = await load(COPIES[0]);
  for (const module of [engine, lanePort]) {
    assert.equal(module.findRunnerInstallRoot(10, reader), "/opt/runner");
    assert.equal(module.findRunnerInstallRoot(20, reader), "/srv/runner");
    assert.equal(module.findRunnerInstallRoot(30, reader), undefined);
    assert.equal(
      module.missingRunnerRootProblem(
        undefined,
        SELF_HOSTED,
        "linux",
        () => false,
      ) !== undefined,
      true,
    );
    assert.equal(
      module.missingRunnerRootProblem(
        undefined,
        SELF_HOSTED,
        "linux",
        (file) => file === "/run/.containerenv",
      ),
      undefined,
    );
    assert.equal(
      module.underReadBlockedRoot("/opt/runner/_temp", "/opt/runner"),
      true,
    );
    assert.equal(module.underReadBlockedRoot("/homework/_temp"), false);
  }
  assert.deepEqual(
    [...lanePort.RUNNER_ROOT_SECRET_ENTRIES],
    [...engine.RUNNER_ROOT_SECRET_ENTRIES],
  );
  assert.deepEqual(
    [...lanePort.READ_BLOCKED_ROOTS],
    [...engine.READ_BLOCKED_ROOTS],
  );
  assert.deepEqual(
    [...lanePort.READ_BLOCK_MIN_CLI],
    [...engine.READ_BLOCK_MIN_CLI],
  );
  for (const version of [
    "2.1.257",
    "2.1.300",
    "3.0.0",
    "2.1.256",
    "1.9.999",
    "latest",
    "2.1",
  ]) {
    assert.equal(
      lanePort.cliSupportsReadBlock(version),
      engine.cliSupportsReadBlock(version),
      version,
    );
  }
  assert.deepEqual(
    lanePort.readDenyRules(lanePort.runnerRootDenyRead("/opt/runner")),
    engine.readDenyRules(engine.runnerRootDenyRead("/opt/runner")),
  );
  assert.equal(
    lanePort.missingRunnerRootProblem(
      undefined,
      SELF_HOSTED,
      "linux",
      () => false,
    ),
    engine.missingRunnerRootProblem(
      undefined,
      SELF_HOSTED,
      "linux",
      () => false,
    ),
  );
});
