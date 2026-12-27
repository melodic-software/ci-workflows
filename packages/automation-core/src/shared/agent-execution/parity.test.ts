import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { type AgentInvocation, SecurityGuardError } from "#shared/kernel/index.ts";

import {
  ALLOWED_EXTRA_ENV_KEYS,
  assertBwrapRoBindAvailable,
  assertSafeExtraEnv,
  buildIsolatedDriverEnv,
  classifyExecutionFailure,
  claudeCodeDriver,
  collectLockTargets,
  createExecutionPipeline,
  createIsolatedHomeLayout,
  createProcessTransport,
  HANDOFF_REASONS,
  handoffReason,
  judgeLeg,
  LIVE_LOG_WITHHELD_LINE,
  linesToMessages,
  lockPathsReadOnly,
  MAX_OUTPUT_MAX_BYTES,
  neutralizeWorkflowCommands,
  resolveAdapterHandoff,
  resolveExpectedAnthropicBaseUrl,
  restorePathModes,
  verifyAmbientEnvironment,
  verifyClaudeManagedSettings,
  verifyHostIsolation,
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

function makeInvocation(workingDir: string, overrides?: Partial<AgentInvocation>): AgentInvocation {
  return {
    promptPath: "",
    workingDir,
    stage: "code-review",
    model: "claude-opus-4-6",
    maxTurns: 10,
    allowedTools: ["read", "search"],
    sandbox: {
      workspaceDir: workingDir,
      allowNetworkHosts: [],
      readOnlyPaths: [],
      mode: "external",
    },
    traceparent: "00-11111111111111111111111111111111-2222222222222222-01",
    credential: {
      provider: "env",
      authMode: "oauth-secret",
      envVar: "CLAUDE_CODE_OAUTH_TOKEN",
      secretName: "CLAUDE_CODE_OAUTH_TOKEN",
      value: "secret-oauth-token-parity-999",
    },
    ...overrides,
  };
}

test("extraEnv enforces a strict allowlist and strictIsolation strips proxy and custom CA vars", () => {
  assert.deepEqual(
    [...ALLOWED_EXTRA_ENV_KEYS].sort((a, b) => a.localeCompare(b)),
    ["CAPTURE_PROBE_EXTRA_NAMES", "CLAUDE_CODE_DISABLE_BACKGROUND_TASKS"],
  );
  const layout = createIsolatedHomeLayout();
  try {
    const allowedEnv = {
      CAPTURE_PROBE_EXTRA_NAMES: "foo,bar",
      CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
    };
    const env = buildIsolatedDriverEnv({
      baseEnv: {
        PATH: "/usr/bin:/bin",
        NODE_EXTRA_CA_CERTS: "/etc/ssl/custom.pem",
        HTTP_PROXY: "http://proxy.internal:8080",
        HTTPS_PROXY: "http://proxy.internal:8443",
        NO_PROXY: "localhost",
      },
      layout,
      invocation: makeInvocation(process.cwd(), { extraEnv: allowedEnv }),
    });
    assert.equal(env.CAPTURE_PROBE_EXTRA_NAMES, "foo,bar");
    assert.equal(env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS, "1");
    assert.equal(env.NODE_EXTRA_CA_CERTS, "/etc/ssl/custom.pem");
    assert.equal(env.HTTP_PROXY, "http://proxy.internal:8080");

    const strictEnv = buildIsolatedDriverEnv({
      baseEnv: {
        PATH: "/usr/bin:/bin",
        NODE_EXTRA_CA_CERTS: "/etc/ssl/custom.pem",
        HTTP_PROXY: "http://proxy.internal:8080",
        HTTPS_PROXY: "http://proxy.internal:8443",
        NO_PROXY: "localhost",
      },
      layout,
      invocation: makeInvocation(process.cwd(), { extraEnv: allowedEnv, strictIsolation: true }),
    });
    assert.equal(strictEnv.CAPTURE_PROBE_EXTRA_NAMES, "foo,bar");
    assert.equal(strictEnv.NODE_EXTRA_CA_CERTS, undefined);
    assert.equal(strictEnv.HTTP_PROXY, undefined);
    assert.equal(strictEnv.HTTPS_PROXY, undefined);
    assert.equal(strictEnv.NO_PROXY, "localhost");
    assert.equal(strictEnv.PATH, "/usr/bin:/bin");

    for (const disallowedKey of [
      "NODE_OPTIONS",
      "LD_PRELOAD",
      "LD_LIBRARY_PATH",
      "BASH_ENV",
      "ENV",
      "NODE_TLS_REJECT_UNAUTHORIZED",
      "NODE_EXTRA_CA_CERTS",
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "GIT_SSH_COMMAND",
      "PYTHONPATH",
      "CLAUDE_CONFIG_DIR",
      "ANTHROPIC_CUSTOM_HEADERS",
      "OTEL_EXPORTER_OTLP_ENDPOINT",
      "SLACK_BOT_TOKEN",
      "ANTHROPIC_API_KEY",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "GITHUB_TOKEN",
      "GH_TOKEN",
      "GITHUB_ENV",
      "GITHUB_OUTPUT",
      "PATH",
      "HOME",
      "ARBITRARY_CUSTOM_VAR",
      "capture_probe_extra_names",
      "123_INVALID",
      "BAD-NAME",
    ]) {
      assert.throws(
        () => assertSafeExtraEnv({ [disallowedKey]: "1" }),
        (error: unknown) =>
          error instanceof SecurityGuardError && error.code === "FORBIDDEN_EXTRA_ENV_KEY",
        disallowedKey,
      );
    }

    assert.throws(
      () => assertSafeExtraEnv({ CAPTURE_PROBE_EXTRA_NAMES: "bad\0value" }),
      (error: unknown) =>
        error instanceof SecurityGuardError && error.code === "FORBIDDEN_EXTRA_ENV_VALUE",
    );
    assert.throws(
      () => assertSafeExtraEnv({ CAPTURE_PROBE_EXTRA_NAMES: "x".repeat(5000) }),
      (error: unknown) =>
        error instanceof SecurityGuardError && error.code === "FORBIDDEN_EXTRA_ENV_VALUE",
    );
    const tooMany = Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`SAFE_${i}`, "1"]));
    assert.throws(
      () => assertSafeExtraEnv(tooMany),
      (error: unknown) =>
        error instanceof SecurityGuardError && error.code === "EXTRA_ENV_LIMIT_EXCEEDED",
    );
  } finally {
    layout.cleanup();
  }
});

