const assert = require("node:assert/strict");
const test = require("node:test");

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

test("automation-core runner-root resolves install roots, read-block policy, and CLI versions", async () => {
  const engine = await import(
    "../../packages/automation-core/src/shared/agent-execution/harnesses/claude-code/runner-root.ts"
  );
  assert.equal(engine.findRunnerInstallRoot(10, reader), "/opt/runner");
  assert.equal(engine.findRunnerInstallRoot(20, reader), "/srv/runner");
  assert.equal(engine.findRunnerInstallRoot(30, reader), undefined);
  assert.equal(
    engine.missingRunnerRootProblem(undefined, SELF_HOSTED, "linux", () => false) !== undefined,
    true,
  );
  assert.equal(
    engine.missingRunnerRootProblem(
      undefined,
      SELF_HOSTED,
      "linux",
      (file) => file === "/run/.containerenv",
    ),
    undefined,
  );
  assert.equal(engine.underReadBlockedRoot("/opt/runner/_temp", "/opt/runner"), true);
  assert.equal(engine.underReadBlockedRoot("/homework/_temp"), false);
  assert.deepEqual(
    [...engine.RUNNER_ROOT_SECRET_ENTRIES],
    [
      ".credentials",
      ".credentials_migrated",
      ".credentials_rsaparams",
      ".credential_store",
      ".credential_store.keychain",
      ".certificates",
      ".runner",
      ".runner_migrated",
      ".env",
      ".path",
      ".setup_info",
      "_diag",
    ],
  );
  assert.deepEqual(
    [...engine.READ_BLOCKED_ROOTS],
    ["/Users", "/home", "/root", "/Volumes", "/mnt", "/media", "/run/media", "/srv"],
  );
  assert.deepEqual([...engine.READ_BLOCK_MIN_CLI], [2, 1, 257]);
  for (const [version, expected] of [
    ["2.1.257", true],
    ["2.1.300", true],
    ["3.0.0", true],
    ["2.1.256", false],
    ["1.9.999", false],
    ["latest", false],
    ["2.1", false],
  ]) {
    assert.equal(engine.cliSupportsReadBlock(version), expected, version);
  }
  const denyRules = engine.readDenyRules(engine.runnerRootDenyRead("/opt/runner"));
  assert.equal(denyRules.length, engine.RUNNER_ROOT_SECRET_ENTRIES.length + 1);
  assert.ok(denyRules.includes("Read(//opt/runner/.credentials_rsaparams)"));
  assert.ok(denyRules.includes("Read(//opt/runner/_diag)"));
  assert.ok(denyRules.includes("Read(//opt/runner/_diag/**)"));
});
