import assert from "node:assert/strict";
import { test } from "node:test";

import { buildClaudeArgs, buildClaudeSettings } from "./claude-adapter.mjs";
import { claudeHostProblem } from "./claude-preflight.mjs";

const ACTIONS_ENV = Object.freeze({
  GITHUB_ACTIONS: "true",
  RUNNER_ENVIRONMENT: "github-hosted",
  HOME: "/home/runner", // machine-path:allow https://docs.github.com/en/actions/reference/workflows-and-actions/variables
  RUNNER_TEMP: "/home/runner/work/_temp", // machine-path:allow https://docs.github.com/en/actions/reference/workflows-and-actions/variables
});

const DENIED = [
  "/opt/runner/.credentials",
  "/opt/runner/.credentials_migrated",
  "/opt/runner/.credentials_rsaparams",
  "/opt/runner/.credential_store",
  "/opt/runner/.credential_store.keychain",
  "/opt/runner/.certificates",
  "/opt/runner/.runner",
  "/opt/runner/.runner_migrated",
  "/opt/runner/.env",
  "/opt/runner/.path",
  "/opt/runner/.setup_info",
  "/opt/runner/_diag",
];

test("ClaudeAdapter settings fail closed without the sandbox, turn on the read block and deny the runner root's registration entries", () => {
  const settings = buildClaudeSettings({
    env: ACTIONS_ENV,
    findRunnerRoot: () => "/opt/runner",
  });
  assert.deepEqual(settings, {
    sandbox: {
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      network: { allowedDomains: ["github.com", "api.github.com"] },
      filesystem: { denyRead: DENIED },
    },
    permissions: {
      blockReadsOutsideWorkingDirectories: true,
      deny: [
        ...DENIED.map((file) => `Read(/${file})`),
        "Read(//opt/runner/_diag/**)",
      ],
    },
  });
  assert.deepEqual(buildClaudeSettings({ env: {} }).permissions, {
    blockReadsOutsideWorkingDirectories: true,
  });
});

test("ClaudeAdapter warns when Actions on Linux shows no runner root", () => {
  /** @type {string[]} */
  const warnings = [];
  buildClaudeSettings({
    env: ACTIONS_ENV,
    findRunnerRoot: () => undefined,
    platform: "linux",
    warn: (message) => warnings.push(message),
  });
  assert.deepEqual(warnings, [
    "::warning::ClaudeAdapter found no Runner.Worker ancestor; Claude Code is not denied the runner install root's registration files",
  ]);
});

test("ClaudeAdapter refuses a RUNNER_TEMP outside the read block in Actions", () => {
  assert.throws(
    () =>
      buildClaudeSettings({
        env: { ...ACTIONS_ENV, RUNNER_TEMP: "/opt/runner/_temp" },
        findRunnerRoot: () => "/opt/runner",
      }),
    /RUNNER_TEMP under the home directory/u,
  );
});

test("buildClaudeArgs passes the built settings to --settings", () => {
  const request =
    /** @type {import("../../shared/types.js").AgentInvocation} */ (
      /** @type {unknown} */ ({
        tools: [],
        allowedTools: [],
        disallowedTools: [],
        maxTurns: 3,
      })
    );
  const args = buildClaudeArgs(request, {
    env: ACTIONS_ENV,
    findRunnerRoot: () => "/opt/runner",
  });
  const settings = JSON.parse(String(args[args.indexOf("--settings") + 1]));
  assert.equal(settings.permissions.blockReadsOutsideWorkingDirectories, true);
  assert.equal(settings.sandbox.failIfUnavailable, true);
  assert.deepEqual(settings.sandbox.filesystem.denyRead, DENIED);
});

/**
 * @param {Record<string, { status: number, stdout?: string } | "missing">} results
 * @returns {Parameters<typeof claudeHostProblem>[1]}
 */
function fakeSpawn(results) {
  return (command) => {
    const result = results[command] ?? { status: 0 };
    return result === "missing"
      ? {
          error: Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }),
          status: null,
        }
      : result;
  };
}

test("claudeHostProblem accepts a host with bubblewrap, socat and a read-block CLI", () => {
  assert.equal(
    claudeHostProblem(
      "claude",
      fakeSpawn({ claude: { status: 0, stdout: "2.1.257 (Claude Code)\n" } }),
    ),
    undefined,
  );
  assert.equal(
    claudeHostProblem(
      "claude",
      fakeSpawn({ claude: { status: 0, stdout: "2.2.0 (Claude Code)\n" } }),
    ),
    undefined,
  );
});

test("claudeHostProblem refuses a host whose sandbox cannot start or whose CLI ignores the read block", () => {
  const cli = { status: 0, stdout: "2.1.257 (Claude Code)\n" };
  assert.equal(
    claudeHostProblem(
      "claude",
      fakeSpawn({ bwrap: { status: 1 }, claude: cli }),
    )?.code,
    "sandbox-unavailable",
  );
  assert.match(
    claudeHostProblem("claude", fakeSpawn({ socat: "missing", claude: cli }))
      ?.message ?? "",
    /socat is missing or does not run \(ENOENT\)/u,
  );
  assert.deepEqual(
    claudeHostProblem(
      "claude",
      fakeSpawn({ claude: { status: 0, stdout: "2.1.256 (Claude Code)\n" } }),
    ),
    {
      code: "install-failed",
      message:
        'ClaudeAdapter blocks reads outside the working directory, which needs Claude Code 2.1.257 or later; claude --version gave "2.1.256"',
    },
  );
  assert.equal(
    claudeHostProblem("claude", fakeSpawn({ claude: "missing" }))?.code,
    "install-failed",
  );
});
