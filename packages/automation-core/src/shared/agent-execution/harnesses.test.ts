import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  activeBreaker,
  DEFAULT_AUTOMATION_CONFIG,
  resolveEffectiveSwitches,
} from "#shared/configuration/index.ts";
import { type AgentInvocation, SecurityGuardError } from "#shared/kernel/index.ts";

import {
  findRunnerInstallRoot,
  missingRunnerRootProblem,
  RUNNER_ROOT_SECRET_ENTRIES,
  runnerRootDenyRead,
} from "./harnesses/claude-code/runner-root.ts";
import {
  buildHarnessManifestSubset,
  classifyExecutionFailure,
  codexDriver,
  createExecutionPipeline,
  createHarnessRegistry,
  DEFAULT_HARNESS_REGISTRY,
  getHarnessDriver,
  HARNESS_DRIVERS,
  type HarnessDriver,
  providerSupportsFallbackCredential,
  resolveProviderCredentialBinding,
  resolveRunnerCredentialValue,
  resolveStageAdapterConfig,
  resolveToolsForHarness,
  withCanonicalOutcomeWriter,
  withStructuredOutputValidator,
} from "./index.ts";

function makeInvocation(overrides?: Partial<AgentInvocation>): AgentInvocation {
  return {
    promptPath: "prompt.md",
    workingDir: process.cwd(),
    stage: "code-review",
    model: "claude-opus-4-6",
    effort: "high",
    maxTurns: 12,
    allowedTools: ["read", "search"],
    sandbox: {
      workspaceDir: process.cwd(),
      allowNetworkHosts: ["api.anthropic.com"],
      readOnlyPaths: [],
      mode: "external",
    },
    traceparent: "00-11111111111111111111111111111111-2222222222222222-01",
    credential: {
      provider: "env",
      authMode: "oauth-secret",
      envVar: "CLAUDE_CODE_OAUTH_TOKEN",
      secretName: "CLAUDE_CODE_OAUTH_TOKEN",
      value: "oauth-secret-value-1234",
    },
    ...overrides,
  };
}

const isolatedSandbox = (mode: "bwrap" | "external") => ({
  workspaceDir: process.cwd(),
  allowNetworkHosts: [],
  readOnlyPaths: [],
  mode,
});

test("the claude-code driver creates a 0700 isolated $HOME and strips ambient credentials", () => {
  const ambient = {
    PATH: "/usr/bin:/bin",
    HOME: "/tmp/do-not-leak-host-home",
    OPENAI_API_KEY: "ambient-openai-secret",
    ANTHROPIC_API_KEY: "ambient-anthropic-secret",
    GEMINI_API_KEY: "ambient-gemini-secret",
  };
  const prepared = getHarnessDriver("anthropic").prepareInvocation({
    invocation: makeInvocation(),
    promptText: "Review diff cleanly.",
    jsonSchema: {
      type: "object",
      required: ["verdict"],
      properties: { verdict: { type: "string" } },
    },
    mcpServers: [
      {
        name: "docs",
        transport: "stdio",
        command: "npx",
        args: ["docs-mcp"],
        allowedStages: ["code-review"],
      },
      {
        name: "blocked-stage-mcp",
        transport: "stdio",
        command: "npx",
        args: ["other"],
        allowedStages: ["work-implementation"],
      },
    ],
    baseEnv: ambient,
  });

  try {
    assert.notEqual(prepared.env.HOME, ambient.HOME);
    assert.equal(prepared.env.CLAUDE_CODE_OAUTH_TOKEN, "oauth-secret-value-1234");
    for (const key of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY"]) {
      assert.equal(prepared.env[key], undefined);
    }
    const mode = fs.statSync(path.dirname(prepared.isolatedHomeDir)).mode & 0o777;
    assert.equal(mode, 0o700);
    assert.equal(
      prepared.settingsFiles.some((file) => file.endsWith(".claude-mcp.json")),
      true,
    );
    for (const settingsPath of prepared.settingsFiles) {
      const fileMode = fs.statSync(settingsPath).mode & 0o777;
      assert.equal(fileMode, 0o600);
    }
  } finally {
    prepared.cleanup();
  }
});

