import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { type AgentInvocation, SecurityGuardError } from "#shared/kernel/index.ts";

import { classifyExecutionFailure, codexDriver } from "../../index.ts";
import { TEST_MODELS } from "../../invocation-models.fixture.ts";
import { HOSTED_ENV, makeCodexInvocation, PACKAGE_ROOT } from "./codex.fixture.ts";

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
        model: TEST_MODELS.codex,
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
