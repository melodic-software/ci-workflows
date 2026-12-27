const assert = require("node:assert/strict");
const test = require("node:test");

const SELF_HOSTED = {
  GITHUB_ACTIONS: "true",
  RUNNER_ENVIRONMENT: "self-hosted",
};

test("a containerized runner needs no install root, and the read block needs a supported CLI and root", async () => {
  const engine = await import(
    "../../packages/automation-core/src/shared/agent-execution/harnesses/claude-code/runner-root.ts"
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
