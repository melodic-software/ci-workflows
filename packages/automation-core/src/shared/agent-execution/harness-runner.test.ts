import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { SecurityGuardError } from "#shared/kernel/index.ts";

import { SUBAGENT_DENY_RULES } from "./harnesses/claude-code/subagents.ts";
import { WEB_DENY_RULES } from "./harnesses/claude-code/tools.ts";
import {
  findRunnerInstallRoot,
  missingRunnerRootProblem,
  RUNNER_ROOT_SECRET_ENTRIES,
  runnerRootDenyRead,
} from "./harnesses/runner-files.ts";
import { isolatedSandbox, makeInvocation } from "./harnesses.fixture.ts";
import {
  createExecutionPipeline,
  createHarnessRegistry,
  HARNESS_DRIVERS,
  type HarnessDriver,
  parseJsonLinesStream,
  providerSupportsFallbackCredential,
  withCanonicalOutcomeWriter,
} from "./index.ts";
import { resolveToolsWithMap } from "./tool-policy.ts";

function withRunnerEnv(
  vars: { RUNNER_TEMP: string; GITHUB_ACTIONS?: string },
  run: () => void,
): void {
  const saved = {
    RUNNER_TEMP: process.env.RUNNER_TEMP,
    GITHUB_ACTIONS: process.env.GITHUB_ACTIONS,
  };
  try {
    process.env.RUNNER_TEMP = vars.RUNNER_TEMP;
    process.env.GITHUB_ACTIONS = vars.GITHUB_ACTIONS ?? "false";
    run();
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

function prepareBlockedRead(mode: "bwrap" | "external" = "bwrap") {
  return HARNESS_DRIVERS["claude-code"].prepareInvocation({
    invocation: makeInvocation({ blockOutsideReads: true, sandbox: isolatedSandbox(mode) }),
    promptText: "Inspect workspace.",
    baseEnv: { RUNNER_TEMP: "/srv/ignored/_temp" },
  });
}

test("claude-code driver refuses the sandboxed read block when the runner's RUNNER_TEMP is outside the read-blocked roots", () => {
  for (const runnerTemp of [
    "/home/runner/work/_temp", // https://docs.github.com/en/actions/reference/workflows-and-actions/variables
    "/mnt/runner/_temp",
    "",
  ]) {
    withRunnerEnv({ RUNNER_TEMP: runnerTemp }, () => prepareBlockedRead().cleanup());
  }
  for (const runnerTemp of ["/opt/runner/_temp", "/homework/_temp"]) {
    withRunnerEnv({ RUNNER_TEMP: runnerTemp }, () =>
      assert.throws(
        () => prepareBlockedRead(),
        (error: unknown) =>
          error instanceof SecurityGuardError &&
          error.message.includes(`RUNNER_TEMP (${runnerTemp})`),
        runnerTemp,
      ),
    );
  }
  withRunnerEnv({ RUNNER_TEMP: "/opt/runner/_temp" }, () =>
    prepareBlockedRead("external").cleanup(),
  );
});

test("claude-code driver checks the runner's own environment, not the child's, and refuses an empty RUNNER_TEMP in Actions", () => {
  withRunnerEnv({ RUNNER_TEMP: "/opt/runner/_temp" }, () =>
    assert.throws(() => prepareBlockedRead(), SecurityGuardError),
  );
  withRunnerEnv({ RUNNER_TEMP: "", GITHUB_ACTIONS: "true" }, () =>
    assert.throws(() => prepareBlockedRead(), SecurityGuardError),
  );
});

test("findRunnerInstallRoot walks the process ancestry to <root>/bin[.<version>]/Runner.Worker", () => {
  const tree: Record<number, { ppid?: number; exe?: string }> = {
    10: { ppid: 9, exe: "/usr/bin/node" },
    9: { ppid: 8, exe: "/usr/bin/bash" },
    8: { ppid: 7, exe: "/opt/runner/bin/Runner.Worker" },
    7: { exe: "/opt/runner/bin/Runner.Listener" },
    20: { ppid: 21, exe: "/usr/bin/node" },
    21: { exe: "/opt/runner/Runner.Worker" },
    30: { ppid: 31, exe: "/usr/bin/node" },
    31: { exe: "/opt/runner/bin.2.321.0/Runner.Worker (deleted)" },
  };
  const reader = {
    parentPid: (pid: number) => tree[pid]?.ppid,
    executable: (pid: number) => tree[pid]?.exe,
  };
  assert.equal(findRunnerInstallRoot(10, reader), "/opt/runner");
  assert.equal(findRunnerInstallRoot(30, reader), "/opt/runner");
  assert.equal(findRunnerInstallRoot(20, reader), undefined);
  assert.equal(findRunnerInstallRoot(99, reader), undefined);
});

test("runnerRootDenyRead names every registration and log entry, present or not", () => {
  assert.deepEqual(
    runnerRootDenyRead("/opt/runner"),
    RUNNER_ROOT_SECRET_ENTRIES.map((entry) => path.join("/opt/runner", entry)),
  );
  assert.deepEqual(runnerRootDenyRead(undefined), []);
});

test("missingRunnerRootProblem refuses only a self-hosted Linux runner outside a container", () => {
  const selfHosted = { GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "self-hosted" };
  const noContainer = () => false;
  assert.match(
    String(missingRunnerRootProblem(undefined, selfHosted, "linux", noContainer)),
    /no Runner\.Worker ancestor/u,
  );
  assert.equal(
    missingRunnerRootProblem("/opt/runner", selfHosted, "linux", noContainer),
    undefined,
  );
  assert.equal(
    missingRunnerRootProblem(
      undefined,
      { ...selfHosted, RUNNER_ENVIRONMENT: "github-hosted" },
      "linux",
      noContainer,
    ),
    undefined,
  );
  assert.equal(missingRunnerRootProblem(undefined, selfHosted, "darwin", noContainer), undefined);
  assert.equal(
    missingRunnerRootProblem(undefined, selfHosted, "linux", (file) => file === "/.dockerenv"),
    undefined,
  );
});

test("claude-code driver denies its own settings, manifest and runner root entries to sandboxed commands and the Read tool, read block or not", () => {
  const runnerRoot = "/opt/runner";
  for (const blockOutsideReads of [false, true]) {
    const prepared = HARNESS_DRIVERS["claude-code"].prepareInvocation({
      invocation: makeInvocation({ blockOutsideReads, sandbox: isolatedSandbox("bwrap") }),
      promptText: "Inspect workspace.",
      runnerInstallRoot: runnerRoot,
    });
    try {
      const settingsFile = prepared.settingsFiles.find((file) => file.endsWith("settings.json"));
      assert.ok(settingsFile);
      const harnessRoot = fs.realpathSync(path.dirname(path.dirname(path.dirname(settingsFile))));
      const settings = JSON.parse(fs.readFileSync(settingsFile, "utf8")) as {
        sandbox: { filesystem: { denyRead: string[] } };
        permissions: { deny: string[] };
      };
      const expected = [
        path.join(harnessRoot, "home/.claude/manifest.json"),
        path.join(harnessRoot, "home/.claude/settings.json"),
        "/etc/environment",
        ...RUNNER_ROOT_SECRET_ENTRIES.map((entry) => path.join(runnerRoot, entry)),
      ];
      assert.deepEqual(settings.sandbox.filesystem.denyRead, expected);
      assert.deepEqual(settings.permissions.deny, [
        ...WEB_DENY_RULES,
        ...SUBAGENT_DENY_RULES,
        ...expected.map((file) => `Read(/${file})`),
        `Read(/${path.join(runnerRoot, "_diag")}/**)`,
      ]);
    } finally {
      prepared.cleanup();
    }
  }
});

test("claude-code driver puts the harness root under RUNNER_TEMP in Actions and refuses one outside the read block", () => {
  const runnerTemp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "runner-temp-")));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "harness-out-"));
  const prepare = (blockOutsideReads: boolean, tempRootDir?: string) =>
    HARNESS_DRIVERS["claude-code"].prepareInvocation({
      invocation: makeInvocation({ blockOutsideReads, sandbox: isolatedSandbox("bwrap") }),
      promptText: "Inspect workspace.",
      tempRootDir,
      runnerInstallRoot: "/opt/runner",
    });
  try {
    withRunnerEnv({ RUNNER_TEMP: runnerTemp, GITHUB_ACTIONS: "true" }, () => {
      const prepared = prepare(false);
      try {
        assert.ok(
          prepared.isolatedHomeDir.startsWith(`${runnerTemp}/automation-harness-`),
          prepared.isolatedHomeDir,
        );
      } finally {
        prepared.cleanup();
      }
    });
    withRunnerEnv({ RUNNER_TEMP: "/srv/runner/_temp", GITHUB_ACTIONS: "true" }, () => {
      assert.throws(
        () => prepare(true, outside),
        (error: unknown) =>
          error instanceof SecurityGuardError && error.code === "HARNESS_TEMP_OUTSIDE_READ_BLOCK",
      );
      assert.deepEqual(fs.readdirSync(outside), []);
    });
  } finally {
    fs.rmSync(runnerTemp, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("claude-code lets an agent with blocked reads read the installed packages and nothing else in RUNNER_TEMP", () => {
  const runnerTemp = fs.realpathSync(fs.mkdtempSync(path.join(os.homedir(), "runner-temp-")));
  const packages = ["agent-dotnet", "agent-go", "agent-python", "agent-setup"].map((name) =>
    path.join(runnerTemp, name),
  );
  for (const dir of [...packages, path.join(runnerTemp, "other")]) fs.mkdirSync(dir);
  const workingDir = fs.mkdtempSync(path.join(os.tmpdir(), "package-reader-"));
  try {
    withRunnerEnv({ RUNNER_TEMP: runnerTemp }, () => {
      const prepared = HARNESS_DRIVERS["claude-code"].prepareInvocation({
        invocation: makeInvocation({
          blockOutsideReads: true,
          tools: ["read", "shell"],
          allowedTools: ["read", "shell"],
          sandbox: isolatedSandbox("bwrap"),
          workingDir,
        }),
        promptText: "Run the tests.",
      });
      try {
        const args = prepared.args ?? [];
        const { sandbox, permissions } = JSON.parse(
          fs.readFileSync(args[args.indexOf("--settings") + 1] ?? "", "utf8"),
        );
        assert.equal(permissions.blockReadsOutsideWorkingDirectories, true);
        assert.deepEqual(sandbox.filesystem.allowRead, packages);
        assert.deepEqual(
          args.filter((_, at) => args[at - 1] === "--add-dir"),
          packages,
        );
      } finally {
        prepared.cleanup();
      }
    });
  } finally {
    fs.rmSync(runnerTemp, { recursive: true, force: true });
    fs.rmSync(workingDir, { recursive: true, force: true });
  }
});

test("the claude-code driver discloses maxTurns, timeoutMs, UTC timestamps, and stage-calibrated pacing", () => {
  const prepare = (stage: string, maxTurns: number) =>
    HARNESS_DRIVERS["claude-code"].prepareInvocation({
      invocation: makeInvocation({ stage, maxTurns }),
      promptText: "Audit diff.",
      timeoutMs: 45 * 60_000,
      startedAtMs: Date.parse("2026-12-22T18:00:00.000Z"),
    });
  const thorough = prepare("security-review", 40);
  const fast = prepare("work-triage", 25);
  try {
    assert.equal(thorough.discloseLimits?.maxTurns, true);
    assert.equal(thorough.discloseLimits?.timeoutMs, 45 * 60_000);
    assert.equal(thorough.discloseLimits?.startedAt, "2026-12-22T18:00:00.000Z");
    assert.equal(thorough.discloseLimits?.deadlineAt, "2026-12-22T18:45:00.000Z");
    for (const pattern of [
      /\[execution-limits\]/u,
      /max_turns=40/u,
      /timeout=2700s/u,
      /started_at=2026-12-22T18:00:00\.000Z/u,
      /deadline_at=2026-12-22T18:45:00\.000Z/u,
      /thorough verification/u,
    ]) {
      assert.match(thorough.stdinText, pattern);
    }
    assert.match(fast.stdinText, /finish concisely and promptly/u);
  } finally {
    thorough.cleanup();
    fast.cleanup();
  }
});

test("createHarnessRegistry and providerSupportsFallbackCredential decouple pipeline from concrete harness", async () => {
  assert.equal(providerSupportsFallbackCredential("anthropic"), true);
  assert.equal(providerSupportsFallbackCredential("claude"), true);
  assert.equal(providerSupportsFallbackCredential("claude-code"), true);
  assert.equal(providerSupportsFallbackCredential("codex"), false);
  assert.equal(providerSupportsFallbackCredential("unknown-provider"), false);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-di-"));
  let preparedCount = 0;
  let cleanedUp = false;
  const fakeDriver: HarnessDriver = {
    id: "claude-code",
    supportsNativeOutputSchema: false,
    defaultEnvVar: "AGENT_CREDENTIAL",
    ownedConfigKeys: [],
    mutatingTools: Object.freeze([]),
    resolveTools: (requested) => resolveToolsWithMap(requested),
    parseStream: (stdout, stdoutCut = false) =>
      parseJsonLinesStream(stdout, stdoutCut, { harness: "claude-code", handleEvent: () => {} }),
    prepareInvocation(input) {
      preparedCount += 1;
      return {
        harness: "claude-code",
        command: "custom-agent",
        args: ["--json"],
        stdinText: input.promptText,
        cwd: input.invocation.workingDir,
        env: {},
        isolatedHomeDir: tmpDir,
        settingsFiles: [],
        supportsNativeOutputSchema: false,
        cleanup: () => {
          cleanedUp = true;
        },
      };
    },
  };

  try {
    assert.throws(
      () => createHarnessRegistry({ "mismatched-alias": fakeDriver }),
      (error: unknown) =>
        error instanceof SecurityGuardError && error.code === "HARNESS_KEY_MISMATCH",
    );

    const registry = createHarnessRegistry({ "claude-code": fakeDriver });
    assert.equal(registry.hasDriver("claude-code"), true);
    assert.equal(registry.hasDriver("anthropic"), true);
    assert.equal(registry.hasDriver("missing-harness"), false);
    assert.equal(registry.getDriver("claude-code"), fakeDriver);
    assert.deepEqual(registry.listDrivers(), [fakeDriver]);
    assert.throws(
      () => registry.getDriver("missing-harness"),
      (error: unknown) => error instanceof SecurityGuardError && error.code === "UNKNOWN_PROVIDER",
    );

    const pipeline = createExecutionPipeline({
      harnessRegistry: registry,
      middlewares: [withCanonicalOutcomeWriter],
      transport: {
        async execute(req) {
          assert.equal(req.command, "custom-agent");
          return {
            exitCode: 0,
            stdout: JSON.stringify({ type: "result", subtype: "success", result: "ok" }),
            stderr: "",
            timedOut: false,
          };
        },
      },
    });
    const report = await pipeline.run({
      runId: "di-test-1",
      stage: "work-implementation",
      harness: "claude-code",
      provider: "anthropic",
      routing: { workType: "coding", capabilityTier: "balanced", enforcement: "catalog-enforced" },
      invocation: makeInvocation({ stage: "work-implementation" }),
      outputDir: tmpDir,
      promptText: "Run test task",
    });
    assert.equal(preparedCount, 1);
    assert.equal(cleanedUp, true);
    assert.equal(report.prepared.command, "custom-agent");
    assert.equal(report.runResult.harness, "claude-code");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