test("a harness or provider without a driver is refused", () => {
  for (const name of [
    "codex-cli",
    "gemini-cli",
    "opencode",
    "openai-compatible-http",
    "custom-command",
  ]) {
    assert.throws(
      () => getHarnessDriver(name),
      (error: unknown) => error instanceof SecurityGuardError && error.code === "UNKNOWN_PROVIDER",
      name,
    );
  }
});

test("claude-code driver enforces --restricted, --strict-mcp-config, --mcp-config, maxTurns notice, and blocks bypassPermissions", () => {
  const driver = HARNESS_DRIVERS["claude-code"];
  assert.throws(
    () =>
      driver.prepareInvocation({
        invocation: makeInvocation({ permissionMode: "bypassPermissions" }),
        promptText: "hi",
      }),
    SecurityGuardError,
  );

  const prepared = driver.prepareInvocation({
    invocation: makeInvocation(),
    promptText: "Verify architecture.",
    jsonSchema: { type: "object" },
    mcpServers: [
      {
        name: "github",
        transport: "stdio",
        command: "node",
        args: ["mcp.js"],
        envSecretRefs: ["GH_TOKEN"],
        allowedStages: ["code-review"],
      },
    ],
    mcpSecrets: { GH_TOKEN: "gh-secret-999" },
  });

  try {
    const args = prepared.args ?? [];
    assert.ok(args.includes("--restricted"));
    assert.equal(args[args.indexOf("--permission-prompts") + 1], "none");
    assert.ok(args.includes("--strict-mcp-config"));
    assert.ok(args.includes("--mcp-config"));
    assert.ok(args.includes("--settings"));
    assert.ok(args.includes("--json-schema"));
    assert.equal(prepared.discloseLimits?.maxTurns, true);
    assert.match(prepared.stdinText, /max_turns=12/u);
    assert.equal(prepared.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, "1");
    assert.equal(prepared.env.CLAUDE_CODE_DISABLE_MODEL_ACCESS_FALLBACK, "1");
  } finally {
    prepared.cleanup();
  }
});

test("claude-code driver writes the main conversation's prompt cache for 5 minutes, whatever the job environment asks for", () => {
  const prepared = HARNESS_DRIVERS["claude-code"].prepareInvocation({
    invocation: makeInvocation(),
    promptText: "Review.",
    baseEnv: { PATH: "/usr/bin:/bin", CLAUDE_CODE_PROMPT_CACHE_TTL: "1h" },
  });
  prepared.cleanup();
  assert.equal(prepared.env.CLAUDE_CODE_PROMPT_CACHE_TTL, "5m");
});

test("claude-code driver refuses an allowed Bash that --restricted would remove, and loads it through --tools", () => {
  const driver = HARNESS_DRIVERS["claude-code"];
  for (const allowedTools of [
    ["Read", "Bash"],
    ["shell"],
    ["Bash(npm test)"],
    ["WebFetch"],
    ["web"],
    ["PowerShell"],
  ]) {
    assert.throws(
      () =>
        driver.prepareInvocation({
          invocation: makeInvocation({ stage: "spec-verify", allowedTools }),
          promptText: "Verify spec.",
        }),
      (error: unknown) =>
        error instanceof SecurityGuardError && error.code === "RESTRICTED_TOOL_NOT_LOADED",
    );
  }

  const canonical = driver.prepareInvocation({
    invocation: makeInvocation({ tools: ["shell"], allowedTools: ["Bash"] }),
    promptText: "Verify spec.",
  });
  canonical.cleanup();

  const prepared = driver.prepareInvocation({
    invocation: makeInvocation({
      stage: "spec-verify",
      tools: ["Read", "Grep", "Glob", "Bash"],
      allowedTools: ["Read", "Grep", "Glob", "Bash"],
    }),
    promptText: "Verify spec.",
  });
  try {
    const args = prepared.args ?? [];
    assert.ok(args.includes("--restricted"));
    assert.equal(args[args.indexOf("--tools") + 1], "Read,Grep,Glob,Bash");
  } finally {
    prepared.cleanup();
  }
});

