import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { activeKillSwitch, resolveEffectiveSwitches } from "#shared/configuration/index.ts";
import { SecurityGuardError } from "#shared/kernel/index.ts";
import { readOutputSchema } from "#shared/runtime/index.ts";

import {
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
import { TEST_MODELS } from "../../invocation-models.fixture.ts";
import { HOSTED_ENV, makeCodexInvocation, PACKAGE_ROOT, readCodexConfig } from "./codex.fixture.ts";

test("codexDriver runs through createExecutionPipeline with secret scrubbing, normalized usage, and real Ajv schema validation", async () => {
  assert.equal(DEFAULT_HARNESS_REGISTRY.hasDriver("codex"), true);
  assert.equal(DEFAULT_HARNESS_REGISTRY.hasDriver("openai"), true);
  assert.equal(DEFAULT_HARNESS_REGISTRY.getDriver("openai"), codexDriver);
  assert.equal(providerSupportsFallbackCredential("openai"), false);
  assert.equal(
    activeKillSwitch("openai", resolveEffectiveSwitches({ OPENAI_PROVIDER_DISABLED: "true" })),
    "OPENAI_PROVIDER_DISABLED",
  );
  assert.equal(
    activeKillSwitch("openai", resolveEffectiveSwitches({ OPENAI_PROVIDER_DISABLED: "false" })),
    undefined,
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-driver-"));
  const codeReviewSchemaPath = path.join(
    PACKAGE_ROOT,
    "src/capabilities/pull-request-review/code-review.schema.json",
  );
  const codeReviewSchema = readOutputSchema(codeReviewSchemaPath);

  const opaqueRefreshToken = "rt-opaque-refresh-token-987654321";
  const oauthJson = JSON.stringify({
    auth_mode: "chatgpt",
    OPENAI_API_KEY: null,
    tokens: { access_token: "at-opaque-access-token-123456789", refresh_token: opaqueRefreshToken },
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
          partition_id: "p01",
          coverage_mode: "full",
          files_reviewed: ["src/index.ts"],
          summary: `Clean diff with leaked token ${opaqueRefreshToken}.`,
          findings: [],
          harness_problems: null,
        }),
      },
    }),
    JSON.stringify({
      type: "turn.completed",
      model: TEST_MODELS.codex,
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
      routing: { workType: "coding", capabilityTier: "balanced", enforcement: "catalog-enforced" },
      invocation,
      allowedEffects: ["branch-push"],
      baseEnv: HOSTED_ENV,
      jsonSchema: codeReviewSchema,
      judgeProvenance: {
        catalogSha: "a".repeat(40),
        rubricHash: "b".repeat(64),
        resolvedModelId: TEST_MODELS.codex,
      },
      outputDir: tmpDir,
      promptText: "Review diff",
    });

    assert.equal(report.runResult.harness, "codex");
    assert.equal(report.runResult.provider, "openai");
    assert.equal(report.runResult.status, "pass");
    assert.equal(report.runResult.judgeProvenance?.resolvedModelId, TEST_MODELS.codex);
    assert.equal(report.runResult.usage.inputTokens, 800);
    assert.equal(report.runResult.usage.cacheReadTokens, 400);
    assert.equal(report.runResult.usage.outputTokens, 45);
    const structured = report.outcome.structuredOutput as Record<string, unknown>;
    assert.equal(structured.verdict, "pass");
    assert.equal(structured.partition_id, "p01");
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

test("codexDriver names the runner, the standards checkout and the folders of the setup for the shell and changes no other setting", () => {
  const readConfig = (overrides: Parameters<typeof makeCodexInvocation>[0] = {}) => {
    const prepared = codexDriver.prepareInvocation({
      invocation: makeCodexInvocation(overrides),
      baseEnv: {
        ...HOSTED_ENV,
        CI_REPOSITORY_VISIBILITY: "public",
        PLAYWRIGHT_BROWSERS_PATH: "/opt/browsers",
      },
      promptText: "Implement change",
    });
    try {
      assert.equal(prepared.env.PATH, HOSTED_ENV.PATH, "Codex itself keeps its PATH");
      return readCodexConfig(prepared).replaceAll(path.dirname(prepared.isolatedHomeDir), "/root");
    } finally {
      prepared.cleanup();
    }
  };
  const before = readConfig().trimEnd();
  assert.match(
    before,
    /\[shell_environment_policy\.set\]\nCI = "true"\nnpm_config_yes = "false"\nGITHUB_ACTIONS = "true"\nCI_REPOSITORY_VISIBILITY = "public"\nPLAYWRIGHT_BROWSERS_PATH = "\/opt\/browsers"$/u,
  );
  assert.equal(
    readConfig({ standardsDir: "/runner/standards" }).trimEnd(),
    `${before}\nSTANDARDS_DIR = "/runner/standards"\nGH_PREFLIGHT_PROVIDERS = "/runner/standards/components/preflight-providers/manifest.json"`,
  );
  assert.equal(
    readConfig({ shellPath: "/setup/b:/setup/a" }).trimEnd(),
    `${before}\nPATH = "/setup/b:/setup/a:${HOSTED_ENV.PATH ?? ""}"`,
  );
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
    assert.equal(
      readOnlyPrepared.args?.includes("--sandbox"),
      false,
      "Codex ignores the permission profile when the older sandbox flag is present",
    );
    const configToml = readCodexConfig(readOnlyPrepared);
    assert.match(configToml, /^default_permissions = "automation"$/mu);
    assert.match(configToml, /^extends = ":read-only"$/mu);
    assert.doesNotMatch(configToml, /project_doc_max_bytes/u);
    assert.match(configToml, /^web_search = "live"$/mu);
    assert.match(configToml, /^network_proxy = true$/mu);
    assert.match(configToml, /\.network\]\nenabled = true\n/u);
    assert.match(configToml, /^"\*" = "allow"\n"168\.63\.129\.16" = "deny"$/mu);
    for (const file of ["/etc/environment", "/opt/runner/.credentials", "/opt/runner/_diag"]) {
      assert.ok(configToml.includes(`\n${JSON.stringify(file)} = "deny"\n`), file);
    }
    assert.match(configToml, /model_reasoning_effort = "high"/u);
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
    assert.equal(oauthPrepared.env.CODEX_AUTH_JSON, undefined);
    const authFile = path.join(oauthPrepared.env.CODEX_HOME ?? "", "auth.json");
    const configToml = readCodexConfig(oauthPrepared);
    assert.match(configToml, /^extends = ":workspace"$/mu);
    assert.match(configToml, /^":slash_tmp" = "read"\n":tmpdir" = "read"$/mu);
    assert.ok(configToml.includes(`\n${JSON.stringify(authFile)} = "deny"\n`), configToml);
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
