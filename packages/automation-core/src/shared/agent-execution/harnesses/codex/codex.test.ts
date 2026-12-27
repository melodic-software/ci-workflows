import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { activeBreaker, resolveEffectiveSwitches } from "#shared/configuration/index.ts";
import { type AgentInvocation, SecurityGuardError } from "#shared/kernel/index.ts";

import {
  classifyExecutionFailure,
  codexDriver,
  createExecutionPipeline,
  createHarnessRegistry,
  DEFAULT_HARNESS_REGISTRY,
  providerSupportsFallbackCredential,
  resolveRunnerCredentialValue,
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

function makeCodexInvocation(overrides?: Partial<AgentInvocation>): AgentInvocation {
  return {
    promptPath: "prompt.md",
    workingDir: process.cwd(),
    stage: "work-implementation",
    model: "gpt-6.3-astra",
    effort: "high",
    maxTurns: 12,
    allowedTools: [],
    sandbox: {
      workspaceDir: process.cwd(),
      allowNetworkHosts: [],
      readOnlyPaths: [],
      mode: "external",
    },
    traceparent: "00-11111111111111111111111111111111-2222222222222222-01",
    credential: {
      provider: "env",
      authMode: "oauth-secret",
      envVar: "CODEX_AUTH_JSON",
      secretName: "CODEX_AUTH_JSON",
      value: JSON.stringify({
        auth_mode: "chatgpt",
        OPENAI_API_KEY: null,
        tokens: { access_token: "at-default-token-123456" },
      }),
    },
    ...overrides,
  };
}

test("codexDriver runs through createExecutionPipeline with secret scrubbing, normalized usage, and real Ajv schema validation", async () => {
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
  const codeReviewSchemaPath = path.join(
    PACKAGE_ROOT,
    "src/capabilities/pull-request-review/code-review.schema.json",
  );
  const codeReviewSchema = JSON.parse(fs.readFileSync(codeReviewSchemaPath, "utf8")) as Record<
    string,
    unknown
  >;

  const opaqueRefreshToken = "rt-opaque-refresh-token-987654321";
  const oauthJson = JSON.stringify({
    auth_mode: "chatgpt",
    OPENAI_API_KEY: null,
    tokens: {
      access_token: "at-opaque-access-token-123456789",
      refresh_token: opaqueRefreshToken,
    },
  });
  const codexJsonl = [
    JSON.stringify({ type: "thread.started", thread_id: "thread-1" }),
    JSON.stringify({ type: "turn.started" }),
    JSON.stringify({
      type: "item.completed",
      item: {
        id: "item_0",
        type: "agent_message",
        text: JSON.stringify({
          verdict: "pass",
          head_sha: "a".repeat(40),
          coverage_mode: "full",
          files_reviewed: ["src/index.ts"],
          summary: `Clean diff with leaked token ${opaqueRefreshToken}.`,
          findings: [],
          partition_id: null,
          harness_problems: null,
        }),
      },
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
      middlewares: [withCanonicalOutcomeWriter, withStructuredOutputValidator, withSecretScrub],
      transport: {
        async execute(req) {
          assert.equal(req.command, "codex");
          for (const flag of [
            "--json",
            "--ephemeral",
            "--ignore-rules",
            "--strict-config",
            "--output-schema",
          ]) {
            assert.ok(req.args?.includes(flag), `missing flag ${flag}`);
          }
          assert.equal(req.args?.includes("--web-search"), false);
          assert.equal(req.args?.includes("--effort"), false);
          return { exitCode: 0, stdout: codexJsonl, stderr: "", timedOut: false };
        },
      },
    });

    const invocation = makeCodexInvocation({
      permissionMode: "dontAsk",
      credential: {
        provider: "env",
        authMode: "oauth-secret",
        envVar: "CODEX_AUTH_JSON",
        secretName: "CODEX_AUTH_JSON",
        value: oauthJson,
      },
    });

    const report = await pipeline.run({
      runId: "codex-pipeline-1",
      stage: "work-implementation",
      routing: {
        workType: "coding",
        capabilityTier: "balanced",
        enforcement: "catalog-enforced",
      },
      invocation,
      allowedEffects: ["branch-push"],
      baseEnv: HOSTED_ENV,
      jsonSchema: codeReviewSchema,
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
    assert.equal(report.runResult.usage.inputTokens, 800);
    assert.equal(report.runResult.usage.cacheReadTokens, 400);
    assert.equal(report.runResult.usage.outputTokens, 45);
    const structured = report.outcome.structuredOutput as Record<string, unknown>;
    assert.equal(structured.verdict, "pass");
    assert.equal("partition_id" in structured, false);
    assert.equal("harness_problems" in structured, false);
    assert.equal(JSON.stringify(structured).includes(opaqueRefreshToken), false);
    assert.equal(
      fs.readFileSync(path.join(tmpDir, "transcript.jsonl"), "utf8").includes(opaqueRefreshToken),
      false,
    );

    await assert.rejects(
      () =>
        pipeline.run({
          runId: "codex-mismatch-1",
          stage: "code-review",
          harness: "codex",
          provider: "anthropic",
          routing: {
            workType: "review",
            capabilityTier: "balanced",
            enforcement: "catalog-enforced",
          },
          invocation,
          baseEnv: HOSTED_ENV,
          outputDir: tmpDir,
          promptText: "Mismatch check",
        }),
      (error: unknown) =>
        error instanceof SecurityGuardError && error.code === "PROVIDER_HARNESS_MISMATCH",
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("codexDriver derives sandbox from allowedEffects, writes hardened config.toml, and materializes vault-exec auth.json", async () => {
  const readOnlyPrepared = codexDriver.prepareInvocation({
    invocation: makeCodexInvocation({ permissionMode: "dontAsk" }),
    allowedEffects: ["read-only"],
    baseEnv: HOSTED_ENV,
    runnerInstallRoot: "/opt/runner",
    promptText: "Review only",
  });
  try {
    assert.ok(readOnlyPrepared.args?.includes("read-only"));
    assert.ok(!readOnlyPrepared.args?.includes("workspace-write"));
    const configTomlPath = path.join(readOnlyPrepared.env.CODEX_HOME ?? "", "config.toml");
    assert.equal(fs.existsSync(configTomlPath), true);
    const configToml = fs.readFileSync(configTomlPath, "utf8");
    assert.match(configToml, /project_doc_max_bytes = 0/u);
    assert.match(configToml, /web_search = "disabled"/u);
    assert.match(configToml, /model_reasoning_effort = "high"/u);
    assert.match(configToml, /\[sandbox_workspace_write\]/u);
    assert.match(configToml, /exclude_slash_tmp = true/u);
    assert.match(configToml, /exclude_tmpdir_env_var = true/u);
    assert.match(configToml, /\[shell_environment_policy\]/u);
    assert.equal(readOnlyPrepared.discloseLimits?.maxTurns, false);
    assert.doesNotMatch(readOnlyPrepared.stdinText, /max_turns=/u);
  } finally {
    readOnlyPrepared.cleanup();
  }

  const oauthCred = await resolveRunnerCredentialValue({
    provider: "openai",
    authMode: "oauth-secret",
    secretProvider: "vault-exec",
    command: ["vault", "kv", "get", "codex"],
    executor: async () => ({
      stdout: JSON.stringify({
        data: {
          data: { tokens: { access_token: "tok-test-1", refresh_token: "rt-strip-from-disk" } },
        },
      }),
      stderr: "",
    }),
  });
  const oauthPrepared = codexDriver.prepareInvocation({
    invocation: makeCodexInvocation({
      stage: "work-implementation",
      permissionMode: undefined,
      credential: oauthCred,
    }),
    allowedEffects: ["branch-push"],
    baseEnv: HOSTED_ENV,
    promptText: "Implement change",
  });
  try {
    assert.ok(oauthPrepared.args?.includes("workspace-write"));
    assert.equal(oauthPrepared.env.CODEX_AUTH_JSON, undefined);
    const authFile = path.join(oauthPrepared.env.CODEX_HOME ?? "", "auth.json");
    assert.equal(fs.existsSync(authFile), true);
    assert.deepEqual(JSON.parse(fs.readFileSync(authFile, "utf8")), {
      tokens: { access_token: "tok-test-1", refresh_token: "" },
    });
  } finally {
    oauthPrepared.cleanup();
  }

  const meteredPrepared = codexDriver.prepareInvocation({
    invocation: makeCodexInvocation({
      stage: "code-review",
      credential: {
        provider: "env",
        authMode: "metered-api-key",
        envVar: "OPENAI_API_KEY",
        secretName: "OPENAI_API_KEY",
        value: "sk-metered-key-test",
      },
    }),
    allowedEffects: ["read-only"],
    baseEnv: HOSTED_ENV,
    promptText: "Metered review",
  });
  try {
    assert.equal(meteredPrepared.env.CODEX_API_KEY, "sk-metered-key-test");
    assert.equal(meteredPrepared.env.OPENAI_API_KEY, undefined);
    assert.equal(
      fs.existsSync(path.join(meteredPrepared.env.CODEX_HOME ?? "", "auth.json")),
      false,
    );
  } finally {
    meteredPrepared.cleanup();
  }
});

test("codexDriver fails closed on unsupported restrictions, incompatible models, and metered API keys in oauth auth.json", () => {
  const cases: readonly (readonly [
    string,
    Partial<AgentInvocation>,
    Record<string, unknown>,
    string,
  ])[] = [
    ["blockOutsideReads", { blockOutsideReads: true }, {}, "HARNESS_CAPABILITY_UNSUPPORTED"],
    ["disallowedTools", { disallowedTools: ["Bash"] }, {}, "HARNESS_CAPABILITY_UNSUPPORTED"],
    ["tools", { tools: ["Read"] }, {}, "HARNESS_CAPABILITY_UNSUPPORTED"],
    ["allowedTools", { allowedTools: ["read"] }, {}, "HARNESS_CAPABILITY_UNSUPPORTED"],
    ["pluginDirs", { pluginDirs: ["/plugins/a"] }, {}, "HARNESS_CAPABILITY_UNSUPPORTED"],
    ["skills", { skills: ["skill-a"] }, {}, "HARNESS_CAPABILITY_UNSUPPORTED"],
    [
      "readOnlyPaths",
      {
        sandbox: {
          workspaceDir: process.cwd(),
          allowNetworkHosts: [],
          readOnlyPaths: ["/tmp"],
          mode: "external",
        },
      },
      {},
      "HARNESS_CAPABILITY_UNSUPPORTED",
    ],
    [
      "allowNetworkHosts",
      {
        sandbox: {
          workspaceDir: process.cwd(),
          allowNetworkHosts: ["api.openai.com"],
          readOnlyPaths: [],
          mode: "external",
        },
      },
      {},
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
    ["claude model", { model: "opus" }, {}, "MODEL_INCOMPATIBLE"],
    [
      "bypassPermissions",
      { permissionMode: "bypassPermissions" },
      {},
      "BYPASS_PERMISSIONS_FORBIDDEN",
    ],
    [
      "metered api key inside oauth auth.json",
      {
        credential: {
          provider: "env",
          authMode: "oauth-secret",
          envVar: "CODEX_AUTH_JSON",
          secretName: "CODEX_AUTH_JSON",
          value: JSON.stringify({
            OPENAI_API_KEY: "sk-metered-should-fail",
            tokens: { access_token: "tok-1" },
          }),
        },
      },
      {},
      "METERED_API_KEY_FORBIDDEN",
    ],
    [
      "oauth auth.json on untrusted code-review stage",
      { stage: "code-review" },
      {},
      "OAUTH_FILE_UNTRUSTED_STAGE_FORBIDDEN",
    ],
    [
      "oauth auth.json on exploration stage",
      { stage: "exploration" },
      {},
      "OAUTH_FILE_UNTRUSTED_STAGE_FORBIDDEN",
    ],
    [
      "oauth auth.json on research stage",
      { stage: "research" },
      {},
      "OAUTH_FILE_UNTRUSTED_STAGE_FORBIDDEN",
    ],
    [
      "oauth auth.json on triage-work-item alias",
      { stage: "triage-work-item" },
      {},
      "OAUTH_FILE_UNTRUSTED_STAGE_FORBIDDEN",
    ],
    [
      "oauth auth.json on unknown stage",
      { stage: "custom-unknown-stage" },
      {},
      "OAUTH_FILE_UNTRUSTED_STAGE_FORBIDDEN",
    ],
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
    [
      "missing tokens.access_token in oauth auth.json",
      {
        credential: {
          provider: "env",
          authMode: "oauth-secret",
          envVar: "CODEX_AUTH_JSON",
          secretName: "CODEX_AUTH_JSON",
          value: JSON.stringify({ auth_mode: "chatgpt" }),
        },
      },
      {},
      "SECRET_INVALID",
    ],
  ];

  for (const [label, overrides, extraInput, expectedCode] of cases) {
    assert.throws(
      () =>
        codexDriver.prepareInvocation({
          invocation: makeCodexInvocation(overrides),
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

test("codexDriver adapts spec-verify.schema.json for strict mode and parses failed or recovered turns", () => {
  const specSchemaPath = path.join(
    PACKAGE_ROOT,
    "src/capabilities/pull-request-review/spec-verify.schema.json",
  );
  const specSchema = JSON.parse(fs.readFileSync(specSchemaPath, "utf8")) as Record<string, unknown>;
  const prepared = codexDriver.prepareInvocation({
    invocation: makeCodexInvocation({
      stage: "spec-verify",
      credential: {
        provider: "env",
        authMode: "self-hosted-none",
        envVar: "",
        secretName: "",
        value: "",
      },
    }),
    allowedEffects: ["read-only"],
    baseEnv: HOSTED_ENV,
    jsonSchema: specSchema,
    promptText: "Verify spec",
  });
  try {
    const schemaIdx = (prepared.args ?? []).indexOf("--output-schema");
    assert.ok(schemaIdx >= 0);
    const adapted = JSON.parse(
      fs.readFileSync((prepared.args ?? [])[schemaIdx + 1] ?? "", "utf8"),
    ) as Record<string, unknown>;
    assert.equal("if" in adapted, false);
    assert.equal("then" in adapted, false);
    assert.equal("$schema" in adapted, false);
    assert.equal(adapted.additionalProperties, false);
    assert.deepEqual(adapted.required, Object.keys(adapted.properties as Record<string, unknown>));
  } finally {
    prepared.cleanup();
  }

  const capabilitiesDir = path.join(PACKAGE_ROOT, "src/capabilities");
  const schemaFiles: string[] = [];
  for (const entry of fs.readdirSync(capabilitiesDir, { recursive: true, encoding: "utf8" })) {
    if (entry.endsWith(".schema.json")) {
      schemaFiles.push(path.join(capabilitiesDir, entry));
    }
  }
  assert.ok(schemaFiles.length > 0, "expected bundled capability schemas");
  const assertAllPropertiesTyped = (node: unknown, label: string): void => {
    if (typeof node !== "object" || node === null || Array.isArray(node)) return;
    const rec = node as Record<string, unknown>;
    if (
      typeof rec.properties === "object" &&
      rec.properties !== null &&
      !Array.isArray(rec.properties)
    ) {
      for (const [propName, propVal] of Object.entries(rec.properties as Record<string, unknown>)) {
        const prop = propVal as Record<string, unknown>;
        assert.ok(
          prop.type !== undefined || prop.anyOf !== undefined || prop.$ref !== undefined,
          `${label}.${propName} must declare type, anyOf, or $ref`,
        );
        assertAllPropertiesTyped(prop, `${label}.${propName}`);
      }
    }
    if (rec.items !== undefined) assertAllPropertiesTyped(rec.items, `${label}[]`);
  };
  for (const schemaFile of schemaFiles) {
    const raw = JSON.parse(fs.readFileSync(schemaFile, "utf8")) as Record<string, unknown>;
    const adaptedPrepared = codexDriver.prepareInvocation({
      invocation: makeCodexInvocation({
        stage: "work-implementation",
        credential: {
          provider: "env",
          authMode: "self-hosted-none",
          envVar: "",
          secretName: "",
          value: "",
        },
      }),
      allowedEffects: ["read-only"],
      baseEnv: HOSTED_ENV,
      jsonSchema: raw,
      promptText: "Adapt schema",
    });
    try {
      const idx = (adaptedPrepared.args ?? []).indexOf("--output-schema");
      const adaptedDoc = JSON.parse(
        fs.readFileSync((adaptedPrepared.args ?? [])[idx + 1] ?? "", "utf8"),
      );
      assertAllPropertiesTyped(adaptedDoc, path.basename(schemaFile));
    } finally {
      adaptedPrepared.cleanup();
    }
  }

  const authFailure = classifyExecutionFailure({
    harness: "codex",
    failureClassificationPolicy: codexDriver.failureClassificationPolicy,
    exitCode: 1,
    stderr: "401 Unauthorized: invalid api key",
  });
  assert.equal(authFailure.failureClass, "auth");

  const failedTurnStream = codexDriver.parseStream?.(
    [
      JSON.stringify({ type: "thread.started", thread_id: "thread-fail-1" }),
      JSON.stringify({ type: "turn.started" }),
      JSON.stringify({ type: "turn.failed", error: { message: "mid-turn crash", status: 500 } }),
    ].join("\n"),
  );
  assert.equal(failedTurnStream?.turnsUsed, 1);
  assert.equal(failedTurnStream?.apiErrorStatus, 500);
  assert.ok(failedTurnStream?.harnessProblems.includes("mid-turn crash"));

  const recoveredStream = codexDriver.parseStream?.(
    [
      JSON.stringify({ type: "thread.started", thread_id: "thread-recover-1" }),
      JSON.stringify({ type: "turn.started" }),
      JSON.stringify({ type: "error", message: "429 rate_limit temporary", status: 429 }),
      JSON.stringify({
        type: "item.completed",
        item: { id: "item_1", type: "agent_message", text: '{"verdict":"pass"}' },
      }),
      JSON.stringify({
        type: "turn.completed",
        model: "gpt-6.3-astra",
        usage: { input_tokens: 100, cached_input_tokens: 20, output_tokens: 10 },
      }),
    ].join("\n"),
  );
  assert.equal(recoveredStream?.turnsUsed, 1);
  assert.equal(Boolean(recoveredStream?.limitRejected), false);
  assert.equal(recoveredStream?.apiErrorStatus, undefined);
  assert.deepEqual(recoveredStream?.harnessProblems, []);

  const transientThenAuthFail = codexDriver.parseStream?.(
    [
      JSON.stringify({ type: "thread.started", thread_id: "thread-fail-after-429" }),
      JSON.stringify({ type: "turn.started" }),
      JSON.stringify({ type: "error", message: "429 rate_limit temporary", status: 429 }),
      JSON.stringify({
        type: "turn.failed",
        error: { message: "401 Unauthorized: invalid api key" },
      }),
    ].join("\n"),
  );
  assert.equal(transientThenAuthFail?.turnsUsed, 1);
  assert.equal(transientThenAuthFail?.apiErrorStatus, undefined);
  assert.equal(Boolean(transientThenAuthFail?.limitRejected), false);
  assert.deepEqual(transientThenAuthFail?.harnessProblems, ["401 Unauthorized: invalid api key"]);
  const classifiedAfter429 = classifyExecutionFailure({
    harness: "codex",
    failureClassificationPolicy: codexDriver.failureClassificationPolicy,
    exitCode: 1,
    apiErrorStatus: transientThenAuthFail?.apiErrorStatus,
    limitRejected: transientThenAuthFail?.limitRejected,
    harnessProblems: transientThenAuthFail?.harnessProblems,
  });
  assert.equal(classifiedAfter429.failureClass, "auth");
});

test("codexDriver supports capability-inverted toolProfile for ad-hoc on hosted runners while failing closed on read-only escalation and self-hosted runners", () => {
  const meteredKey = {
    provider: "env" as const,
    authMode: "metered-api-key" as const,
    envVar: "OPENAI_API_KEY",
    secretName: "OPENAI_API_KEY",
    value: "sk-ad-hoc-codex-key",
  };
  const readonlyPrepared = codexDriver.prepareInvocation({
    invocation: makeCodexInvocation({
      stage: "ad-hoc",
      toolProfile: "readonly-inspect",
      permissionMode: "dontAsk",
      credential: meteredKey,
    }),
    allowedEffects: ["read-only"],
    baseEnv: HOSTED_ENV,
    promptText: "Inspect repository.",
  });
  try {
    assert.ok(readonlyPrepared.args?.includes("read-only"));
    assert.equal(readonlyPrepared.args?.includes("workspace-write"), false);
  } finally {
    readonlyPrepared.cleanup();
  }

  const editPrepared = codexDriver.prepareInvocation({
    invocation: makeCodexInvocation({
      stage: "ad-hoc-draft",
      toolProfile: "workspace-edit",
      permissionMode: "acceptEdits",
      credential: meteredKey,
    }),
    allowedEffects: ["read-only", "branch-push", "pull-request-write"],
    baseEnv: HOSTED_ENV,
    promptText: "Apply simplification.",
  });
  try {
    assert.ok(editPrepared.args?.includes("workspace-write"));
  } finally {
    editPrepared.cleanup();
  }

  assert.throws(
    () =>
      codexDriver.prepareInvocation({
        invocation: makeCodexInvocation({
          stage: "ad-hoc",
          toolProfile: "workspace-edit",
          credential: meteredKey,
        }),
        allowedEffects: ["read-only"],
        baseEnv: HOSTED_ENV,
        promptText: "Attempt write on readonly stage.",
      }),
    (error: unknown) =>
      error instanceof SecurityGuardError && error.code === "READ_ONLY_CAPABILITY_VIOLATION",
  );

  assert.throws(
    () =>
      codexDriver.prepareInvocation({
        invocation: makeCodexInvocation({
          stage: "ad-hoc",
          toolProfile: "readonly-inspect",
          credential: meteredKey,
        }),
        allowedEffects: ["read-only"],
        baseEnv: { RUNNER_ENVIRONMENT: "self-hosted" },
        promptText: "Refuse self-hosted.",
      }),
    (error: unknown) =>
      error instanceof SecurityGuardError &&
      error.code === "SELF_HOSTED_RUNNER_READ_DENY_UNSUPPORTED",
  );

  assert.throws(
    () =>
      codexDriver.prepareInvocation({
        invocation: makeCodexInvocation({
          stage: "ad-hoc",
          toolProfile: "readonly-inspect",
        }),
        allowedEffects: ["read-only"],
        baseEnv: HOSTED_ENV,
        promptText: "Refuse untrusted oauth auth.json.",
      }),
    (error: unknown) =>
      error instanceof SecurityGuardError && error.code === "OAUTH_FILE_UNTRUSTED_STAGE_FORBIDDEN",
  );
});