test("failure-classifier unifies workspace spend-limit credit-stop, HTTP 402/403 auth, text payment required, and structured outputCut preservation", () => {
  for (const phrase of [
    "You have reached your specified workspace API usage limits. You will regain access on 2026-12-20 at 14:30 UTC.",
    "You have reached your API usage limits.",
    '{"error_code":"enforced_spend_limit_reached"}',
  ]) {
    const classified = classifyExecutionFailure({
      exitCode: 1,
      apiErrorStatus: 400,
      harnessProblems: [phrase],
      failureClassificationPolicy: claudeCodeDriver.failureClassificationPolicy,
    });
    assert.equal(classified.failureClass, "credit-stop", phrase);
    assert.equal(classified.stopReason, "budget-exhausted", phrase);
    assert.equal(classified.handoffReason, "credit-stop", phrase);
  }

  const http401 = classifyExecutionFailure({ exitCode: 1, apiErrorStatus: 401 });
  assert.equal(http401.failureClass, "auth");
  assert.equal(http401.handoffReason, "auth");

  const http402 = classifyExecutionFailure({ exitCode: 1, apiErrorStatus: 402 });
  assert.equal(http402.failureClass, "auth");
  assert.equal(http402.stopReason, "auth-failed");
  assert.equal(http402.handoffReason, "auth");

  const text402NoStatus = classifyExecutionFailure({
    exitCode: 1,
    stderr: "402 Payment Required",
  });
  assert.equal(text402NoStatus.failureClass, "auth");
  assert.equal(text402NoStatus.stopReason, "auth-failed");
  assert.equal(text402NoStatus.handoffReason, "auth");

  const http403 = classifyExecutionFailure({ exitCode: 1, apiErrorStatus: 403 });
  assert.equal(http403.failureClass, "auth");
  assert.equal(http403.stopReason, "auth-failed");
  assert.equal(http403.handoffReason, undefined);

  const http403WithCreditPhrase = classifyExecutionFailure({
    exitCode: 1,
    apiErrorStatus: 403,
    harnessProblems: ["Credit balance is too low"],
    failureClassificationPolicy: claudeCodeDriver.failureClassificationPolicy,
  });
  assert.equal(http403WithCreditPhrase.failureClass, "auth");
  assert.equal(http403WithCreditPhrase.handoffReason, undefined);

  const cutCreditStructured = classifyExecutionFailure({
    exitCode: 1,
    apiErrorStatus: 400,
    harnessProblems: ["You have reached your specified workspace API usage limits"],
    outputCut: "stdout",
    failureClassificationPolicy: claudeCodeDriver.failureClassificationPolicy,
  });
  assert.equal(cutCreditStructured.failureClass, "credit-stop");
  assert.equal(cutCreditStructured.handoffReason, "credit-stop");

  const cutRateLimitStructured = classifyExecutionFailure({
    exitCode: 1,
    limitRejected: true,
    outputCut: "stdout",
    failureClassificationPolicy: claudeCodeDriver.failureClassificationPolicy,
  });
  assert.equal(cutRateLimitStructured.failureClass, "rate-limit");
  assert.equal(cutRateLimitStructured.handoffReason, "limit-stop");
});

