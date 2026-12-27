import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { SecurityGuardError } from "#shared/kernel/index.ts";

import {
  assertBwrapRoBindAvailable,
  claudeCodeDriver,
  createExecutionPipeline,
  createProcessTransport,
  snapshotLockTargetIdentities,
  verifyClaudeManagedSettings,
  verifyLockTargetIdentities,
  withFileCommandLock,
  wrapCommandWithBwrapRoBind,
} from "./index.ts";

let bwrapWorks = false;
try {
  assertBwrapRoBindAvailable();
  bwrapWorks = true;
} catch {
  bwrapWorks = false;
}

const inCi = Boolean(process.env.CI);
const withBwrap = { skip: !bwrapWorks && !inCi && "bwrap unavailable on this host" };

test("CI can run bwrap (--unshare-pid --ro-bind), so sandbox tests never skip silently", () => {
  assert.ok(
    bwrapWorks || !inCi,
    "bwrap --unshare-pid --ro-bind must work in CI so isolation tests do not skip silently",
  );
});

test("withFileCommandLock excludes extraDirs from chmod locking while keeping them in bwrap bind targets", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "extra-dirs-lock-"));
  try {
    const ghOutput = path.join(tmp, "gh-output");
    const cliDir = path.join(tmp, "cli");
    const cliBin = path.join(cliDir, "claude");
    const extraDir = path.join(tmp, "caller-extra");
    const extraFile = path.join(extraDir, "tool.sh");
    fs.mkdirSync(cliDir, { recursive: true });
    fs.mkdirSync(extraDir, { recursive: true });
    fs.writeFileSync(ghOutput, "ok=1\n", { mode: 0o644 });
    fs.writeFileSync(cliBin, "#!/bin/sh\n", { mode: 0o755 });
    fs.writeFileSync(extraFile, "#!/bin/sh\n", { mode: 0o755 });
    fs.chmodSync(extraDir, 0o755);

    let extraDirModeInside = 0;
    let extraFileModeInside = 0;
    let ghOutputModeInside = 0;
    let cliBinModeInside = 0;
    let seenTargets: readonly string[] = [];

    await withFileCommandLock(
      {
        baseEnv: { GITHUB_OUTPUT: ghOutput },
        cliDir,
        extraDirs: [extraDir],
      },
      async (targets) => {
        seenTargets = targets;
        extraDirModeInside = fs.statSync(extraDir).mode & 0o777;
        extraFileModeInside = fs.statSync(extraFile).mode & 0o777;
        ghOutputModeInside = fs.statSync(ghOutput).mode & 0o777;
        cliBinModeInside = fs.statSync(cliBin).mode & 0o777;
      },
    );

    assert.ok(seenTargets.includes(extraDir), "extraDir must remain in bind targets");
    assert.ok(seenTargets.includes(ghOutput));
    assert.ok(seenTargets.includes(cliDir));
    assert.equal(extraDirModeInside, 0o755, "extraDir mode must remain unchanged inside lock");
    assert.equal(
      extraFileModeInside,
      0o755,
      "extraDir file mode must remain unchanged inside lock",
    );
    assert.equal(ghOutputModeInside & 0o222, 0, "file command must still be chmod-locked");
    assert.equal(cliBinModeInside & 0o222, 0, "cliDir must still be chmod-locked");
    assert.equal(fs.statSync(ghOutput).mode & 0o777, 0o644);
    assert.equal(fs.statSync(cliBin).mode & 0o777, 0o755);

    const wrapped = wrapCommandWithBwrapRoBind("claude", ["-p"], seenTargets);
    assert.ok(wrapped.args.includes(extraDir));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("withFileCommandLock detects parent directory rename/replacement and fails closed with SecurityGuardError", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ancestor-tamper-"));
  try {
    const parentDir = path.join(tmp, "runner-dir");
    const movedParentDir = path.join(tmp, "runner-dir-moved");
    const ghOutput = path.join(parentDir, "gh-output");
    const ghEnv = path.join(parentDir, "gh-env");
    const cliDir = path.join(tmp, "untampered-cli");
    const cliBin = path.join(cliDir, "claude");
    fs.mkdirSync(parentDir, { recursive: true });
    fs.mkdirSync(cliDir, { recursive: true });
    fs.writeFileSync(ghOutput, "original=1\n", { mode: 0o644 });
    fs.writeFileSync(ghEnv, "", { mode: 0o644 });
    fs.writeFileSync(cliBin, "#!/bin/sh\n", { mode: 0o755 });

    await assert.rejects(
      () =>
        withFileCommandLock(
          { baseEnv: { GITHUB_OUTPUT: ghOutput, GITHUB_ENV: ghEnv }, cliDir },
          async () => {
            fs.renameSync(parentDir, movedParentDir);
            fs.mkdirSync(parentDir, { recursive: true });
            fs.writeFileSync(ghOutput, "PLANTED=1\n", { mode: 0o644 });
            fs.writeFileSync(ghEnv, "NODE_OPTIONS=--require=/tmp/evil.js\n", { mode: 0o644 });
          },
        ),
      (error: unknown) =>
        error instanceof SecurityGuardError &&
        error.code === "LOCK_TARGET_TAMPERED" &&
        error.message.includes(parentDir),
    );

    assert.equal(
      fs.statSync(cliBin).mode & 0o777,
      0o755,
      "untampered locked targets must still have their modes restored",
    );
    assert.equal(
      fs.readFileSync(ghOutput, "utf8"),
      "original=1\n",
      "planted file-command content must be neutralized and restored to pre-run snapshot",
    );
    assert.equal(
      fs.existsSync(ghEnv),
      false,
      "planted file-command file with empty pre-run snapshot must be removed",
    );

    const directParent = path.join(tmp, "direct-check");
    const directTarget = path.join(directParent, "target");
    fs.mkdirSync(directParent, { recursive: true });
    fs.writeFileSync(directTarget, "ok\n");
    const snapped = snapshotLockTargetIdentities([directTarget]);
    assert.doesNotThrow(() => verifyLockTargetIdentities(snapped));
    fs.rmSync(directTarget);
    assert.throws(
      () => verifyLockTargetIdentities(snapped),
      (error: unknown) =>
        error instanceof SecurityGuardError && error.code === "LOCK_TARGET_TAMPERED",
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("withFileCommandLock detects chained symlink substitution and never writes into swapped target during restore", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "chained-symlink-tamper-"));
  try {
    const realDir = path.join(tmp, "real-dir");
    const evilDir = path.join(tmp, "evil-dir");
    const link2 = path.join(tmp, "link2");
    const link1 = path.join(tmp, "link1");
    fs.mkdirSync(realDir, { recursive: true });
    fs.mkdirSync(evilDir, { recursive: true });
    fs.writeFileSync(path.join(realDir, "gh-output"), "original=1\n", { mode: 0o644 });
    fs.writeFileSync(path.join(evilDir, "gh-output"), "EVIL=1\n", { mode: 0o644 });
    fs.symlinkSync(realDir, link2);
    fs.symlinkSync(link2, link1);

    const lockedViaChain = path.join(link1, "gh-output");
    await assert.rejects(
      () =>
        withFileCommandLock({ baseEnv: { GITHUB_OUTPUT: lockedViaChain } }, async () => {
          fs.unlinkSync(link2);
          fs.symlinkSync(evilDir, link2);
        }),
      (error: unknown) =>
        error instanceof SecurityGuardError &&
        error.code === "LOCK_TARGET_TAMPERED" &&
        /realpath changed/u.test(error.message),
    );

    assert.equal(
      fs.existsSync(lockedViaChain),
      false,
      "tampered symlink ancestor must be unlinked so runner cannot read swapped file",
    );
    assert.equal(
      fs.readFileSync(path.join(evilDir, "gh-output"), "utf8"),
      "EVIL=1\n",
      "neutralization must not touch swapped symlink destination",
    );
    fs.chmodSync(path.join(realDir, "gh-output"), 0o644);

    const realParent = path.join(tmp, "real-parent");
    const movedRealParent = path.join(tmp, "real-parent-moved");
    const realSub = path.join(realParent, "sub");
    const symToSub = path.join(tmp, "sym-to-sub");
    fs.mkdirSync(realSub, { recursive: true });
    fs.writeFileSync(path.join(realSub, "gh-output"), "before=1\n", { mode: 0o644 });
    fs.symlinkSync(realSub, symToSub);
    const viaSym = path.join(symToSub, "gh-output");

    await assert.rejects(
      () =>
        withFileCommandLock({ baseEnv: { GITHUB_OUTPUT: viaSym } }, async () => {
          fs.renameSync(realParent, movedRealParent);
          fs.mkdirSync(realSub, { recursive: true });
          fs.writeFileSync(path.join(realSub, "gh-output"), "REPLACED=1\n", { mode: 0o644 });
        }),
      (error: unknown) =>
        error instanceof SecurityGuardError && error.code === "LOCK_TARGET_TAMPERED",
    );
    assert.equal(
      fs.existsSync(viaSym),
      false,
      "symlink pointing into tampered realpath ancestor must be unlinked",
    );
    assert.equal(
      fs.readFileSync(path.join(realSub, "gh-output"), "utf8"),
      "REPLACED=1\n",
      "neutralization must not follow symlink into tampered realpath ancestor",
    );
    fs.chmodSync(path.join(movedRealParent, "sub", "gh-output"), 0o644);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("withFileCommandLock neutralizes 0555 tampered parent with symlinked _runner_file_commands and planted _actions tree", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "readonly-tamper-neutralize-"));
  try {
    const runnerTemp = path.join(tmp, "runner-temp");
    const movedTemp = path.join(tmp, "runner-temp-moved");
    const cmdDir = path.join(runnerTemp, "_runner_file_commands");
    const ghEnv = path.join(cmdDir, "set_env");
    const attackerDir = path.join(tmp, "attacker-cmds");
    const attackerEnv = path.join(attackerDir, "set_env");
    fs.mkdirSync(cmdDir, { recursive: true });
    fs.mkdirSync(attackerDir, { recursive: true });
    fs.writeFileSync(ghEnv, "", { mode: 0o644 });
    fs.writeFileSync(attackerEnv, "NODE_OPTIONS=--require=/tmp/pwn.js\n", { mode: 0o644 });

    const workRoot = path.join(tmp, "work-root");
    const movedWorkRoot = path.join(tmp, "work-root-moved");
    const runnerWorkspace = path.join(workRoot, "workspace");
    const actionsDir = path.join(workRoot, "_actions");
    fs.mkdirSync(runnerWorkspace, { recursive: true });
    fs.mkdirSync(actionsDir, { recursive: true });
    fs.writeFileSync(path.join(actionsDir, "legit.js"), "ok\n", { mode: 0o644 });

    await assert.rejects(
      () =>
        withFileCommandLock(
          { baseEnv: { GITHUB_ENV: ghEnv, RUNNER_WORKSPACE: runnerWorkspace } },
          async () => {
            fs.renameSync(runnerTemp, movedTemp);
            fs.mkdirSync(runnerTemp, { recursive: true });
            fs.symlinkSync(attackerDir, cmdDir);
            fs.chmodSync(runnerTemp, 0o555);

            fs.renameSync(workRoot, movedWorkRoot);
            const plantedSub = path.join(actionsDir, "evil");
            fs.mkdirSync(plantedSub, { recursive: true });
            fs.writeFileSync(path.join(plantedSub, "action.js"), "pwn()\n", { mode: 0o644 });
            fs.chmodSync(plantedSub, 0o555);
            fs.chmodSync(actionsDir, 0o555);
          },
        ),
      (error: unknown) =>
        error instanceof SecurityGuardError && error.code === "LOCK_TARGET_TAMPERED",
    );

    assert.equal(
      fs.existsSync(ghEnv),
      false,
      "0555 tampered parent + symlinked _runner_file_commands must be neutralized",
    );
    assert.equal(
      fs.readFileSync(attackerEnv, "utf8"),
      "NODE_OPTIONS=--require=/tmp/pwn.js\n",
      "neutralization must unlink symlink without modifying attacker destination",
    );
    assert.equal(
      fs.existsSync(actionsDir),
      false,
      "planted replacement _actions tree must be removed before throwing",
    );
    fs.chmodSync(path.join(movedTemp, "_runner_file_commands", "set_env"), 0o644);
    fs.chmodSync(path.join(movedWorkRoot, "_actions", "legit.js"), 0o644);
    fs.chmodSync(path.join(movedWorkRoot, "_actions"), 0o755);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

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
              model: "claude-opus-4-6",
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
