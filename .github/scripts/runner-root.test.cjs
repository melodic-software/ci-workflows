const assert = require("node:assert/strict");
const test = require("node:test");

const SELF_HOSTED = { GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "self-hosted" };

test("a containerized runner needs no install root, and the read block needs a supported CLI and root", async () => {
  const { missingRunnerRootProblem, RUNNER_ROOT_SECRET_ENTRIES } = await import(
    "../../packages/automation-core/src/shared/agent-execution/harnesses/runner-files.ts"
  );
  const engine = await import(
    "../../packages/automation-core/src/shared/agent-execution/harnesses/claude-code/runner-root.ts"
  );
  assert.equal(
    missingRunnerRootProblem(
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
    [...RUNNER_ROOT_SECRET_ENTRIES],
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
});