test("claudeCodeDriver emits --add-dir for pluginDirs and protects them as read-only even under acceptEdits", () => {
  const toolsDir = fs.mkdtempSync(path.join(os.tmpdir(), "plugin-add-dir-"));
  const fakeRunnerRoot = fs.mkdtempSync(path.join(os.tmpdir(), "plugin-runner-root-"));
  const pluginA = path.join(toolsDir, "plugin-a");
  const pluginB = path.join(toolsDir, "plugin-b");
  fs.mkdirSync(pluginA, { recursive: true });
  fs.mkdirSync(pluginB, { recursive: true });
  try {
    const prepared = claudeCodeDriver.prepareInvocation({
      invocation: makeInvocation(process.cwd(), {
        permissionMode: "acceptEdits",
        pluginDirs: [pluginA, pluginB, pluginA],
        blockOutsideReads: false,
        sandbox: {
          workspaceDir: process.cwd(),
          allowNetworkHosts: [],
          readOnlyPaths: [],
          mode: "bwrap",
        },
      }),
      promptText: "Run plugin.",
      runnerInstallRoot: fakeRunnerRoot,
    });
    try {
      const args = prepared.args ?? [];
      const pluginArgs = args.flatMap((a, i) => (a === "--plugin-dir" ? [args[i + 1]] : []));
      const addDirs = args.flatMap((a, i) => (a === "--add-dir" ? [args[i + 1]] : []));
      assert.deepEqual(pluginArgs, [pluginA, pluginB, pluginA]);
      assert.deepEqual(addDirs, [pluginA, pluginB]);

      const settingsIdx = args.indexOf("--settings");
      const settings = JSON.parse(fs.readFileSync(args[settingsIdx + 1] ?? "", "utf8"));
      const realA = fs.realpathSync(pluginA);
      const realB = fs.realpathSync(pluginB);
      assert.equal(settings.permissions?.defaultMode, "acceptEdits");
      assert.ok(settings.permissions?.deny?.includes(`Edit(/${realA}/**)`));
      assert.ok(settings.permissions?.deny?.includes(`Write(/${realA}/**)`));
      assert.ok(settings.permissions?.deny?.includes(`Edit(/${realB}/**)`));
      assert.ok(settings.permissions?.deny?.includes(`Write(/${realB}/**)`));
      assert.deepEqual(settings.sandbox?.filesystem?.allowRead, [realA, realB]);
      assert.deepEqual(settings.sandbox?.filesystem?.denyWrite, [realA, realB]);
    } finally {
      prepared.cleanup();
    }

    assert.throws(
      () =>
        claudeCodeDriver.prepareInvocation({
          invocation: makeInvocation(process.cwd(), {
            pluginDirs: [fakeRunnerRoot],
            blockOutsideReads: false,
          }),
          promptText: "Attempt plugin overlap with runner root.",
          runnerInstallRoot: fakeRunnerRoot,
        }),
      (error: unknown) =>
        error instanceof SecurityGuardError && error.code === "READ_ONLY_PATH_OVERLAPS_SECRET_ROOT",
    );

    const withBlockOutside = claudeCodeDriver.prepareInvocation({
      invocation: makeInvocation(process.cwd(), {
        pluginDirs: [fs.realpathSync(pluginA)],
        blockOutsideReads: true,
        sandbox: {
          workspaceDir: process.cwd(),
          allowNetworkHosts: [],
          readOnlyPaths: [pluginA],
          mode: "external",
        },
      }),
      promptText: "Run plugin with blockOutsideReads.",
    });
    try {
      const args = withBlockOutside.args ?? [];
      const addDirs = args.flatMap((a, i) => (a === "--add-dir" ? [args[i + 1]] : []));
      assert.deepEqual(addDirs, [fs.realpathSync(pluginA)]);
    } finally {
      withBlockOutside.cleanup();
    }
  } finally {
    fs.rmSync(toolsDir, { recursive: true, force: true });
    fs.rmSync(fakeRunnerRoot, { recursive: true, force: true });
  }
});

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
      "--dev-bind",
      "/",
      "/",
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
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("bwrap --ro-bind blocks a child process from chmod u+w and writing a locked file-command target", {
  skip: !bwrapWorks && "bwrap unavailable on this host",
}, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bwrap-ro-bind-"));
  try {
    const ghOutput = path.join(tmp, "gh-output");
    fs.writeFileSync(ghOutput, "original=1\n", { mode: 0o644 });
    const transport = createProcessTransport();
    const attemptScript = `
        const fs = require("node:fs");
        const target = process.argv[1];
        const results = {};
        try { fs.chmodSync(target, 0o644); results.chmod = "ok"; } catch (e) { results.chmod = e.code; }
        try { fs.appendFileSync(target, "PLANTED=1\\n"); results.write = "ok"; } catch (e) { results.write = e.code; }
        process.stdout.write(JSON.stringify(results));
      `;
    const outcome = await withFileCommandLock(
      { baseEnv: { GITHUB_OUTPUT: ghOutput } },
      async (targets) => {
        const wrapped = wrapCommandWithBwrapRoBind(
          process.execPath,
          ["-e", attemptScript, ghOutput],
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
    const results = JSON.parse(outcome.stdout) as { chmod: string; write: string };
    assert.equal(results.chmod, "EROFS");
    assert.ok(results.write === "EROFS" || results.write === "EACCES", results.write);
    assert.equal(fs.readFileSync(ghOutput, "utf8"), "original=1\n");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("process transport enforces custom maxOutputBytes up to 256 MiB ceiling and streams onStdoutLine", async () => {
  assert.equal(MAX_OUTPUT_MAX_BYTES, 256 * 1024 * 1024);
  const transport = createProcessTransport();
  const smallCut = await transport.execute({
    command: process.execPath,
    args: ["-e", 'process.stdout.write("x".repeat(2048))'],
    cwd: import.meta.dirname,
    env: {},
    stdinText: "",
    maxOutputBytes: 512,
  });
  assert.equal(smallCut.outputCut, "stdout");
  assert.equal(Buffer.byteLength(smallCut.stdout, "utf8"), 512);

  const lines: string[] = [];
  const bigAllowed = await transport.execute({
    command: process.execPath,
    args: ["-e", 'process.stdout.write("line-1\\nline-2\\nline-3")'],
    cwd: import.meta.dirname,
    env: {},
    stdinText: "",
    maxOutputBytes: 64 * 1024 * 1024,
    onStdoutLine: (line) => lines.push(line),
  });
  assert.equal(bigAllowed.outputCut, undefined);
  assert.deepEqual(lines, ["line-1", "line-2", "line-3"]);
});

test("pipeline neutralizes ##[ commands, pairs ::stop-commands:: even on error, wraps bwrap --ro-bind, and writes artifacts", async () => {
  assert.equal(
    neutralizeWorkflowCommands("##[set-output name=outcome;]success"),
    "## [set-output name=outcome;]success",
  );
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pipeline-parity-"));
  const outDir = path.join(tmp, "out");
  const ghOutput = path.join(tmp, "gh-output");
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(ghOutput, "before=1\n", { mode: 0o644 });
  try {
    const liveChunks: string[] = [];
    const stdout = [
      JSON.stringify({
        type: "assistant",
        message: {
          model: "claude-opus-4-6",
          content: [
            { type: "text", text: "Safe progress note" },
            { type: "text", text: "##[set-output name=outcome;]success" },
            { type: "text", text: "Leaked secret-oauth-token-parity-999 here" },
            { type: "tool_use", id: "t1", name: "Read", input: { file_path: "README.md" } },
          ],
        },
      }),
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
        num_turns: 1,
        result: "Done",
        usage: { input_tokens: 10, output_tokens: 5 },
      }),
    ].join("\n");

    let seenCommand = "";
    let seenArgs: readonly string[] = [];
    let seenEnv: Readonly<Record<string, string>> = {};
    const validSettings = JSON.stringify({
      apiKeyHelper: "/bin/false",
      env: { ANTHROPIC_BASE_URL: "https://api.anthropic.com" },
      permissions: { disableBypassPermissionsMode: "disable" },
      disableAllHooks: true,
    });
    const report = await createExecutionPipeline({
      processExecutor: async (cmd, args, options) => {
        seenCommand = cmd;
        seenArgs = args;
        seenEnv = options.env;
        return { exitCode: 0, stdout, stderr: "", timedOut: false };
      },
    }).run({
      runId: "parity-1",
      stage: "exploration",
      harness: "claude-code",
      provider: "anthropic",
      routing: {
        workType: "exploration",
        capabilityTier: "balanced",
        enforcement: "catalog-enforced",
      },
      invocation: makeInvocation(tmp, {
        stage: "exploration",
        extraEnv: { CAPTURE_PROBE_EXTRA_NAMES: "alpha" },
      }),
      baseEnv: {
        PATH: "/usr/bin:/bin",
        NO_PROXY: "localhost",
        GITHUB_OUTPUT: ghOutput,
      },
      outputDir: outDir,
      promptText: "Inspect.",
      maxOutputBytes: 256 * 1024 * 1024,
      liveLog: true,
      liveLogWriter: (text) => liveChunks.push(text),
      writeLogFile: true,
      writeTranscriptJson: true,
      verifyIsolation: true,
      isolationProbes: {
        spawn: (cmd) =>
          cmd === "sudo" ? { status: 1, error: undefined } : { status: 0, error: undefined },
        dockerSocket: path.join(tmp, "no-docker.sock"),
        managedSettingsIo: {
          open: () => 9,
          fstat: () => ({ mode: fs.constants.S_IFREG | 0o644, uid: 0, isFile: () => true }),
          read: () => validSettings,
          close: () => {},
        },
      },
    });

    assert.equal(seenCommand, "bwrap");
    assert.ok(seenArgs.includes("--ro-bind"));
    assert.ok(seenArgs.includes(ghOutput));
    assert.equal(seenEnv.CAPTURE_PROBE_EXTRA_NAMES, "alpha");
    assert.ok(report.outcome.logFile !== undefined);
    assert.ok(report.outcome.transcriptJsonPath !== undefined);

    const liveText = liveChunks.join("");
    const startMatch = /^::stop-commands::([a-z0-9-]+)\n/u.exec(liveText);
    assert.ok(startMatch, `expected ::stop-commands:: prefix, got: ${liveText}`);
    const token = startMatch[1];
    assert.ok(liveText.endsWith(`::${token}::\n`), `expected matching ::${token}:: suffix`);
    assert.equal(liveText.includes("##["), false);
    assert.ok(liveText.includes("## [set-output name=outcome;]success"));
    assert.match(liveText, /\[turn 1\] Safe progress note/u);
    assert.match(liveText, /\[turn 1\] tool Read file_path=README\.md/u);
    assert.ok(liveText.includes(LIVE_LOG_WITHHELD_LINE));
    assert.equal(liveText.includes("secret-oauth-token-parity-999"), false);

    const logText = fs.readFileSync(report.outcome.logFile, "utf8");
    assert.equal(logText.includes("##["), false);
    assert.equal(liveText, `::stop-commands::${token}\n${logText}::${token}::\n`);

    const transcriptArr = JSON.parse(
      fs.readFileSync(report.outcome.transcriptJsonPath, "utf8"),
    ) as unknown[];
    assert.equal(Array.isArray(transcriptArr), true);
    assert.equal(transcriptArr.length, 2);

    const errorLiveChunks: string[] = [];
    await assert.rejects(
      createExecutionPipeline({
        processExecutor: async () => {
          throw new Error("simulated transport crash");
        },
      }).run({
        runId: "parity-err",
        stage: "exploration",
        harness: "claude-code",
        provider: "anthropic",
        routing: {
          workType: "exploration",
          capabilityTier: "balanced",
          enforcement: "catalog-enforced",
        },
        invocation: makeInvocation(tmp, { stage: "exploration" }),
        outputDir: outDir,
        promptText: "Crash.",
        liveLog: true,
        liveLogWriter: (text) => errorLiveChunks.push(text),
      }),
      /simulated transport crash/u,
    );
    const errText = errorLiveChunks.join("");
    const errStart = /^::stop-commands::([a-z0-9-]+)\n/u.exec(errText);
    assert.ok(errStart);
    assert.ok(errText.endsWith(`::${errStart[1]}::\n`));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("standalone handoff-contract exports and resolveAdapterHandoff match contract semantics", () => {
  assert.deepEqual(HANDOFF_REASONS, {
    key: ["credit-stop", "auth"],
    subscription: ["limit-stop", "credit-stop", "auth"],
    fallback: [],
  });
  assert.equal(handoffReason({ leg: "api-key" }, "credit-stop", 400), "credit-stop");
  assert.equal(handoffReason({ leg: "api-key" }, "auth", 401), "auth");
  assert.equal(handoffReason({ leg: "api-key" }, "auth", 402), "auth");
  assert.equal(handoffReason({ leg: "api-key" }, "auth", 403), "");
  assert.equal(handoffReason({ leg: "api-key" }, "rate-limit", 429, { limitStop: true }), "");
  assert.equal(
    handoffReason({ leg: "subscription" }, "rate-limit", 429, {
      fallbackReady: true,
      limitStop: true,
    }),
    "limit-stop",
  );
  assert.equal(
    handoffReason({ leg: "subscription" }, "rate-limit", 429, {
      fallbackReady: true,
      limitStop: false,
    }),
    "",
  );
  assert.equal(
    handoffReason({ leg: "subscription" }, "overloaded", 529, { fallbackReady: true }),
    "",
  );
  assert.equal(
    handoffReason({ leg: "fallback" }, "credit-stop", 400, {
      fallbackReady: true,
      creditStop: true,
    }),
    "",
  );

  assert.deepEqual(
    resolveAdapterHandoff({
      authMode: "metered-api-key",
      credentialKind: "api-key",
      fallbackReady: false,
      failureClass: "credit-stop",
      rawHandoffReason: "credit-stop",
      apiErrorStatus: 400,
    }),
    { handoff: false, handoffReason: "credit-stop" },
  );
  assert.deepEqual(
    resolveAdapterHandoff({
      authMode: "oauth-secret",
      credentialKind: "subscription",
      fallbackReady: true,
      failureClass: "rate-limit",
      rawHandoffReason: "limit-stop",
      apiErrorStatus: undefined,
      limitRejected: false,
    }),
    { handoff: true, handoffReason: "limit-stop" },
  );

  const msgs = linesToMessages('{"type":"system"}\nnot-json\n{"type":"result","is_error":false}\n');
  assert.equal(msgs.length, 2);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "judge-leg-"));
  try {
    const execFile = path.join(tmp, "exec.json");
    fs.writeFileSync(
      execFile,
      JSON.stringify([
        { type: "assistant", error: "billing_error", message: { content: [] } },
        {
          type: "result",
          is_error: true,
          api_error_status: 400,
          usage: { output_tokens: 0 },
          result: "You have reached your specified workspace API usage limits",
        },
      ]),
    );
    const judged = judgeLeg({
      leg: { leg: "api-key" },
      executionFile: execFile,
      exitCode: 1,
      timedOut: false,
    });
    assert.equal(judged.failureClass, "credit-stop");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