test("claude-code driver refuses each tool that changes files in a read-only stage", () => {
  const prepare = (allowedTools: readonly string[]) =>
    HARNESS_DRIVERS["claude-code"].prepareInvocation({
      invocation: makeInvocation({ tools: ["Bash"], allowedTools }),
      promptText: "Review.",
      allowedEffects: ["read-only"],
    });
  for (const tool of ["edit", "Write", "MultiEdit", "NotebookEdit", "Edit(src/**)"]) {
    assert.throws(
      () => prepare(["Read", tool]),
      (error: unknown) =>
        error instanceof SecurityGuardError && error.code === "READ_ONLY_CAPABILITY_VIOLATION",
      tool,
    );
  }
  prepare(["Read", "Grep", "Glob", "Bash", "Bash(git diff *)", "mcp__docs__edit"]).cleanup();
});

test("capability translation, D4 manifest subset, and provider credential binding work deterministically", () => {
  assert.deepEqual(resolveToolsForHarness(["read", "edit"]), ["Read", "Edit", "MultiEdit"]);

  const subset = buildHarnessManifestSubset({
    harness: "claude-code",
    stage: "code-review",
    model: "claude-opus-4-6",
    maxTurns: 10,
    allowedTools: ["read"],
    allowedEffects: ["read-only"],
    hasOutputSchema: true,
  });
  assert.equal(subset.schemaVersion, 1);
  assert.equal(subset.harness, "claude-code");

  const binding = resolveProviderCredentialBinding({
    provider: "anthropic",
    authMode: "metered-api-key",
  });
  assert.equal(binding.envVar, "ANTHROPIC_API_KEY");

  const stageCfg = resolveStageAdapterConfig({
    stage: "code-review",
    config: {
      ...DEFAULT_AUTOMATION_CONFIG,
      execution: {
        ...DEFAULT_AUTOMATION_CONFIG.execution,
        stages: {
          "code-review": {
            harness: "claude-code",
            model: "claude-opus-4-6",
            effort: "xhigh",
          },
        },
      },
    },
  });
  assert.equal(stageCfg.harness, "claude-code");
  assert.equal(stageCfg.provider, "anthropic");
  assert.equal(stageCfg.model, "claude-opus-4-6");
});

test("claude-code driver enforces sandbox settings and blockOutsideReads", () => {
  const claude = HARNESS_DRIVERS["claude-code"];
  const readSettings = (args: readonly string[] | undefined) => {
    const idx = (args ?? []).indexOf("--settings");
    return JSON.parse(fs.readFileSync((args ?? [])[idx + 1] ?? "", "utf8"));
  };
  const sandboxed = claude.prepareInvocation({
    invocation: makeInvocation({
      blockOutsideReads: true,
      sandbox: isolatedSandbox("bwrap"),
    }),
    promptText: "Inspect workspace.",
  });
  try {
    const parsed = readSettings(sandboxed.args);
    assert.equal(parsed.sandbox?.enabled, true);
    assert.equal(parsed.sandbox?.allowUnsandboxedCommands, false);
    assert.equal(parsed.sandbox?.failIfUnavailable, true);
    assert.deepEqual(parsed.sandbox?.network?.allowedDomains, ["github.com", "api.github.com"]);
    assert.equal(parsed.permissions?.blockReadsOutsideWorkingDirectories, true);
  } finally {
    sandboxed.cleanup();
  }

  const external = claude.prepareInvocation({
    invocation: makeInvocation({
      sandbox: isolatedSandbox("external"),
    }),
    promptText: "Inspect workspace externally.",
  });
  try {
    const parsed = readSettings(external.args);
    assert.equal(parsed.sandbox, undefined);
    assert.equal(parsed.permissions?.blockReadsOutsideWorkingDirectories, undefined);
  } finally {
    external.cleanup();
  }
});

