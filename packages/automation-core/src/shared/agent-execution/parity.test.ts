import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { SecurityGuardError } from "#shared/kernel/index.ts";

import {
  ALLOWED_EXTRA_ENV_KEYS,
  assertSafeExtraEnv,
  buildIsolatedDriverEnv,
  classifyExecutionFailure,
  claudeCodeDriver,
  createIsolatedHomeLayout,
} from "./index.ts";
import { makeInvocation } from "./parity.fixture.ts";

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

  const text402NoStatus = classifyExecutionFailure({ exitCode: 1, stderr: "402 Payment Required" });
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

test("claudeCodeDriver emits --add-dir for pluginDirs and limits edits to the repository in auto mode", () => {
  const toolsDir = fs.mkdtempSync(path.join(os.tmpdir(), "plugin-add-dir-"));
  const fakeRunnerRoot = fs.mkdtempSync(path.join(os.tmpdir(), "plugin-runner-root-"));
  const pluginA = path.join(toolsDir, "plugin-a");
  const pluginB = path.join(toolsDir, "plugin-b");
  fs.mkdirSync(pluginA, { recursive: true });
  fs.mkdirSync(pluginB, { recursive: true });
  try {
    const prepared = claudeCodeDriver.prepareInvocation({
      invocation: makeInvocation(process.cwd(), {
        permissionMode: "auto",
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
      assert.equal(settings.permissions?.defaultMode, "auto");
      assert.equal(settings.permissions?.blockWritesOutsideWorkingDirectories, true);
      assert.ok(settings.permissions?.deny?.includes(`Edit(/${realA}/**)`));
      assert.ok(settings.permissions?.deny?.includes(`Write(/${realA}/**)`));
      assert.ok(settings.permissions?.deny?.includes(`Edit(/${realB}/**)`));
      assert.ok(settings.permissions?.deny?.includes(`Write(/${realB}/**)`));
      assert.deepEqual(settings.sandbox?.filesystem?.allowRead, [realA, realB]);
      for (const dir of [realA, realB]) {
        assert.ok(settings.sandbox?.filesystem?.denyWrite.includes(dir));
      }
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

    const checkoutDir = fs.mkdtempSync(path.join(os.tmpdir(), "in-checkout-plugin-"));
    const localPlugin = path.join(checkoutDir, "plugins", "local");
    fs.mkdirSync(localPlugin, { recursive: true });
    try {
      const mixedPrepared = claudeCodeDriver.prepareInvocation({
        invocation: makeInvocation(checkoutDir, {
          permissionMode: "acceptEdits",
          pluginDirs: [".", "plugins/local", pluginA],
          blockOutsideReads: false,
          sandbox: {
            workspaceDir: checkoutDir,
            allowNetworkHosts: [],
            readOnlyPaths: [],
            mode: "bwrap",
          },
        }),
        promptText: "Edit in-checkout plugin while keeping external plugin read-only.",
        runnerInstallRoot: fakeRunnerRoot,
      });
      try {
        const args = mixedPrepared.args ?? [];
        const settingsIdx = args.indexOf("--settings");
        const settings = JSON.parse(fs.readFileSync(args[settingsIdx + 1] ?? "", "utf8"));
        const realA = fs.realpathSync(pluginA);
        const realCheckout = fs.realpathSync(checkoutDir);
        const realLocal = fs.realpathSync(localPlugin);
        assert.ok(settings.permissions?.deny?.includes(`Edit(/${realA}/**)`));
        assert.ok(settings.permissions?.deny?.includes(`Write(/${realA}/**)`));
        assert.equal(settings.permissions?.deny?.includes(`Edit(/${realCheckout}/**)`), false);
        assert.equal(settings.permissions?.deny?.includes(`Edit(/${realLocal}/**)`), false);
        const { denyWrite } = settings.sandbox.filesystem;
        assert.ok(denyWrite.includes(realA));
        assert.equal(denyWrite.includes(realCheckout), false);
        assert.equal(denyWrite.includes(realLocal), false);
      } finally {
        mixedPrepared.cleanup();
      }

      const subWorkDir = path.join(checkoutDir, "packages", "app");
      fs.mkdirSync(subWorkDir, { recursive: true });
      assert.throws(
        () =>
          claudeCodeDriver.prepareInvocation({
            invocation: makeInvocation(subWorkDir, {
              permissionMode: "acceptEdits",
              pluginDirs: [".."],
              blockOutsideReads: false,
            }),
            promptText: "Refuse ancestor pluginDir covering workingDir.",
            runnerInstallRoot: fakeRunnerRoot,
          }),
        (error: unknown) =>
          error instanceof SecurityGuardError && error.code === "PLUGIN_DIR_CONTAINS_WORKING_DIR",
      );
    } finally {
      fs.rmSync(checkoutDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(toolsDir, { recursive: true, force: true });
    fs.rmSync(fakeRunnerRoot, { recursive: true, force: true });
  }
});
