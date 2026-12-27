import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { SecurityGuardError } from "#shared/kernel/index.ts";

import {
  assertBwrapRoBindAvailable,
  createProcessTransport,
  snapshotLockTargetIdentities,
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

test("bwrap --ro-bind rejects a child that renames a locked target's parent directory", {
  skip: !bwrapWorks && "bwrap unavailable on this host",
}, async () => {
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
});

test("bwrap --unshare-pid terminates a detached child before it can rename a locked parent after command exit", {
  skip: !bwrapWorks && "bwrap unavailable on this host",
}, async () => {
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
});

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