test("claude-code driver exposes sandbox readOnlyPaths via allowRead, denyWrite, and --add-dir while refusing secret root overlaps", () => {
  const claude = HARNESS_DRIVERS["claude-code"];
  const toolsDir = fs.mkdtempSync(path.join(os.tmpdir(), "check-tools-ro-"));
  const fakeRunnerRoot = fs.mkdtempSync(path.join(os.tmpdir(), "runner-root-ro-"));
  try {
    const prepared = claude.prepareInvocation({
      invocation: makeInvocation({
        blockOutsideReads: true,
        sandbox: {
          ...isolatedSandbox("bwrap"),
          readOnlyPaths: [toolsDir],
        },
      }),
      promptText: "Run check tool.",
      runnerInstallRoot: fakeRunnerRoot,
    });
    try {
      const args = prepared.args ?? [];
      const settingsIdx = args.indexOf("--settings");
      const settings = JSON.parse(fs.readFileSync(args[settingsIdx + 1] ?? "", "utf8"));
      const realToolsDir = fs.realpathSync(toolsDir);
      assert.deepEqual(settings.sandbox?.filesystem?.allowRead, [realToolsDir]);
      assert.deepEqual(settings.sandbox?.filesystem?.denyWrite, [realToolsDir]);
      assert.ok(settings.permissions?.deny?.includes(`Edit(/${realToolsDir}/**)`));
      assert.ok(settings.permissions?.deny?.includes(`Write(/${realToolsDir}/**)`));
      assert.equal(settings.permissions?.blockReadsOutsideWorkingDirectories, true);
      const addDirIdx = args.indexOf("--add-dir");
      assert.ok(addDirIdx >= 0);
      assert.equal(args[addDirIdx + 1], realToolsDir);
    } finally {
      prepared.cleanup();
    }

    for (const forbiddenPath of [fakeRunnerRoot, "/"]) {
      assert.throws(
        () =>
          claude.prepareInvocation({
            invocation: makeInvocation({
              blockOutsideReads: true,
              sandbox: {
                ...isolatedSandbox("bwrap"),
                readOnlyPaths: [forbiddenPath],
              },
            }),
            promptText: "Attempt overlap.",
            runnerInstallRoot: fakeRunnerRoot,
          }),
        /READ_ONLY_PATH_OVERLAPS_SECRET_ROOT|refuses readOnlyPath/u,
      );
    }

    const runnerWorkToolsDir = path.join(fakeRunnerRoot, "_work", "_temp", "ci-workflows");
    fs.mkdirSync(runnerWorkToolsDir, { recursive: true });
    const underRunnerWork = claude.prepareInvocation({
      invocation: makeInvocation({
        blockOutsideReads: true,
        sandbox: {
          ...isolatedSandbox("bwrap"),
          readOnlyPaths: [runnerWorkToolsDir],
        },
      }),
      promptText: "Verify self-hosted runner _work/_temp tools dir is allowed.",
      runnerInstallRoot: fakeRunnerRoot,
    });
    try {
      const args = underRunnerWork.args ?? [];
      const settingsIdx = args.indexOf("--settings");
      const settings = JSON.parse(fs.readFileSync(args[settingsIdx + 1] ?? "", "utf8"));
      const realWorkTools = fs.realpathSync(runnerWorkToolsDir);
      assert.deepEqual(settings.sandbox?.filesystem?.allowRead, [realWorkTools]);
      assert.deepEqual(settings.sandbox?.filesystem?.denyWrite, [realWorkTools]);
    } finally {
      underRunnerWork.cleanup();
    }
  } finally {
    fs.rmSync(toolsDir, { recursive: true, force: true });
    fs.rmSync(fakeRunnerRoot, { recursive: true, force: true });
  }
});

