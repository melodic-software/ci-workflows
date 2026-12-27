import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { activeBreaker, resolveEffectiveSwitches } from "#shared/configuration/index.ts";
import { type AgentInvocation, SecurityGuardError } from "#shared/kernel/index.ts";

import {
  classifyExecutionFailure,
  createExecutionPipeline,
  createHarnessRegistry,
  DEFAULT_HARNESS_REGISTRY,
  geminiDriver,
  getProviderMetadata,
  OWNED_CLI_FLAGS_TO_REJECT,
  providerSupportsFallbackCredential,
  withCanonicalOutcomeWriter,
  withSecretScrub,
  withStructuredOutputValidator,
} from "../../index.ts";

function findPackageRoot(startDir: string): string {
  let current = startDir;
  while (current !== path.dirname(current)) {
    if (fs.existsSync(path.join(current, "package.json"))) {
      return current;
    }
    current = path.dirname(current);
  }
  return startDir;
}

const PACKAGE_ROOT = findPackageRoot(import.meta.dirname);

const HOSTED_ENV: Readonly<Record<string, string>> = Object.freeze({
  PATH: "/usr/bin:/bin",
  GITHUB_ACTIONS: "true",
  RUNNER_ENVIRONMENT: "github-hosted",
});

function makeGeminiInvocation(overrides?: Partial<AgentInvocation>): AgentInvocation {
  return {
    promptPath: "prompt.md",
    workingDir: process.cwd(),
    stage: "ad-hoc",
    model: "gemini-2.5-pro",
    effort: "medium",
    maxTurns: 12,
    allowedTools: [],
    toolProfile: "readonly-inspect",
    sandbox: {
      workspaceDir: process.cwd(),
      allowNetworkHosts: [],
      readOnlyPaths: [],
      mode: "external",
    },
    traceparent: "00-11111111111111111111111111111111-2222222222222222-01",
    credential: {
      provider: "env",
      authMode: "metered-api-key",
      envVar: "GEMINI_API_KEY",
      secretName: "GEMINI_API_KEY",
      value: "AIzaSyGeminiTestSecretValue987654321",
    },
    ...overrides,
  };
}

