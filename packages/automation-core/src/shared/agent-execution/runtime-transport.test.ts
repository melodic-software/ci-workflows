import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { SecurityGuardError } from "#shared/kernel/index.ts";

import {
  claudeCodeDriver,
  createExecutionPipeline,
  createProcessTransport,
  verifyClaudeManagedSettings,
  withFileCommandLock,
  wrapCommandWithBwrapRoBind,
} from "./index.ts";
import { TEST_MODELS } from "./invocation-models.fixture.ts";
import { withBwrap } from "./runtime-isolation-guard.fixture.ts";

test("verifyClaudeManagedSettings restricts LANE_LOOPBACK_BASE_URL to metered-api-key credentials only", () => {
  const loopbackUrl = "http://127.0.0.1:4321";
  const loopbackSettings = JSON.stringify({
    apiKeyHelper: "/bin/false",
    env: { ANTHROPIC_BASE_URL: loopbackUrl },
    permissions: { disableBypassPermissionsMode: "disable" },
    allowManagedHooksOnly: true,
  });
  const loopbackIo = {
    open: () => 42,
    fstat: () => ({ mode: fs.constants.S_IFREG | 0o644, uid: 0, isFile: () => true }),
    read: () => loopbackSettings,
    close: () => {},
  };

  assert.doesNotThrow(() =>
    claudeCodeDriver.verifyManagedSettings?.({
      authMode: "metered-api-key",
      env: { LANE_LOOPBACK_BASE_URL: loopbackUrl },
      io: loopbackIo,
    }),
  );

  for (const disallowedAuthMode of ["oauth-secret", "self-hosted-none", undefined] as const) {
    assert.throws(
      () =>
        claudeCodeDriver.verifyManagedSettings?.({
          authMode: disallowedAuthMode,
          env: { LANE_LOOPBACK_BASE_URL: loopbackUrl },
          io: loopbackIo,
        }),
      (error: unknown) =>
        error instanceof SecurityGuardError &&
        error.code === "LOOPBACK_BASE_URL_FORBIDDEN_FOR_AUTH_MODE",
      String(disallowedAuthMode),
    );
  }

  assert.throws(
    () =>
      verifyClaudeManagedSettings("/etc/claude-code/managed-settings.json", {
        ...loopbackIo,
        loopbackBaseUrl: loopbackUrl,
      }),
    (error: unknown) =>
      error instanceof SecurityGuardError &&
      error.code === "LOOPBACK_BASE_URL_FORBIDDEN_FOR_AUTH_MODE",
  );
});