test("claude-code strips unsupported top-level if/then/else keywords from --json-schema while keeping schema body", () => {
  const driver = HARNESS_DRIVERS["claude-code"];
  const specSchemaPath = path.resolve(
    import.meta.dirname,
    "../../capabilities/pull-request-review/spec-verify.schema.json",
  );
  const schema = JSON.parse(fs.readFileSync(specSchemaPath, "utf8")) as Record<string, unknown>;
  assert.equal("if" in schema, true, "fixture schema has top-level if");
  const prepared = driver.prepareInvocation({
    invocation: makeInvocation({ stage: "spec-verify" }),
    promptText: "Verify spec.",
    jsonSchema: schema,
  });
  try {
    const args = prepared.args ?? [];
    const idx = args.indexOf("--json-schema");
    assert.ok(idx >= 0);
    const serialized = JSON.parse(args[idx + 1] ?? "{}") as Record<string, unknown>;
    assert.equal(serialized.type, "object");
    assert.ok(Array.isArray(serialized.required));
    assert.equal("if" in serialized, false);
    assert.equal("then" in serialized, false);
    assert.equal("else" in serialized, false);
    assert.equal("if" in schema, true, "caller schema is never mutated");
  } finally {
    prepared.cleanup();
  }
});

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
    invocation: makeInvocation({
      blockOutsideReads: true,
      sandbox: isolatedSandbox(mode),
    }),
    promptText: "Inspect workspace.",
    baseEnv: { RUNNER_TEMP: "/srv/ignored/_temp" },
  });
}

