import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { activeKillSwitch, resolveEffectiveSwitches } from "#shared/configuration/index.ts";
import { type AgentInvocation, SecurityGuardError } from "#shared/kernel/index.ts";
import { readOutputSchema } from "#shared/runtime/index.ts";

import {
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
import { TEST_MODELS } from "../../invocation-models.fixture.ts";
import { HOSTED_ENV, makeGeminiInvocation, PACKAGE_ROOT } from "./gemini.fixture.ts";

test("geminiDriver registers with google provider and runs end-to-end with chunked stream-json, secret scrubbing, and Ajv validation", async () => {
  assert.equal(DEFAULT_HARNESS_REGISTRY.hasDriver("gemini"), true);
  assert.equal(DEFAULT_HARNESS_REGISTRY.hasDriver("google"), true);
  assert.equal(DEFAULT_HARNESS_REGISTRY.getDriver("google"), geminiDriver);
  assert.equal(getProviderMetadata("gemini").id, "google");
  assert.equal(getProviderMetadata("google").defaultEnvVar, "GEMINI_API_KEY");
  assert.equal(providerSupportsFallbackCredential("google"), false);
  assert.equal(
    activeKillSwitch("google", resolveEffectiveSwitches({ GOOGLE_PROVIDER_DISABLED: "true" })),
    "GOOGLE_PROVIDER_DISABLED",
  );
  assert.equal(
    activeKillSwitch("google", resolveEffectiveSwitches({ GOOGLE_PROVIDER_DISABLED: "false" })),
    undefined,
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-driver-"));
  const adHocSchemaPath = path.join(PACKAGE_ROOT, "src/capabilities/ad-hoc/ad-hoc.schema.json");
  const adHocSchema = readOutputSchema(adHocSchemaPath);

  const secretKey = "AIzaSyGeminiPipelineSecretToken123456";
  const payloadJson = JSON.stringify({
    status: "findings-reported",
    capability: "scan-architecture",
    mode: "readonly",
    summary: `Found zero violations and leaked key ${secretKey}.`,
    changes: [],
    findings: [],
    files_changed: [],
    checks: [{ command: "npm test", result: "passed", detail: "" }],
    remaining_work: [],
    risk: null,
    harness_problems: [],
  });
  const splitAt = Math.floor(payloadJson.length / 2);
  const geminiJsonl = [
    JSON.stringify({ type: "init", session_id: "gem-1", model: TEST_MODELS.gemini }),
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
      stats: { input_tokens: 900, cached: 300, output_tokens: 80, thoughts: 40, duration_ms: 1450 },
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
          assert.equal(args[args.indexOf("--model") + 1], TEST_MODELS.gemini);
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
      routing: { workType: "coding", capabilityTier: "balanced", enforcement: "catalog-enforced" },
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

test("geminiDriver maps readonly-inspect and workspace-edit toolProfiles into isolated settings with web tools and without a shell or readonly writes", () => {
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
      tools: { core: string[]; exclude: string[]; allowed: string[] };
    };
    assert.equal(settings.general.defaultApprovalMode, "plan");
    assert.equal(settings.general.enableAutoUpdate, false);
    const webTools = ["google_web_search", "web_fetch"];
    assert.deepEqual(settings.tools.core, [
      "read_file",
      "list_directory",
      "grep_search",
      "glob",
      ...webTools,
    ]);
    assert.deepEqual(settings.tools.allowed, webTools, "plan mode refuses web_fetch otherwise");
    for (const blocked of ["run_shell_command", "write_file", "replace"]) {
      assert.ok(settings.tools.exclude.includes(blocked), `expected ${blocked} excluded`);
      assert.equal(settings.tools.core.includes(blocked), false, `${blocked} must not be in core`);
    }
  } finally {
    readonlyPrepared.cleanup();
  }

  const editPrepared = geminiDriver.prepareInvocation({
    invocation: makeGeminiInvocation({ stage: "ad-hoc-draft", toolProfile: "workspace-edit" }),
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
    assert.deepEqual(settings.context.fileName, ["AGENTS.md"]);
    assert.ok(settings.tools.core.includes("replace"));
    assert.ok(settings.tools.core.includes("write_file"));
    assert.equal(settings.tools.core.includes("run_shell_command"), false);
    assert.ok(settings.tools.exclude.includes("run_shell_command"));
    assert.ok(settings.tools.core.includes("google_web_search"));
    assert.ok(settings.tools.core.includes("web_fetch"));
  } finally {
    editPrepared.cleanup();
  }
});

test("geminiDriver names the standards checkout and the folders of the setup only for an agent with a shell", () => {
  const readVariables = (tool: string) => {
    const { env, cleanup } = geminiDriver.prepareInvocation({
      invocation: makeGeminiInvocation({
        stage: "ad-hoc-draft",
        toolProfile: undefined,
        allowedTools: ["read", tool],
        standardsDir: "/runner/standards",
        shellPath: "/setup/b:/setup/a",
      }),
      allowedEffects: ["read-only", "branch-push"],
      baseEnv: HOSTED_ENV,
      promptText: "Implement change",
    });
    cleanup();
    return [env.STANDARDS_DIR, env.GH_PREFLIGHT_PROVIDERS, env.PATH];
  };
  assert.deepEqual(readVariables("shell"), [
    "/runner/standards",
    "/runner/standards/components/preflight-providers/manifest.json",
    `/setup/b:/setup/a:${HOSTED_ENV.PATH ?? ""}`,
  ]);
  assert.deepEqual(readVariables("write_file"), [undefined, undefined, HOSTED_ENV.PATH]);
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
    ["harnessSettings", { harnessSettings: {} }, {}, "HARNESS_CAPABILITY_UNSUPPORTED"],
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
        sandbox: { workspaceDir: process.cwd(), readOnlyPaths: [], mode: "bwrap" },
      },
      { allowedEffects: ["read-only", "branch-push"] },
      "HARNESS_CAPABILITY_UNSUPPORTED",
    ],
    [
      "Claude-specific tools passed without toolProfile",
      { toolProfile: undefined, allowedTools: ["Read", "Grep", "Glob", "Bash"] },
      { allowedEffects: ["read-only", "branch-push"] },
      "HARNESS_CAPABILITY_UNSUPPORTED",
    ],
    [
      "mcpServers",
      {},
      { mcpServers: [{ name: "docs", transport: "stdio", command: "npx", args: ["docs-mcp"] }] },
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