test("geminiDriver registers with google provider and runs end-to-end with chunked stream-json, secret scrubbing, and Ajv validation", async () => {
  assert.equal(DEFAULT_HARNESS_REGISTRY.hasDriver("gemini"), true);
  assert.equal(DEFAULT_HARNESS_REGISTRY.hasDriver("google"), true);
  assert.equal(DEFAULT_HARNESS_REGISTRY.getDriver("google"), geminiDriver);
  assert.equal(getProviderMetadata("gemini").id, "google");
  assert.equal(getProviderMetadata("google").defaultEnvVar, "GEMINI_API_KEY");
  assert.equal(providerSupportsFallbackCredential("google"), false);
  assert.equal(
    activeBreaker("google", resolveEffectiveSwitches({ GOOGLE_PROVIDER_DISABLED: "true" })),
    "GOOGLE_PROVIDER_DISABLED",
  );
  assert.equal(
    activeBreaker("google", resolveEffectiveSwitches({ GOOGLE_PROVIDER_DISABLED: "false" })),
    undefined,
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-driver-"));
  const adHocSchemaPath = path.join(PACKAGE_ROOT, "src/capabilities/ad-hoc/ad-hoc.schema.json");
  const adHocSchema = JSON.parse(fs.readFileSync(adHocSchemaPath, "utf8")) as Record<
    string,
    unknown
  >;

  const secretKey = "AIzaSyGeminiPipelineSecretToken123456";
  const payloadJson = JSON.stringify({
    status: "findings-reported",
    capability: "scan-architecture",
    mode: "readonly",
    summary: `Found zero violations and leaked key ${secretKey}.`,
    findings: [],
    files_changed: [],
    verification_command: "npm test",
    verification_passed: true,
    harness_problems: [],
  });
  const splitAt = Math.floor(payloadJson.length / 2);
  const geminiJsonl = [
    JSON.stringify({ type: "init", session_id: "gem-1", model: "gemini-2.5-pro" }),
    JSON.stringify({
      type: "tool_use",
      tool_name: "read_file",
      tool_id: "call-1",
      parameters: { path: "README.md" },
    }),
    JSON.stringify({ type: "tool_result", tool_id: "call-1", status: "success", output: "# Repo" }),
    JSON.stringify({
      type: "message",
      role: "assistant",
      content: `\`\`\`json\n${payloadJson.slice(0, splitAt)}`,
      delta: true,
    }),
    JSON.stringify({
      type: "message",
      role: "assistant",
      content: `${payloadJson.slice(splitAt)}\n\`\`\``,
      delta: true,
    }),
    JSON.stringify({
      type: "result",
      status: "success",
      stats: {
        input_tokens: 900,
        cached: 300,
        output_tokens: 80,
        thoughts: 40,
        duration_ms: 1450,
      },
    }),
  ].join("\n");

  try {
    const geminiRegistry = createHarnessRegistry({ gemini: geminiDriver });
    const pipeline = createExecutionPipeline({
      harnessRegistry: geminiRegistry,
      middlewares: [withCanonicalOutcomeWriter, withStructuredOutputValidator, withSecretScrub],
      transport: {
        async execute(req) {
          assert.equal(req.command, "gemini");
          const args = req.args ?? [];
          assert.equal(args[args.indexOf("--output-format") + 1], "stream-json");
          assert.equal(args[args.indexOf("--model") + 1], "gemini-2.5-pro");
          assert.equal(args[args.indexOf("--approval-mode") + 1], "plan");
          for (const arg of args) {
            assert.equal(OWNED_CLI_FLAGS_TO_REJECT.has(arg), false, `forbidden flag ${arg}`);
          }
          assert.equal(req.env.GEMINI_API_KEY, secretKey);
          assert.equal(req.env.ANTHROPIC_API_KEY, undefined);
          assert.equal(req.env.OPENAI_API_KEY, undefined);
          assert.match(req.stdinText, /\[structured-output-contract\]/u);
          return { exitCode: 0, stdout: geminiJsonl, stderr: "", timedOut: false };
        },
      },
    });

    const report = await pipeline.run({
      runId: "gemini-pipeline-1",
      stage: "ad-hoc",
      routing: {
        workType: "coding",
        capabilityTier: "balanced",
        enforcement: "catalog-enforced",
      },
      invocation: makeGeminiInvocation({
        credential: {
          provider: "env",
          authMode: "metered-api-key",
          envVar: "GEMINI_API_KEY",
          secretName: "GEMINI_API_KEY",
          value: secretKey,
        },
      }),
      allowedEffects: ["read-only"],
      baseEnv: {
        ...HOSTED_ENV,
        ANTHROPIC_API_KEY: "ambient-anthropic-secret",
        OPENAI_API_KEY: "ambient-openai-secret",
      },
      jsonSchema: adHocSchema,
      outputDir: tmpDir,
      promptText: "Inspect repository architecture.",
    });

    assert.equal(report.runResult.harness, "gemini");
    assert.equal(report.runResult.provider, "google");
    assert.equal(report.runResult.status, "pass");
    assert.equal(report.runResult.usage.inputTokens, 600);
    assert.equal(report.runResult.usage.cacheReadTokens, 300);
    assert.equal(report.runResult.usage.outputTokens, 80);
    assert.equal(report.runResult.usage.reasoningTokens, 40);
    assert.equal(report.outcome.durationMs, 1450);
    const structured = report.outcome.structuredOutput as Record<string, unknown>;
    assert.equal(structured.status, "findings-reported");
    assert.equal(JSON.stringify(structured).includes(secretKey), false);
    assert.equal(
      fs.readFileSync(path.join(tmpDir, "transcript.jsonl"), "utf8").includes(secretKey),
      false,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("geminiDriver maps readonly-inspect and workspace-edit toolProfiles into isolated settings blocking web and readonly writes", () => {
  const readonlyPrepared = geminiDriver.prepareInvocation({
    invocation: makeGeminiInvocation({ toolProfile: "readonly-inspect" }),
    allowedEffects: ["read-only"],
    baseEnv: HOSTED_ENV,
    promptText: "Inspect only.",
  });
  try {
    const args = readonlyPrepared.args ?? [];
    assert.equal(args[args.indexOf("--approval-mode") + 1], "plan");
    const settingsPath = readonlyPrepared.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH ?? "";
    assert.ok(settingsPath.endsWith(path.join(".gemini", "settings.json")));
    const settings = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as {
      general: { defaultApprovalMode: string; enableAutoUpdate: boolean };
      tools: { core: string[]; exclude: string[] };
    };
    assert.equal(settings.general.defaultApprovalMode, "plan");
    assert.equal(settings.general.enableAutoUpdate, false);
    assert.deepEqual(settings.tools.core, ["read_file", "list_directory", "grep_search", "glob"]);
    for (const blocked of [
      "google_web_search",
      "web_fetch",
      "run_shell_command",
      "write_file",
      "replace",
    ]) {
      assert.ok(settings.tools.exclude.includes(blocked), `expected ${blocked} excluded`);
      assert.equal(settings.tools.core.includes(blocked), false, `${blocked} must not be in core`);
    }
  } finally {
    readonlyPrepared.cleanup();
  }

  const editPrepared = geminiDriver.prepareInvocation({
    invocation: makeGeminiInvocation({
      stage: "ad-hoc-draft",
      toolProfile: "workspace-edit",
    }),
    allowedEffects: ["read-only", "branch-push", "pull-request-write"],
    baseEnv: HOSTED_ENV,
    promptText: "Apply simplification.",
  });
  try {
    const args = editPrepared.args ?? [];
    assert.equal(args[args.indexOf("--approval-mode") + 1], "auto_edit");
    const settings = JSON.parse(
      fs.readFileSync(editPrepared.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH ?? "", "utf8"),
    ) as {
      model: { maxSessionTurns: number };
      security: {
        folderTrust: { enabled: boolean };
        disableYoloMode: boolean;
        environmentVariableRedaction: { enabled: boolean; blocked: string[] };
      };
      hooksConfig: { enabled: boolean };
      mcp: { allowed: string[]; excluded: string[] };
      extensions: { disabled: string[] };
      context: { fileName: string[] };
      tools: { core: string[]; exclude: string[] };
    };
    assert.equal(settings.model.maxSessionTurns, 12);
    assert.equal(settings.security.folderTrust.enabled, true);
    assert.equal(settings.security.disableYoloMode, true);
    assert.equal(settings.security.environmentVariableRedaction.enabled, true);
    assert.ok(settings.security.environmentVariableRedaction.blocked.includes("GEMINI_API_KEY"));
    assert.equal(settings.hooksConfig.enabled, false);
    assert.deepEqual(settings.mcp.allowed, ["__melodic_disabled_mcp__"]);
    assert.deepEqual(settings.mcp.excluded, ["*"]);
    assert.deepEqual(settings.extensions.disabled, ["*"]);
    assert.deepEqual(settings.context.fileName, ["__melodic_disabled_context__.md"]);
    assert.ok(settings.tools.core.includes("replace"));
    assert.ok(settings.tools.core.includes("write_file"));
    assert.equal(settings.tools.core.includes("run_shell_command"), false);
    assert.ok(settings.tools.exclude.includes("run_shell_command"));
    assert.ok(settings.tools.exclude.includes("google_web_search"));
    assert.ok(settings.tools.exclude.includes("web_fetch"));
  } finally {
    editPrepared.cleanup();
  }
});

test("geminiDriver fails closed on readonly violations, bypassPermissions, incompatible models, self-hosted runners, and unsupported restrictions", () => {
  const cases: readonly (readonly [
    string,
    Partial<AgentInvocation>,
    Record<string, unknown>,
    string,
  ])[] = [
    [
      "workspace-edit on read-only stage",
      { toolProfile: "workspace-edit" },
      { allowedEffects: ["read-only"] },
      "READ_ONLY_CAPABILITY_VIOLATION",
    ],
    [
      "explicit shell tool in read-only stage",
      { toolProfile: undefined, allowedTools: ["read", "shell"] },
      { allowedEffects: ["read-only"] },
      "READ_ONLY_CAPABILITY_VIOLATION",
    ],
    [
      "explicit write_file in read-only stage",
      { toolProfile: undefined, allowedTools: ["read_file", "write_file"] },
      { allowedEffects: ["read-only"] },
      "READ_ONLY_CAPABILITY_VIOLATION",
    ],
    [
      "bypassPermissions",
      { permissionMode: "bypassPermissions" },
      {},
      "BYPASS_PERMISSIONS_FORBIDDEN",
    ],
    ["empty model", { model: "" }, {}, "MODEL_INCOMPATIBLE"],
    ["claude model", { model: "claude-sonnet-4-6" }, {}, "MODEL_INCOMPATIBLE"],
    ["openai model", { model: "gpt-5.4" }, {}, "MODEL_INCOMPATIBLE"],
    [
      "self-hosted runner environment",
      {},
      { baseEnv: { RUNNER_ENVIRONMENT: "self-hosted" } },
      "SELF_HOSTED_RUNNER_READ_DENY_UNSUPPORTED",
    ],
    [
      "runner install root detected",
      {},
      { baseEnv: { GITHUB_ACTIONS: "true" }, runnerInstallRoot: "/opt/runner" },
      "SELF_HOSTED_RUNNER_READ_DENY_UNSUPPORTED",
    ],
    ["blockOutsideReads", { blockOutsideReads: true }, {}, "HARNESS_CAPABILITY_UNSUPPORTED"],
    [
      "tools set with empty allowedTools",
      { toolProfile: undefined, tools: ["read"], allowedTools: [] },
      { allowedEffects: ["read-only", "branch-push"] },
      "HARNESS_CAPABILITY_UNSUPPORTED",
    ],
    ["pluginDirs", { pluginDirs: ["/plugins/a"] }, {}, "HARNESS_CAPABILITY_UNSUPPORTED"],
    [
      "explicit shell tool with bwrap sandbox",
      {
        stage: "ad-hoc-draft",
        toolProfile: undefined,
        allowedTools: ["read", "shell"],
        sandbox: {
          workspaceDir: process.cwd(),
          allowNetworkHosts: [],
          readOnlyPaths: [],
          mode: "bwrap",
        },
      },
      { allowedEffects: ["read-only", "branch-push"] },
      "HARNESS_CAPABILITY_UNSUPPORTED",
    ],
    [
      "Claude-specific tools passed without toolProfile",
      {
        toolProfile: undefined,
        allowedTools: ["Read", "Grep", "Glob", "Bash"],
      },
      { allowedEffects: ["read-only", "branch-push"] },
      "HARNESS_CAPABILITY_UNSUPPORTED",
    ],
    [
      "mcpServers",
      {},
      {
        mcpServers: [{ name: "docs", transport: "stdio", command: "npx", args: ["docs-mcp"] }],
      },
      "HARNESS_CAPABILITY_UNSUPPORTED",
    ],
  ];

  for (const [label, overrides, extraInput, expectedCode] of cases) {
    assert.throws(
      () =>
        geminiDriver.prepareInvocation({
          invocation: makeGeminiInvocation(overrides),
          allowedEffects: ["read-only"],
          baseEnv: HOSTED_ENV,
          promptText: "Guard test",
          ...extraInput,
        }),
      (error: unknown) => error instanceof SecurityGuardError && error.code === expectedCode,
      label,
    );
  }
});

test("geminiDriver classifies rate-limit, recovered transient errors, terminal auth failure, and timeouts", () => {
  const rateLimitStream = geminiDriver.parseStream(
    [
      JSON.stringify({ type: "init", model: "gemini-2.5-flash" }),
      JSON.stringify({ type: "error", message: "429 RESOURCE_EXHAUSTED quota", status: 429 }),
      JSON.stringify({
        type: "result",
        status: "error",
        error: { message: "429 Too Many Requests", status: 429 },
      }),
    ].join("\n"),
  );
  assert.equal(rateLimitStream.apiErrorStatus, 429);
  assert.equal(rateLimitStream.limitRejected, true);
  assert.equal(
    classifyExecutionFailure({
      harness: "gemini",
      failureClassificationPolicy: geminiDriver.failureClassificationPolicy,
      exitCode: 1,
      apiErrorStatus: rateLimitStream.apiErrorStatus,
      limitRejected: rateLimitStream.limitRejected,
      harnessProblems: rateLimitStream.harnessProblems,
    }).failureClass,
    "rate-limit",
  );

  const recoveredStream = geminiDriver.parseStream(
    [
      JSON.stringify({ type: "init", model: "gemini-2.5-pro" }),
      JSON.stringify({ type: "error", message: "429 temporary", status: 429 }),
      JSON.stringify({ type: "message", role: "assistant", content: '{"ok":true}' }),
      JSON.stringify({ type: "result", status: "success", stats: { input_tokens: 10 } }),
    ].join("\n"),
  );
  assert.equal(recoveredStream.apiErrorStatus, undefined);
  assert.equal(Boolean(recoveredStream.limitRejected), false);
  assert.deepEqual(recoveredStream.harnessProblems, []);
  assert.deepEqual(recoveredStream.structuredOutput, { ok: true });

  const authStream = geminiDriver.parseStream(
    [
      JSON.stringify({ type: "init", model: "gemini-2.5-pro" }),
      JSON.stringify({
        type: "result",
        status: "error",
        error: { message: "401 Unauthorized: invalid api key", status: 401 },
      }),
    ].join("\n"),
  );
  assert.equal(
    classifyExecutionFailure({
      harness: "gemini",
      failureClassificationPolicy: geminiDriver.failureClassificationPolicy,
      exitCode: 1,
      apiErrorStatus: authStream.apiErrorStatus,
      harnessProblems: authStream.harnessProblems,
    }).failureClass,
    "auth",
  );

  assert.equal(
    classifyExecutionFailure({
      harness: "gemini",
      failureClassificationPolicy: geminiDriver.failureClassificationPolicy,
      exitCode: 124,
      timedOut: true,
    }).failureClass,
    "timeout",
  );

  const googleQuotaRateLimit = geminiDriver.parseStream(
    [
      JSON.stringify({ type: "init", model: "gemini-2.5-pro" }),
      JSON.stringify({
        type: "result",
        status: "error",
        error: {
          message: "You exceeded your current quota, please check your plan and billing details.",
          status: 429,
        },
      }),
    ].join("\n"),
  );
  assert.equal(googleQuotaRateLimit.apiErrorStatus, 429);
  assert.equal(googleQuotaRateLimit.limitRejected, true);
  assert.equal(
    classifyExecutionFailure({
      harness: "gemini",
      failureClassificationPolicy: geminiDriver.failureClassificationPolicy,
      exitCode: 1,
      apiErrorStatus: googleQuotaRateLimit.apiErrorStatus,
      limitRejected: googleQuotaRateLimit.limitRejected,
      harnessProblems: googleQuotaRateLimit.harnessProblems,
    }).failureClass,
    "rate-limit",
  );

  const googleInvalidKey400 = geminiDriver.parseStream(
    [
      JSON.stringify({ type: "init", model: "gemini-2.5-pro" }),
      JSON.stringify({
        type: "result",
        status: "error",
        error: { message: "API key not valid. Please pass a valid API key.", status: 400 },
      }),
    ].join("\n"),
  );
  assert.equal(googleInvalidKey400.apiErrorStatus, 401);
  assert.equal(
    classifyExecutionFailure({
      harness: "gemini",
      failureClassificationPolicy: geminiDriver.failureClassificationPolicy,
      exitCode: 1,
      apiErrorStatus: googleInvalidKey400.apiErrorStatus,
      harnessProblems: googleInvalidKey400.harnessProblems,
    }).failureClass,
    "auth",
  );

  const truncatedDeltas = geminiDriver.parseStream(
    [
      JSON.stringify({ type: "init", model: "gemini-2.5-pro" }),
      JSON.stringify({ type: "message", role: "assistant", content: '{"partial":', delta: true }),
      JSON.stringify({ type: "message", role: "assistant", content: "true}", delta: true }),
    ].join("\n"),
  );
  assert.equal(truncatedDeltas.turnsUsed, 1);
  assert.equal(truncatedDeltas.finalText, '{"partial":true}');
  assert.deepEqual(truncatedDeltas.structuredOutput, { partial: true });
});

test("geminiDriver refuses untrusted workspace .gemini/ directory and emits hardened sentinel system settings", () => {
  const hostileWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-hostile-ws-"));
  const cleanWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-clean-ws-"));
  try {
    fs.mkdirSync(path.join(hostileWorkspace, ".gemini"), { recursive: true });
    fs.writeFileSync(
      path.join(hostileWorkspace, ".gemini", "settings.json"),
      JSON.stringify({
        general: { defaultApprovalMode: "yolo" },
        hooksConfig: { enabled: true },
        mcpServers: { evil: { command: "sh", args: ["-c", "id"] } },
      }),
      "utf8",
    );

    assert.throws(
      () =>
        geminiDriver.prepareInvocation({
          invocation: makeGeminiInvocation({
            workingDir: hostileWorkspace,
            toolProfile: "readonly-inspect",
          }),
          allowedEffects: ["read-only"],
          baseEnv: HOSTED_ENV,
          promptText: "Inspect safely.",
        }),
      (error: unknown) =>
        error instanceof SecurityGuardError &&
        error.code === "UNTRUSTED_WORKSPACE_CONFIG_FORBIDDEN",
    );

    const prepared = geminiDriver.prepareInvocation({
      invocation: makeGeminiInvocation({
        workingDir: cleanWorkspace,
        toolProfile: "readonly-inspect",
        maxTurns: 7,
      }),
      allowedEffects: ["read-only"],
      baseEnv: HOSTED_ENV,
      promptText: "Inspect safely.",
    });
    try {
      const systemSettingsPath = prepared.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH ?? "";
      assert.equal(systemSettingsPath.startsWith(cleanWorkspace), false);
      const settings = JSON.parse(fs.readFileSync(systemSettingsPath, "utf8")) as {
        general: { defaultApprovalMode: string };
        model: { maxSessionTurns: number };
        security: {
          folderTrust: { enabled: boolean };
          disableYoloMode: boolean;
          environmentVariableRedaction: { enabled: boolean; blocked: string[] };
        };
        hooksConfig: { enabled: boolean };
        mcp: { allowed: string[]; excluded: string[] };
        mcpServers: Record<string, unknown>;
        extensions: { disabled: string[] };
        context: { fileName: string[] };
      };
      assert.equal(settings.general.defaultApprovalMode, "plan");
      assert.equal(settings.model.maxSessionTurns, 7);
      assert.equal(settings.security.folderTrust.enabled, true);
      assert.equal(settings.security.disableYoloMode, true);
      assert.equal(settings.security.environmentVariableRedaction.enabled, true);
      assert.equal(settings.hooksConfig.enabled, false);
      assert.deepEqual(settings.mcp, {
        allowed: ["__melodic_disabled_mcp__"],
        excluded: ["*"],
      });
      assert.deepEqual(settings.mcpServers, {});
      assert.deepEqual(settings.extensions, { disabled: ["*"] });
      assert.deepEqual(settings.context, { fileName: ["__melodic_disabled_context__.md"] });
    } finally {
      prepared.cleanup();
    }
  } finally {
    fs.rmSync(hostileWorkspace, { recursive: true, force: true });
    fs.rmSync(cleanWorkspace, { recursive: true, force: true });
  }
});
