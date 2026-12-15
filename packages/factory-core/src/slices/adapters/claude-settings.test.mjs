import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";

import { buildClaudeArgs, buildClaudeSettings } from "./claude-adapter.mjs";
import { RUNNER_ROOT_SECRET_ENTRIES } from "./runner-root.ts";

const ACTIONS_ENV = Object.freeze({
  GITHUB_ACTIONS: "true",
  RUNNER_ENVIRONMENT: "github-hosted",
  HOME: "/home/runner", // machine-path:allow https://docs.github.com/en/actions/reference/workflows-and-actions/variables
  RUNNER_TEMP: "/home/runner/work/_temp", // machine-path:allow https://docs.github.com/en/actions/reference/workflows-and-actions/variables
});

test("ClaudeAdapter settings turn on the read block and deny the runner root's registration entries to sandboxed commands and the Read tool", () => {
  const settings = buildClaudeSettings({
    env: ACTIONS_ENV,
    findRunnerRoot: () => "/opt/runner",
  });
  const denied = RUNNER_ROOT_SECRET_ENTRIES.map((entry) =>
    path.join("/opt/runner", entry),
  );
  assert.deepEqual(settings, {
    sandbox: {
      enabled: true,
      allowUnsandboxedCommands: false,
      network: { allowedDomains: ["github.com", "api.github.com"] },
      filesystem: { denyRead: denied },
    },
    permissions: {
      blockReadsOutsideWorkingDirectories: true,
      deny: denied.map((file) => `Read(/${file})`),
    },
  });
  assert.deepEqual(buildClaudeSettings({ env: {} }).permissions, {
    blockReadsOutsideWorkingDirectories: true,
  });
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
  assert.equal(settings.sandbox.filesystem.denyRead.length, 7);
});
