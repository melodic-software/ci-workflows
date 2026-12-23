import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  type AgentInvocation,
  type AllowedEffect,
  SecurityGuardError,
} from "#shared/kernel/index.ts";
import {
  findRunnerInstallRoot,
  missingRunnerRootProblem,
  RUNNER_ROOT_SECRET_ENTRIES,
  runnerRootDenyRead,
} from "./harnesses/claude-code/runner-root.ts";
import {
  buildHarnessManifestSubset,
  getHarnessDriver,
  HARNESS_DRIVERS,
  PROVIDER_CREDENTIAL_ENV,
  resolveProviderCredentialBinding,
  resolveStageAdapterConfig,
  resolveToolsForHarness,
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

test("all 5 harness drivers create 0700 isolated $HOME and strip ambient credentials", () => {
  const ambient = {
    PATH: "/usr/bin:/bin",
    HOME: "/tmp/do-not-leak-host-home",
    OPENAI_API_KEY: "ambient-openai-secret",
    ANTHROPIC_API_KEY: "ambient-anthropic-secret",
    GEMINI_API_KEY: "ambient-gemini-secret",
  };

  for (const harnessId of [
    "claude-code",
    "codex-cli",
    "gemini-cli",
    "opencode",
    "openai-compatible-http",
  ] as const) {
    const driver = getHarnessDriver(harnessId);
    const model =
      harnessId === "codex-cli"
        ? "gpt-5.4"
        : harnessId === "gemini-cli"
          ? "gemini-2.5-pro"
          : "claude-opus-4-6";
    const prepared = driver.prepareInvocation({
      invocation: makeInvocation({
        model,
        credential: {
          provider: "env",
          authMode: "oauth-secret",
          envVar: driver.defaultEnvVar,
          secretName: driver.defaultEnvVar,
          value: `active-${harnessId}-secret`,
        },
      }),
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
      endpointUrl: "http://127.0.0.1:11434/v1/chat/completions",
      allowInsecureLocalHttp: true,
    });

    try {
      assert.notEqual(prepared.env.HOME, ambient.HOME);
      assert.equal(
        prepared.env[driver.defaultEnvVar],
        `active-${harnessId}-secret`,
      );
      const mode =
        fs.statSync(path.dirname(prepared.isolatedHomeDir)).mode & 0o777;
      assert.equal(mode, 0o700);
      for (const settingsPath of prepared.settingsFiles) {
        const fileMode = fs.statSync(settingsPath).mode & 0o777;
        assert.equal(fileMode, 0o600);
      }
    } finally {
      prepared.cleanup();
    }
  }
});

test("opencode driver turns off the checkout's config, instructions and skills only in trusted-input runs", () => {
  const projectSwitches = [
    "OPENCODE_DISABLE_PROJECT_CONFIG",
    "OPENCODE_DISABLE_CLAUDE_CODE",
    "OPENCODE_DISABLE_EXTERNAL_SKILLS",
  ];
  const driver = getHarnessDriver("opencode");
  const envFor = (trustedInputsOnly: boolean | undefined) => {
    const prepared = driver.prepareInvocation({
      invocation: makeInvocation({
        ...(trustedInputsOnly === undefined ? {} : { trustedInputsOnly }),
        credential: {
          provider: "env",
          authMode: "metered-api-key",
          envVar: "OPENAI_API_KEY",
          secretName: "OPENAI_API_KEY",
          value: "opencode-secret",
        },
      }),
      promptText: "Review.",
      baseEnv: { PATH: "/usr/bin:/bin" },
    });
    prepared.cleanup();
    return Object.fromEntries(
      projectSwitches.flatMap((key) =>
        prepared.env[key] === undefined ? [] : [[key, prepared.env[key]]],
      ),
    );
  };

  assert.deepEqual(
    envFor(true),
    Object.fromEntries(projectSwitches.map((key) => [key, "1"])),
  );
  assert.deepEqual(envFor(false), {});
  assert.deepEqual(envFor(undefined), {});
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
        error instanceof SecurityGuardError &&
        error.code === "RESTRICTED_TOOL_NOT_LOADED",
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

test("codex-cli uses verified flags and rejects Claude models; gemini-cli omits --output-schema", () => {
  const codex = HARNESS_DRIVERS["codex-cli"];
  assert.throws(
    () =>
      codex.prepareInvocation({
        invocation: makeInvocation({ model: "claude-sonnet-4-6" }),
        promptText: "hi",
      }),
    SecurityGuardError,
  );

  const codexPrepared = codex.prepareInvocation({
    invocation: makeInvocation({ model: "gpt-5.4" }),
    promptText: "Implement change",
    jsonSchema: { type: "object", properties: { ok: { type: "boolean" } } },
  });
  try {
    const args = codexPrepared.args ?? [];
    assert.equal(args[0], "exec");
    assert.ok(args.includes("--json"));
    assert.ok(args.includes("--ephemeral"));
    assert.ok(args.includes("--output-schema"));
    assert.equal(args.at(-1), "-");
  } finally {
    codexPrepared.cleanup();
  }

  const gemini = HARNESS_DRIVERS["gemini-cli"];
  const geminiPrepared = gemini.prepareInvocation({
    invocation: makeInvocation({ model: "gemini-2.5-pro" }),
    promptText: "Explore repository",
    jsonSchema: { type: "object" },
    allowedEffects: ["read-only"],
  });
  try {
    const args = geminiPrepared.args ?? [];
    assert.equal(args.includes("--output-schema"), false);
    assert.ok(args.includes("--output-format"));
    assert.ok(args.includes("stream-json"));
    assert.ok(args.includes("--approval-mode"));
    assert.ok(args.includes("plan"));
    assert.ok(geminiPrepared.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH);
    assert.ok(geminiPrepared.env.GEMINI_CLI_TRUSTED_FOLDERS_PATH);
  } finally {
    geminiPrepared.cleanup();
  }
});

test("codex-cli passes its sandbox and loads the config it writes in its own CODEX_HOME", () => {
  const codex = HARNESS_DRIVERS["codex-cli"];
  const prepare = (allowedEffects: readonly AllowedEffect[]) =>
    codex.prepareInvocation({
      invocation: makeInvocation({ model: "gpt-5.4" }),
      promptText: "Review.",
      allowedEffects,
      mcpServers: [
        {
          name: "docs",
          transport: "stdio",
          command: "npx",
          args: ["docs-mcp"],
          envSecretRefs: ["DOCS_TOKEN", 'X\n[projects."/"]'],
          allowedStages: ["code-review"],
        },
      ],
      mcpSecrets: { DOCS_TOKEN: "docs-secret", 'X\n[projects."/"]': "v" },
      baseEnv: { PATH: "/usr/bin", CODEX_HOME: "/host/.codex" },
    });

  for (const [allowedEffects, sandbox] of [
    [["read-only"], "read-only"],
    [["branch-push"], "workspace-write"],
  ] as const) {
    const prepared = prepare(allowedEffects);
    try {
      const args = prepared.args ?? [];
      assert.equal(args.includes("--ignore-user-config"), false);
      assert.equal(args[args.indexOf("--sandbox") + 1], sandbox);
      assert.notEqual(prepared.env.CODEX_HOME, "/host/.codex");
      const configPath = path.join(
        prepared.env.CODEX_HOME ?? "",
        "config.toml",
      );
      assert.ok(prepared.settingsFiles.includes(configPath));
      const config = fs.readFileSync(configPath, "utf8");
      assert.match(config, /^approval_policy = "never"$/mu);
      assert.match(config, new RegExp(`^sandbox_mode = "${sandbox}"$`, "mu"));
      assert.match(config, /^\[mcp_servers\."docs"\]$/mu);
      assert.match(config, /^"DOCS_TOKEN" = "docs-secret"$/mu);
      assert.doesNotMatch(config, /^\[projects/mu);
    } finally {
      prepared.cleanup();
    }
  }
});

test("capability translation, D4 manifest subset, and provider credential binding work deterministically", () => {
  assert.deepEqual(resolveToolsForHarness(["read", "edit"], "claude-code"), [
    "Read",
    "Edit",
    "MultiEdit",
  ]);
  assert.deepEqual(resolveToolsForHarness(["read", "shell"], "gemini-cli"), [
    "read_file",
    "list_directory",
    "run_shell_command",
  ]);

  const subset = buildHarnessManifestSubset({
    harness: "opencode",
    stage: "code-review",
    model: "gpt-5.4",
    maxTurns: 10,
    allowedTools: ["read"],
    allowedEffects: ["read-only"],
    hasOutputSchema: true,
  });
  assert.equal(subset.schemaVersion, 1);
  assert.equal(subset.harness, "opencode");

  assert.equal(PROVIDER_CREDENTIAL_ENV.anthropic, "CLAUDE_CODE_OAUTH_TOKEN");
  const binding = resolveProviderCredentialBinding({
    provider: "anthropic",
    authMode: "metered-api-key",
  });
  assert.equal(binding.envVar, "ANTHROPIC_API_KEY");

  const stageCfg = resolveStageAdapterConfig({
    stage: "code-review",
    config: {
      schemaVersion: 1,
      policy: { path: "automation.json" },
      secrets: { provider: "env", credentialModes: {}, envMapping: {} },
      workTracking: { provider: "github-issues", statusField: "status" },
      compute: {
        agentRunner: "ubuntu-24.04",
        controlRunner: "ubuntu-slim",
        tokenBrokerRunner: "ubuntu-slim",
        harnessRunners: {},
      },
      checks: {
        languages: [],
        tools: [],
        ratchets: {
          maxInlineRunLines: 20,
          maxInlineScriptLines: 40,
          maxParams: 5,
          bidiUnicode: "error",
          bidiUnicodeExclude: [],
          noDeepParentTraversal: "error",
          cantFailTests: "error",
          contextBudgetsKb: {},
        },
        customChecks: [],
      },
      execution: {
        catalogRef: "main",
        blockedCapabilityTiers: ["fast"],
        defaultHarness: "claude-code",
        harnesses: ["claude-code", "codex-cli"],
        mcpServers: [],
        stages: {
          "code-review": {
            harness: "codex-cli",
            model: "gpt-5.4",
            effort: "xhigh",
          },
        },
        promptOverrides: {},
      },
      stages: {},
      pipeline: { executionMode: "parallel", stageOrder: ["code-review"] },
      capabilities: {},
      workAdmission: {
        enabled: true,
        lowWater: 10,
        highWater: 25,
        bypassTags: [],
        scopeMemoryPaths: [],
      },
      investigation: { enabled: true, branchPrefix: "investigate/" },
      implementation: { inlineRefine: { enabled: true } },
      simplification: {
        cadence: { kind: "merge-count", threshold: 5 },
        trigger: "pre-review",
        everyMerges: 5,
        intervalHours: 24,
      },
      telemetry: { otel: true, stepSummary: true, sink: "step-summary" },
      dependabot: {
        autoTierEnabled: true,
        reviewOnlyDependencies: [],
        protectedPathPrefixes: [],
      },
      reviewers: { trustedBots: [] },
      extensions: {},
    },
  });
  assert.equal(stageCfg.harness, "codex-cli");
  assert.equal(stageCfg.model, "gpt-5.4");
});

test("claude-code driver enforces sandbox settings and blockOutsideReads; other harnesses reject blockOutsideReads", () => {
  const claude = HARNESS_DRIVERS["claude-code"];
  const readSettings = (args: readonly string[] | undefined) => {
    const idx = (args ?? []).indexOf("--settings");
    return JSON.parse(fs.readFileSync((args ?? [])[idx + 1] ?? "", "utf8"));
  };
  const sandboxed = claude.prepareInvocation({
    invocation: makeInvocation({
      blockOutsideReads: true,
      sandbox: {
        workspaceDir: process.cwd(),
        allowNetworkHosts: [],
        readOnlyPaths: [],
        mode: "bwrap",
      },
    }),
    promptText: "Inspect workspace.",
  });
  try {
    const parsed = readSettings(sandboxed.args);
    assert.equal(parsed.sandbox?.enabled, true);
    assert.equal(parsed.sandbox?.allowUnsandboxedCommands, false);
    assert.equal(parsed.sandbox?.failIfUnavailable, true);
    assert.deepEqual(parsed.sandbox?.network?.allowedDomains, [
      "github.com",
      "api.github.com",
    ]);
    assert.equal(parsed.permissions?.blockReadsOutsideWorkingDirectories, true);
  } finally {
    sandboxed.cleanup();
  }

  const external = claude.prepareInvocation({
    invocation: makeInvocation({
      sandbox: {
        workspaceDir: process.cwd(),
        allowNetworkHosts: [],
        readOnlyPaths: [],
        mode: "external",
      },
    }),
    promptText: "Inspect workspace externally.",
  });
  try {
    const parsed = readSettings(external.args);
    assert.equal(parsed.sandbox, undefined);
    assert.equal(
      parsed.permissions?.blockReadsOutsideWorkingDirectories,
      undefined,
    );
  } finally {
    external.cleanup();
  }

  for (const harnessId of [
    "codex-cli",
    "gemini-cli",
    "opencode",
    "openai-compatible-http",
  ] as const) {
    assert.throws(
      () =>
        HARNESS_DRIVERS[harnessId].prepareInvocation({
          invocation: makeInvocation({
            model: "gpt-5.4",
            blockOutsideReads: true,
          }),
          promptText: "Inspect workspace.",
        }),
      SecurityGuardError,
    );
  }
});

test("claude-code strips unsupported top-level if/then/else keywords from --json-schema while keeping schema body", () => {
  const driver = HARNESS_DRIVERS["claude-code"];
  const specSchemaPath = path.resolve(
    import.meta.dirname,
    "../../capabilities/pull-request-review/spec-verify.schema.json",
  );
  const schema = JSON.parse(fs.readFileSync(specSchemaPath, "utf8")) as Record<
    string,
    unknown
  >;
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
    const serialized = JSON.parse(args[idx + 1] ?? "{}") as Record<
      string,
      unknown
    >;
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
      sandbox: {
        workspaceDir: process.cwd(),
        allowNetworkHosts: [],
        readOnlyPaths: [],
        mode,
      },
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
    withRunnerEnv({ RUNNER_TEMP: runnerTemp }, () =>
      prepareBlockedRead().cleanup(),
    );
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
    String(
      missingRunnerRootProblem(undefined, selfHosted, "linux", noContainer),
    ),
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
  assert.equal(
    missingRunnerRootProblem(undefined, selfHosted, "darwin", noContainer),
    undefined,
  );
  assert.equal(
    missingRunnerRootProblem(
      undefined,
      selfHosted,
      "linux",
      (file) => file === "/.dockerenv",
    ),
    undefined,
  );
});

test("claude-code driver denies its own settings, manifest and runner root entries to sandboxed commands and the Read tool, read block or not", () => {
  const runnerRoot = "/opt/runner";
  for (const blockOutsideReads of [false, true]) {
    const prepared = HARNESS_DRIVERS["claude-code"].prepareInvocation({
      invocation: makeInvocation({
        blockOutsideReads,
        sandbox: {
          workspaceDir: process.cwd(),
          allowNetworkHosts: [],
          readOnlyPaths: [],
          mode: "bwrap",
        },
      }),
      promptText: "Inspect workspace.",
      runnerInstallRoot: runnerRoot,
    });
    try {
      const settingsFile = prepared.settingsFiles.find((file) =>
        file.endsWith("settings.json"),
      );
      assert.ok(settingsFile);
      const harnessRoot = fs.realpathSync(
        path.dirname(path.dirname(path.dirname(settingsFile))),
      );
      const settings = JSON.parse(fs.readFileSync(settingsFile, "utf8")) as {
        sandbox: { filesystem: { denyRead: string[] } };
        permissions: { deny: string[] };
      };
      const expected = [
        path.join(harnessRoot, "home/.claude/manifest.json"),
        path.join(harnessRoot, "home/.claude/settings.json"),
        ...RUNNER_ROOT_SECRET_ENTRIES.map((entry) =>
          path.join(runnerRoot, entry),
        ),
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
  const runnerTemp = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "runner-temp-")),
  );
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "harness-out-"));
  const prepare = (blockOutsideReads: boolean, tempRootDir?: string) =>
    HARNESS_DRIVERS["claude-code"].prepareInvocation({
      invocation: makeInvocation({
        blockOutsideReads,
        sandbox: {
          workspaceDir: process.cwd(),
          allowNetworkHosts: [],
          readOnlyPaths: [],
          mode: "bwrap",
        },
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
          prepared.isolatedHomeDir.startsWith(
            `${runnerTemp}/automation-harness-`,
          ),
          prepared.isolatedHomeDir,
        );
      } finally {
        prepared.cleanup();
      }
    });
    withRunnerEnv(
      { RUNNER_TEMP: "/srv/runner/_temp", GITHUB_ACTIONS: "true" },
      () => {
        assert.throws(
          () => prepare(true, outside),
          (error: unknown) =>
            error instanceof SecurityGuardError &&
            error.code === "HARNESS_TEMP_OUTSIDE_READ_BLOCK",
        );
        assert.deepEqual(fs.readdirSync(outside), []);
      },
    );
  } finally {
    fs.rmSync(runnerTemp, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("all 5 harness drivers disclose maxTurns, timeoutMs, UTC timestamps, and stage-calibrated pacing", () => {
  const startedAtMs = Date.parse("2026-12-22T18:00:00.000Z");
  const timeoutMs = 45 * 60_000;
  for (const harnessId of [
    "claude-code",
    "codex-cli",
    "gemini-cli",
    "opencode",
    "openai-compatible-http",
  ] as const) {
    const driver = getHarnessDriver(harnessId);
    const model =
      harnessId === "codex-cli"
        ? "gpt-5.4"
        : harnessId === "gemini-cli"
          ? "gemini-2.5-pro"
          : "claude-opus-4-6";
    const thorough = driver.prepareInvocation({
      invocation: makeInvocation({
        stage: "security-review",
        model,
        maxTurns: 40,
        credential: {
          provider: "env",
          authMode: "oauth-secret",
          envVar: driver.defaultEnvVar,
          secretName: driver.defaultEnvVar,
          value: `active-${harnessId}-secret`,
        },
      }),
      promptText: "Audit diff.",
      timeoutMs,
      startedAtMs,
      endpointUrl: "http://127.0.0.1:11434/v1/chat/completions",
      allowInsecureLocalHttp: true,
    });
    const fast = driver.prepareInvocation({
      invocation: makeInvocation({
        stage: "work-triage",
        model,
        maxTurns: 25,
        credential: {
          provider: "env",
          authMode: "oauth-secret",
          envVar: driver.defaultEnvVar,
          secretName: driver.defaultEnvVar,
          value: `active-${harnessId}-secret`,
        },
      }),
      promptText: "Triage item.",
      timeoutMs,
      startedAtMs,
      endpointUrl: "http://127.0.0.1:11434/v1/chat/completions",
      allowInsecureLocalHttp: true,
    });
    try {
      const capsTurns = harnessId === "claude-code";
      assert.equal(thorough.discloseLimits?.maxTurns, capsTurns, harnessId);
      assert.equal(thorough.discloseLimits?.timeoutMs, timeoutMs, harnessId);
      assert.equal(
        thorough.discloseLimits?.startedAt,
        "2026-12-22T18:00:00.000Z",
        harnessId,
      );
      assert.equal(
        thorough.discloseLimits?.deadlineAt,
        "2026-12-22T18:45:00.000Z",
        harnessId,
      );
      const thoroughPrompt =
        harnessId === "openai-compatible-http"
          ? ((
              JSON.parse(thorough.stdinText) as {
                messages: Array<{ content: string }>;
              }
            ).messages[0]?.content ?? "")
          : thorough.stdinText;
      const fastPrompt =
        harnessId === "openai-compatible-http"
          ? ((
              JSON.parse(fast.stdinText) as {
                messages: Array<{ content: string }>;
              }
            ).messages[0]?.content ?? "")
          : fast.stdinText;
      assert.match(thoroughPrompt, /\[execution-limits\]/u, harnessId);
      assert.equal(
        /max_turns=40/u.test(thoroughPrompt),
        capsTurns,
        `${harnessId}: only an enforced turn cap is stated`,
      );
      assert.match(thoroughPrompt, /timeout=2700s/u, harnessId);
      assert.match(
        thoroughPrompt,
        /started_at=2026-12-22T18:00:00\.000Z/u,
        harnessId,
      );
      assert.match(
        thoroughPrompt,
        /deadline_at=2026-12-22T18:45:00\.000Z/u,
        harnessId,
      );
      assert.match(thoroughPrompt, /thorough verification/u, harnessId);
      assert.match(fastPrompt, /finish concisely and promptly/u, harnessId);
    } finally {
      thorough.cleanup();
      fast.cleanup();
    }
  }
});