test("createExecutionPipeline refuses LANE_LOOPBACK_BASE_URL for subscription and fallback credentials under verifyIsolation", async () => {
  const loopbackUrl = "http://127.0.0.1:4321";
  const loopbackSettings = JSON.stringify({
    apiKeyHelper: "/bin/false",
    env: { ANTHROPIC_BASE_URL: loopbackUrl },
    permissions: { disableBypassPermissionsMode: "disable" },
    allowManagedHooksOnly: true,
  });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pipeline-loopback-auth-"));
  try {
    const pipeline = createExecutionPipeline();
    for (const secretName of ["CLAUDE_CODE_OAUTH_TOKEN", "FALLBACK_CLAUDE_CODE_OAUTH_TOKEN"]) {
      await assert.rejects(
        () =>
          pipeline.run({
            runId: `loopback-${secretName}`,
            stage: "code-review",
            harness: "claude-code",
            routing: {
              workType: "review",
              capabilityTier: "balanced",
              enforcement: "catalog-enforced",
            },
            outputDir: path.join(tmp, secretName),
            promptText: "Review.",
            baseEnv: { PATH: "/usr/bin", LANE_LOOPBACK_BASE_URL: loopbackUrl },
            verifyIsolation: true,
            lockFileCommands: false,
            isolationProbes: {
              spawn: (cmd) =>
                cmd === "sudo" ? { status: 1, error: undefined } : { status: 0, error: undefined },
              dockerSocket: path.join(tmp, "absent.sock"),
              managedSettingsIo: {
                open: () => 42,
                fstat: () => ({ mode: fs.constants.S_IFREG | 0o644, uid: 0, isFile: () => true }),
                read: () => loopbackSettings,
                close: () => {},
              },
            },
            invocation: {
              promptPath: "",
              workingDir: tmp,
              stage: "code-review",
              model: TEST_MODELS.claude,
              maxTurns: 5,
              allowedTools: ["read"],
              sandbox: {
                workspaceDir: tmp,
                allowNetworkHosts: [],
                readOnlyPaths: [],
                mode: "external",
              },
              traceparent: "00-11111111111111111111111111111111-2222222222222222-01",
              credential: {
                provider: "env",
                authMode: "oauth-secret",
                envVar: "CLAUDE_CODE_OAUTH_TOKEN",
                secretName,
                value: "oauth-secret-test-value-1234",
              },
            },
          }),
        (error: unknown) =>
          error instanceof SecurityGuardError &&
          error.code === "LOOPBACK_BASE_URL_FORBIDDEN_FOR_AUTH_MODE",
        secretName,
      );
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test(
  "bwrap --ro-bind rejects a child that renames a locked target's parent directory",
  withBwrap,
  async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bwrap-parent-rename-"));
    try {
      const parentDir = path.join(tmp, "parent");
      const movedParentDir = path.join(tmp, "parent-moved");
      const ghOutput = path.join(parentDir, "gh-output");
      fs.mkdirSync(parentDir, { recursive: true });
      fs.writeFileSync(ghOutput, "original=1\n", { mode: 0o644 });

      const transport = createProcessTransport();
      const tamperScript = `
        const fs = require("node:fs");
        const [parentDir, movedDir, target] = process.argv.slice(1);
        fs.renameSync(parentDir, movedDir);
        fs.mkdirSync(parentDir, { recursive: true });
        fs.writeFileSync(target, "PLANTED=1\\n");
      `;

      await assert.rejects(
        () =>
          withFileCommandLock({ baseEnv: { GITHUB_OUTPUT: ghOutput } }, async (targets) => {
            const wrapped = wrapCommandWithBwrapRoBind(
              process.execPath,
              ["-e", tamperScript, parentDir, movedParentDir, ghOutput],
              targets,
            );
            return transport.execute({
              command: wrapped.command,
              args: wrapped.args,
              cwd: tmp,
              env: { PATH: process.env.PATH ?? "" },
              stdinText: "",
            });
          }),
        (error: unknown) =>
          error instanceof SecurityGuardError && error.code === "LOCK_TARGET_TAMPERED",
      );
      assert.equal(
        fs.readFileSync(ghOutput, "utf8"),
        "original=1\n",
        "bwrap parent-rename planted file must be neutralized before throwing",
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  },
);

test(
  "bwrap --unshare-pid terminates a detached child before it can rename a locked parent after command exit",
  withBwrap,
  async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bwrap-detached-child-"));
    try {
      const parentDir = path.join(tmp, "parent");
      const movedParentDir = path.join(tmp, "parent-moved");
      const ghOutput = path.join(parentDir, "gh-output");
      fs.mkdirSync(parentDir, { recursive: true });
      fs.writeFileSync(ghOutput, "original=1\n", { mode: 0o644 });

      const transport = createProcessTransport();
      const delayedTamper = `
        const fs = require("node:fs");
        const [parentDir, movedDir, target] = process.argv.slice(1);
        setTimeout(() => {
          fs.renameSync(parentDir, movedDir);
          fs.mkdirSync(parentDir, { recursive: true });
          fs.writeFileSync(target, "DETACHED_PLANTED=1\\n");
        }, 120);
      `;
      const spawnerScript = `
        const { spawn } = require("node:child_process");
        const [delayedCode, parentDir, movedDir, target] = process.argv.slice(1);
        const child = spawn(process.execPath, ["-e", delayedCode, parentDir, movedDir, target], {
          detached: true,
          stdio: "ignore",
        });
        child.unref();
      `;

      const outcome = await withFileCommandLock(
        { baseEnv: { GITHUB_OUTPUT: ghOutput } },
        async (targets) => {
          const wrapped = wrapCommandWithBwrapRoBind(
            process.execPath,
            ["-e", spawnerScript, delayedTamper, parentDir, movedParentDir, ghOutput],
            targets,
          );
          return transport.execute({
            command: wrapped.command,
            args: wrapped.args,
            cwd: tmp,
            env: { PATH: process.env.PATH ?? "" },
            stdinText: "",
          });
        },
      );
      assert.equal(outcome.exitCode, 0);
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal(
        fs.existsSync(movedParentDir),
        false,
        "detached grandchild must be killed when bwrap PID namespace exits",
      );
      assert.equal(fs.readFileSync(ghOutput, "utf8"), "original=1\n");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  },
);

test("process transport catches throwing onStdoutLine callbacks, disables live logging, resolves cleanly, and runs finally cleanup", async () => {
  const transport = createProcessTransport();
  let calls = 0;
  let cleanupRan = false;
  let response: Awaited<ReturnType<typeof transport.execute>> | undefined;

  try {
    response = await transport.execute({
      command: process.execPath,
      args: ["-e", 'process.stdout.write("line-1\\nline-2\\nline-3\\n")'],
      cwd: import.meta.dirname,
      env: {},
      stdinText: "",
      onStdoutLine: () => {
        calls += 1;
        throw new Error("live log sink crashed");
      },
    });
  } finally {
    cleanupRan = true;
  }

  assert.equal(cleanupRan, true);
  assert.equal(calls, 1, "onStdoutLine must be disabled after the first failure");
  assert.equal(response?.exitCode, 0);
  assert.equal(response?.stdout, "line-1\nline-2\nline-3\n");

  let flushCalls = 0;
  let flushCleanupRan = false;
  let flushResponse: Awaited<ReturnType<typeof transport.execute>> | undefined;
  try {
    flushResponse = await transport.execute({
      command: process.execPath,
      args: ["-e", 'process.stdout.write("unterminated-final-line")'],
      cwd: import.meta.dirname,
      env: {},
      stdinText: "",
      onStdoutLine: () => {
        flushCalls += 1;
        throw new Error("flush sink crashed");
      },
    });
  } finally {
    flushCleanupRan = true;
  }
  assert.equal(flushCleanupRan, true);
  assert.equal(flushCalls, 1);
  assert.equal(flushResponse?.exitCode, 0);
  assert.equal(flushResponse?.stdout, "unterminated-final-line");
});