test("claude-code driver refuses the sandboxed read block when the runner's RUNNER_TEMP is outside the read-blocked roots", () => {
  for (const runnerTemp of [
    "/home/runner/work/_temp", // machine-path:allow https://docs.github.com/en/actions/reference/workflows-and-actions/variables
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
  const selfHosted = {
    GITHUB_ACTIONS: "true",
    RUNNER_ENVIRONMENT: "self-hosted",
  };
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
      invocation: makeInvocation({
        blockOutsideReads,
        sandbox: isolatedSandbox("bwrap"),
      }),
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
        ...RUNNER_ROOT_SECRET_ENTRIES.map((entry) => path.join(runnerRoot, entry)),
      ];
      assert.deepEqual(settings.sandbox.filesystem.denyRead, expected);
      assert.deepEqual(settings.permissions.deny, [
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
      invocation: makeInvocation({
        blockOutsideReads,
        sandbox: isolatedSandbox("bwrap"),
      }),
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
      routing: {
        workType: "coding",
        capabilityTier: "balanced",
        enforcement: "catalog-enforced",
      },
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

test("codexDriver runs through createExecutionPipeline via HarnessDriver capability ports", async () => {
  assert.equal(DEFAULT_HARNESS_REGISTRY.hasDriver("codex"), true);
  assert.equal(DEFAULT_HARNESS_REGISTRY.hasDriver("openai"), true);
  assert.equal(DEFAULT_HARNESS_REGISTRY.getDriver("openai"), codexDriver);
  assert.equal(providerSupportsFallbackCredential("openai"), false);
  assert.equal(
    activeBreaker("openai", resolveEffectiveSwitches({ OPENAI_PROVIDER_DISABLED: "true" })),
    "OPENAI_PROVIDER_DISABLED",
  );
  assert.equal(
    activeBreaker("openai", resolveEffectiveSwitches({ OPENAI_PROVIDER_DISABLED: "false" })),
    undefined,
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-driver-"));
  const schema = {
    type: "object",
    required: ["verdict"],
    properties: { verdict: { type: "string" } },
    additionalProperties: false,
  };
  const codexJsonl = [
    JSON.stringify({ type: "thread.started", thread_id: "thread-1" }),
    JSON.stringify({ type: "turn.started" }),
    JSON.stringify({
      type: "item.completed",
      item: { id: "item_0", type: "agent_message", text: '{"verdict":"pass"}' },
    }),
    JSON.stringify({
      type: "turn.completed",
      model: "gpt-6.3-astra",
      usage: { input_tokens: 1200, cached_input_tokens: 400, output_tokens: 45 },
    }),
  ].join("\n");

  try {
    const codexOnlyRegistry = createHarnessRegistry({ codex: codexDriver });
    assert.equal(codexOnlyRegistry.defaultHarnessId, "codex");

    const pipeline = createExecutionPipeline({
      harnessRegistry: codexOnlyRegistry,
      middlewares: [withCanonicalOutcomeWriter, withStructuredOutputValidator],
      validateSchema: (_s, data) => ({
        valid:
          typeof data === "object" &&
          data !== null &&
          (data as { verdict?: unknown }).verdict === "pass",
        errors: [],
      }),
      transport: {
        async execute(req) {
          assert.equal(req.command, "codex");
          assert.ok(req.args?.includes("--json"));
          assert.ok(req.args?.includes("--output-schema"));
          return { exitCode: 0, stdout: codexJsonl, stderr: "", timedOut: false };
        },
      },
    });

    const report = await pipeline.run({
      runId: "codex-pipeline-1",
      stage: "code-review",
      routing: {
        workType: "review",
        capabilityTier: "balanced",
        enforcement: "catalog-enforced",
      },
      invocation: makeInvocation({
        stage: "code-review",
        model: "gpt-6.3-astra",
        permissionMode: "read-only",
        allowedTools: ["read", "search"],
      }),
      jsonSchema: schema,
      judgeProvenance: {
        catalogSha: "a".repeat(40),
        rubricHash: "b".repeat(64),
        resolvedModelId: "gpt-6.3-astra",
      },
      outputDir: tmpDir,
      promptText: "Review diff",
    });

    assert.equal(report.runResult.harness, "codex");
    assert.equal(report.runResult.provider, "openai");
    assert.equal(report.runResult.status, "pass");
    assert.equal(report.runResult.judgeProvenance?.resolvedModelId, "gpt-6.3-astra");
    assert.equal(report.runResult.usage.inputTokens, 1200);
    assert.equal(report.runResult.usage.cacheReadTokens, 400);
    assert.equal(report.runResult.usage.outputTokens, 45);
    assert.deepEqual(report.outcome.structuredOutput, { verdict: "pass" });

    const authFailure = classifyExecutionFailure({
      harness: "codex",
      failureClassificationPolicy: codexDriver.failureClassificationPolicy,
      exitCode: 1,
      stderr: "401 Unauthorized: invalid api key",
    });
    assert.equal(authFailure.failureClass, "auth");

    const readOnlyPrepared = codexDriver.prepareInvocation({
      invocation: makeInvocation({
        stage: "code-review",
        model: "gpt-6.3-astra",
        permissionMode: undefined,
        allowedTools: ["read", "search"],
      }),
      allowedEffects: ["read-only"],
      promptText: "Review only",
    });
    try {
      assert.ok(readOnlyPrepared.args?.includes("read-only"));
      assert.ok(!readOnlyPrepared.args?.includes("workspace-write"));
    } finally {
      readOnlyPrepared.cleanup();
    }

    const oauthCred = await resolveRunnerCredentialValue({
      provider: "openai",
      authMode: "oauth-secret",
      env: { CODEX_AUTH_JSON: JSON.stringify({ tokens: { access_token: "tok-test-1" } }) },
    });
    const oauthPrepared = codexDriver.prepareInvocation({
      invocation: makeInvocation({
        stage: "work-implementation",
        model: "gpt-6.3-astra",
        permissionMode: undefined,
        allowedTools: ["read", "search", "edit"],
        credential: oauthCred,
      }),
      allowedEffects: ["branch-push"],
      promptText: "Implement change",
    });
    try {
      assert.ok(oauthPrepared.args?.includes("workspace-write"));
      assert.equal(oauthPrepared.env.CODEX_AUTH_JSON, undefined);
      const authFile = path.join(oauthPrepared.env.CODEX_HOME ?? "", "auth.json");
      assert.equal(fs.existsSync(authFile), true);
      assert.deepEqual(JSON.parse(fs.readFileSync(authFile, "utf8")), {
        tokens: { access_token: "tok-test-1" },
      });
    } finally {
      oauthPrepared.cleanup();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
