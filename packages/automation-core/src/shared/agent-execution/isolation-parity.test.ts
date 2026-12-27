import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { SecurityGuardError } from "#shared/kernel/index.ts";

import {
  assertBwrapRoBindAvailable,
  collectLockTargets,
  lockPathsReadOnly,
  resolveExpectedAnthropicBaseUrl,
  restorePathModes,
  verifyAmbientEnvironment,
  verifyClaudeManagedSettings,
  verifyHostIsolation,
  withFileCommandLock,
  wrapCommandWithBwrapRoBind,
} from "./index.ts";

test("runtime-isolation verifies ambient env, managed settings, sudo/docker/bwrap/socat, bwrap --ro-bind wrapping, and locks/restores file commands", async () => {
  for (const key of [
    "NODE_OPTIONS",
    "LD_PRELOAD",
    "LD_LIBRARY_PATH",
    "BASH_ENV",
    "NODE_TLS_REJECT_UNAUTHORIZED",
    "NODE_EXTRA_CA_CERTS",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "CUSTOM_PROXY",
  ]) {
    assert.throws(
      () => verifyAmbientEnvironment({ [key]: "1", PATH: "/usr/bin" }),
      (error: unknown) =>
        error instanceof SecurityGuardError && error.code === "UNSAFE_AMBIENT_ENVIRONMENT",
      key,
    );
  }
  assert.doesNotThrow(() => verifyAmbientEnvironment({ PATH: "/usr/bin", NO_PROXY: "localhost" }));

  assert.deepEqual(resolveExpectedAnthropicBaseUrl(""), { baseUrl: "https://api.anthropic.com" });
  assert.deepEqual(resolveExpectedAnthropicBaseUrl("http://127.0.0.1:4321"), {
    baseUrl: "http://127.0.0.1:4321",
  });
  assert.deepEqual(resolveExpectedAnthropicBaseUrl("http://[::1]:4321"), {
    baseUrl: "http://[::1]:4321",
  });
  assert.ok(resolveExpectedAnthropicBaseUrl("http://evil.example:4321").problem !== undefined);

  const validSettings = JSON.stringify({
    apiKeyHelper: "/bin/false",
    env: { ANTHROPIC_BASE_URL: "https://api.anthropic.com" },
    permissions: { disableBypassPermissionsMode: "disable" },
    allowManagedHooksOnly: true,
  });
  const okIo = {
    open: () => 42,
    fstat: () => ({ mode: fs.constants.S_IFREG | 0o644, uid: 0, isFile: () => true }),
    read: () => validSettings,
    close: () => {},
  };
  assert.doesNotThrow(() =>
    verifyClaudeManagedSettings("/etc/claude-code/managed-settings.json", okIo),
  );
  assert.throws(
    () =>
      verifyClaudeManagedSettings("/etc/claude-code/managed-settings.json", {
        ...okIo,
        fstat: () => ({ mode: fs.constants.S_IFREG | 0o644, uid: 1000, isFile: () => true }),
      }),
    /not owned by root/u,
  );
  assert.throws(
    () =>
      verifyClaudeManagedSettings("/etc/claude-code/managed-settings.json", {
        ...okIo,
        fstat: () => ({ mode: fs.constants.S_IFREG | 0o664, uid: 0, isFile: () => true }),
      }),
    /writable by group or others/u,
  );
  assert.throws(
    () =>
      verifyClaudeManagedSettings("/etc/claude-code/managed-settings.json", {
        ...okIo,
        open: () => {
          const err = new Error("symlink") as NodeJS.ErrnoException;
          err.code = "ELOOP";
          throw err;
        },
      }),
    /must not be a symbolic link/u,
  );

  const wrapped = wrapCommandWithBwrapRoBind("claude", ["-p"], ["/tmp/gh-out", "/tmp/cli"]);
  assert.deepEqual(wrapped, {
    command: "bwrap",
    args: [
      "--die-with-parent",
      "--unshare-pid",
      "--dev-bind",
      "/",
      "/",
      "--proc",
      "/proc",
      "--ro-bind",
      "/tmp/gh-out",
      "/tmp/gh-out",
      "--ro-bind",
      "/tmp/cli",
      "/tmp/cli",
      "--",
      "claude",
      "-p",
    ],
  });
  assert.throws(
    () =>
      assertBwrapRoBindAvailable(() => ({
        status: null,
        error: Object.assign(new Error("ENOENT"), { code: "ENOENT" }),
      })),
    (error: unknown) => error instanceof SecurityGuardError && error.code === "BWRAP_UNAVAILABLE",
  );

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "isolation-parity-"));
  try {
    const fakeSocket = path.join(tmp, "docker.sock");
    fs.writeFileSync(fakeSocket, "");
    const cleanSpawn = (cmd: string) =>
      cmd === "sudo" ? { status: 1, error: undefined } : { status: 0, error: undefined };

    assert.throws(
      () =>
        verifyHostIsolation({
          env: { PATH: "/usr/bin" },
          spawn: (cmd) =>
            cmd === "sudo" ? { status: 0, error: undefined } : { status: 0, error: undefined },
          dockerSocket: path.join(tmp, "absent.sock"),
        }),
      (error: unknown) => error instanceof SecurityGuardError && error.code === "SUDO_AVAILABLE",
    );
    assert.throws(
      () =>
        verifyHostIsolation({
          env: { PATH: "/usr/bin" },
          spawn: cleanSpawn,
          dockerSocket: fakeSocket,
        }),
      (error: unknown) =>
        error instanceof SecurityGuardError && error.code === "DOCKER_SOCKET_WRITABLE",
    );
    assert.throws(
      () =>
        verifyHostIsolation({
          env: { PATH: "/usr/bin" },
          spawn: (cmd) =>
            cmd === "bwrap"
              ? { status: null, error: Object.assign(new Error("missing"), { code: "ENOENT" }) }
              : cleanSpawn(cmd),
          dockerSocket: path.join(tmp, "absent.sock"),
        }),
      (error: unknown) => error instanceof SecurityGuardError && error.code === "BWRAP_UNAVAILABLE",
    );
    assert.throws(
      () =>
        verifyHostIsolation({
          env: { PATH: "/usr/bin" },
          spawn: (cmd) => (cmd === "socat" ? { status: 1, error: undefined } : cleanSpawn(cmd)),
          dockerSocket: path.join(tmp, "absent.sock"),
          checkSocat: true,
        }),
      (error: unknown) => error instanceof SecurityGuardError && error.code === "SOCAT_UNAVAILABLE",
    );
    assert.doesNotThrow(() =>
      verifyHostIsolation({
        env: { PATH: "/usr/bin" },
        spawn: cleanSpawn,
        dockerSocket: path.join(tmp, "absent.sock"),
        checkSocat: true,
        managedSettingsValidator: () =>
          verifyClaudeManagedSettings("/etc/claude-code/managed-settings.json", okIo),
      }),
    );

    const ghEnv = path.join(tmp, "gh-env");
    const ghOutput = path.join(tmp, "gh-output");
    const cliDir = path.join(tmp, "cli");
    const cliBin = path.join(cliDir, "claude");
    const runnerWork = path.join(tmp, "runner", "workspace");
    const actionsDir = path.join(tmp, "runner", "_actions");
    fs.mkdirSync(cliDir, { recursive: true });
    fs.mkdirSync(runnerWork, { recursive: true });
    fs.mkdirSync(actionsDir, { recursive: true });
    fs.writeFileSync(ghEnv, "SAFE=1\n", { mode: 0o644 });
    fs.writeFileSync(ghOutput, "a=b\n", { mode: 0o644 });
    fs.writeFileSync(cliBin, "#!/bin/sh\n", { mode: 0o755 });
    fs.writeFileSync(path.join(actionsDir, "action.js"), "ok\n", { mode: 0o644 });

    let modeInside = 0;
    let cliModeInside = 0;
    let actionsModeInside = 0;
    let passedTargets: readonly string[] = [];
    await withFileCommandLock(
      {
        baseEnv: {
          GITHUB_ENV: ghEnv,
          GITHUB_OUTPUT: ghOutput,
          RUNNER_WORKSPACE: runnerWork,
        },
        cliDir,
      },
      async (targets) => {
        passedTargets = targets;
        modeInside = fs.statSync(ghOutput).mode & 0o777;
        cliModeInside = fs.statSync(cliBin).mode & 0o777;
        actionsModeInside = fs.statSync(path.join(actionsDir, "action.js")).mode & 0o777;
      },
    );
    assert.ok(passedTargets.includes(ghOutput));
    assert.ok(passedTargets.includes(cliDir));
    assert.ok(passedTargets.includes(actionsDir));
    assert.equal(modeInside & 0o222, 0);
    assert.equal(cliModeInside & 0o222, 0);
    assert.equal(actionsModeInside & 0o222, 0);
    assert.equal(fs.statSync(ghOutput).mode & 0o777, 0o644);
    assert.equal(fs.statSync(cliBin).mode & 0o777, 0o755);
    assert.equal(fs.readFileSync(ghEnv, "utf8"), "SAFE=1\n");

    assert.throws(
      () =>
        collectLockTargets({
          baseEnv: {},
          snapshots: [],
          extraDirs: [path.join(tmp, "does-not-exist")],
        }),
      (error: unknown) =>
        error instanceof SecurityGuardError &&
        error.code === "LOCK_TARGET_MISSING" &&
        /read-only-paths entries do not exist/u.test(error.message),
    );
    assert.throws(
      () =>
        collectLockTargets({
          baseEnv: {},
          snapshots: [],
          cliDir: path.join(tmp, "missing-cli-dir"),
        }),
      (error: unknown) =>
        error instanceof SecurityGuardError && error.code === "LOCK_TARGET_MISSING",
    );
    assert.deepEqual(
      collectLockTargets({
        baseEnv: { RUNNER_WORKSPACE: path.join(tmp, "absent-runner", "work") },
        snapshots: [],
      }),
      [],
    );

    const fileA = path.join(tmp, "rollback-a");
    const fileB = path.join(tmp, "rollback-b");
    const fileC = path.join(tmp, "rollback-c");
    fs.writeFileSync(fileA, "a", { mode: 0o644 });
    fs.writeFileSync(fileB, "b", { mode: 0o644 });
    fs.writeFileSync(fileC, "c", { mode: 0o644 });

    const lockCalls: string[] = [];
    assert.throws(
      () =>
        lockPathsReadOnly([fileA, fileB], (target, mode) => {
          lockCalls.push(`${target}:${mode.toString(8)}`);
          if (target === fileB) {
            throw Object.assign(new Error("EPERM"), { code: "EPERM" });
          }
          fs.chmodSync(target, mode);
        }),
      /EPERM/u,
    );
    assert.equal(fs.statSync(fileA).mode & 0o777, 0o644);
    assert.equal(lockCalls.filter((entry) => entry.startsWith(`${fileB}:`)).length, 1);

    const saved = lockPathsReadOnly([fileA, fileB, fileC]);
    assert.equal(fs.statSync(fileA).mode & 0o222, 0);
    assert.equal(fs.statSync(fileB).mode & 0o222, 0);
    assert.equal(fs.statSync(fileC).mode & 0o222, 0);
    assert.throws(
      () =>
        restorePathModes(saved, (target, mode) => {
          if (target === fileB) {
            throw Object.assign(new Error("EPERM on B"), { code: "EPERM" });
          }
          fs.chmodSync(target, mode);
        }),
      /EPERM on B/u,
    );
    assert.equal(fs.statSync(fileA).mode & 0o777, 0o644);
    assert.equal(fs.statSync(fileC).mode & 0o777, 0o644);
    fs.chmodSync(fileB, 0o644);

    const alreadyReadOnly = path.join(tmp, "already-ro");
    fs.writeFileSync(alreadyReadOnly, "ro", { mode: 0o444 });
    let chmodCallsOnSkipped = 0;
    const skippedSaved = lockPathsReadOnly(
      [alreadyReadOnly, fileA],
      () => {
        chmodCallsOnSkipped += 1;
        throw Object.assign(new Error("should not chmod"), { code: "EPERM" });
      },
      (fs.lstatSync(fileA).uid ?? 0) + 1,
    );
    assert.equal(chmodCallsOnSkipped, 0);
    assert.deepEqual(skippedSaved, []);
    fs.chmodSync(alreadyReadOnly, 0o644);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
