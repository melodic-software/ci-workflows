import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";

import { DEPENDABOT_USER_ID, WEB_FLOW_USER_ID } from "#automation-core";
import { executeCommandAsync } from "./cli.ts";

interface SchemaValidator {
  (data: unknown): boolean;
  errors?: unknown;
}

function createDraft2020Validator(schemaFileName: string): SchemaValidator {
  const req = createRequire(import.meta.url);
  const mod = req("ajv/dist/2020.js") as
    | { default?: new (opts: Record<string, unknown>) => unknown }
    | (new (
        opts: Record<string, unknown>,
      ) => unknown);
  const AjvConstructor =
    typeof mod === "function"
      ? mod
      : (mod?.default as
          | (new (
              opts: Record<string, unknown>,
            ) => {
              addFormat?: (name: string, re: RegExp) => void;
              compile: (schema: Record<string, unknown>) => SchemaValidator;
            })
          | undefined);
  if (AjvConstructor === undefined) {
    throw new Error("Ajv 2020 constructor is required");
  }
  const ajv = new (
    AjvConstructor as new (
      opts: Record<string, unknown>,
    ) => {
      addFormat?: (name: string, re: RegExp) => void;
      compile: (schema: Record<string, unknown>) => SchemaValidator;
    }
  )({ allErrors: true, strict: false });
  ajv.addFormat?.("uri", /^https?:\/\/\S+$/u);
  ajv.addFormat?.("date-time", /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/u);
  const schema = JSON.parse(
    readFileSync(
      path.join(process.cwd(), "schemas", "v1", schemaFileName),
      "utf8",
    ),
  ) as Record<string, unknown>;
  return ajv.compile(schema);
}

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("config, prompt, dag, and batch subcommands execute end-to-end", async () => {
  const res = await executeCommandAsync({
    command: "batch",
    workspaceDir: process.cwd(),
    payload: [
      { id: "cfg", command: "resolve-config", stage: "work-triage" },
      {
        id: "prm",
        command: "resolve-prompt",
        promptFile:
          "packages/automation-core/src/capabilities/work-triage/work-triage.md",
        jsonSchemaFile:
          "packages/automation-core/src/capabilities/work-triage/work-triage.schema.json",
      },
      {
        id: "dag",
        command: "plan-stage-dag",
        payload: { enabledStages: ["code-review", "spec-verify"] },
      },
      { id: "adp", command: "resolve-adapter", stage: "code-review" },
    ],
  });
  const parsed = JSON.parse(res.outputs["result-json"] ?? "{}");
  assert.equal(parsed.results.cfg.outputs["stage-enabled"], "true");
  assert.notEqual(parsed.results.cfg.outputs.model, "");
  assert.match(
    parsed.results.prm.outputs["resolved-prompt-file"],
    /work-triage\.md$/,
  );
  assert.match(parsed.results.dag.outputs["pipeline-waves"], /code-review/);
  assert.ok(
    ["anthropic", "claude"].includes(parsed.results.adp.outputs.provider),
  );

  const codexCfg = await executeCommandAsync({
    command: "resolve-config",
    workspaceDir: process.cwd(),
    stage: "code-review",
    payload: { provider: "codex" },
  });
  assert.equal(codexCfg.outputs.provider, "codex");
  assert.equal(codexCfg.outputs.harness, "codex-cli");
  assert.doesNotMatch(codexCfg.outputs.model ?? "", /^claude-/u);

  const aliasDir = makeTempDir("resolve-config-aliases-");
  try {
    writeFileSync(
      path.join(aliasDir, "automation.json"),
      JSON.stringify({
        schemaVersion: 1,
        execution: {
          stages: {
            scanArchitecture: { mode: "off" },
            mutationTesting: { enabled: false },
            specVerify: { mode: "off" },
          },
        },
      }),
      "utf8",
    );
    for (const stage of [
      "architecture-scanning",
      "scanArchitecture",
      "mutation-testing",
      "mutationTesting",
      "spec-verify",
      "specVerify",
    ]) {
      const resolved = await executeCommandAsync({
        command: "resolve-config",
        workspaceDir: aliasDir,
        stage,
      });
      assert.equal(
        resolved.outputs["stage-enabled"],
        "false",
        `resolve-config should report stage-enabled=false for ${stage}`,
      );
    }
  } finally {
    rmSync(aliasDir, { recursive: true, force: true });
  }
});

test("resolve-config reports the spec-verify stage-mode a repository sets, and the enforcing default", async () => {
  for (const [specVerify, expected] of [
    [{ enabled: true, mode: "advisory" }, "advisory"],
    [{ enabled: true, mode: "enforcing" }, "enforcing"],
    [undefined, "enforcing"],
    [{ enabled: true }, "enforcing"],
  ] as const) {
    const dir = makeTempDir("resolve-config-spec-mode-");
    try {
      writeFileSync(
        path.join(dir, "automation.json"),
        JSON.stringify({
          schemaVersion: 1,
          stages: specVerify === undefined ? {} : { specVerify },
        }),
        "utf8",
      );
      const resolved = await executeCommandAsync({
        command: "resolve-config",
        workspaceDir: dir,
        stage: "spec-verify",
      });
      assert.equal(resolved.outputs["stage-mode"], expected);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("invoke-agent-adapter forwards --tools, scrubs secret, and validates Ajv output", async () => {
  const tmp = makeTempDir("invoke-e2e-");
  const prevToken = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  process.env.CLAUDE_CODE_OAUTH_TOKEN = "sk-ant-oat01-supersecret-value-123456";
  let capturedArgs: readonly string[] = [];
  let capturedHome = "";
  let capturedSettings: Record<string, unknown> = {};

  try {
    const promptPath = path.join(tmp, "prompt.md");
    const schemaPath = path.join(tmp, "schema.json");
    const outputDir = path.join(tmp, "out");
    writeFileSync(promptPath, "Check repository changes.", "utf8");
    writeFileSync(
      schemaPath,
      JSON.stringify({
        type: "object",
        required: ["verdict"],
        additionalProperties: false,
        properties: { verdict: { enum: ["pass", "fail"] } },
      }),
      "utf8",
    );

    const res = await executeCommandAsync({
      command: "invoke-agent-adapter",
      workspaceDir: process.cwd(),
      stage: "code-review",
      runProcess: async (_cmd, args, opts) => {
        capturedArgs = args;
        capturedHome = opts.env.HOME ?? "";
        const settingsIdx = args.indexOf("--settings");
        const settingsFile =
          settingsIdx >= 0 ? args[settingsIdx + 1] : undefined;
        if (settingsFile !== undefined) {
          capturedSettings = JSON.parse(
            readFileSync(settingsFile, "utf8"),
          ) as Record<string, unknown>;
        }
        return {
          exitCode: 0,
          stdout: `${JSON.stringify({
            type: "result",
            num_turns: 2,
            structured_output: {
              verdict: "pass",
            },
            result: "Echo sk-ant-oat01-supersecret-value-123456 clean",
            usage: { input_tokens: 100, output_tokens: 20 },
          })}\n`,
          stderr: "",
          timedOut: false,
        };
      },
      payload: {
        providerId: "claude",
        model: "claude-sonnet-5-5",
        promptPath,
        jsonSchemaPath: schemaPath,
        outputDir,
        workingDir: process.cwd(),
        tools: ["Read", "Grep"],
        allowedTools: ["Read", "Grep"],
        blockOutsideReads: true,
      },
    });

    assert.equal(res.outputs.outcome, "success");
    assert.equal(res.outputs["turns-used"], "2");
    assert.ok(capturedArgs.includes("--tools"));
    assert.ok(capturedArgs.some((a) => a.includes("Read,Grep")));
    assert.notEqual(capturedHome, process.env.HOME);
    assert.equal(
      (capturedSettings.sandbox as { enabled?: boolean } | undefined)?.enabled,
      true,
    );
    assert.equal(
      (
        capturedSettings.sandbox as
          | { allowUnsandboxedCommands?: boolean }
          | undefined
      )?.allowUnsandboxedCommands,
      false,
    );
    assert.equal(
      (
        capturedSettings.permissions as
          | { blockReadsOutsideWorkingDirectories?: boolean }
          | undefined
      )?.blockReadsOutsideWorkingDirectories,
      true,
    );
    const structuredPath = res.outputs["structured-output-file"] ?? "";
    assert.deepEqual(JSON.parse(readFileSync(structuredPath, "utf8")), {
      verdict: "pass",
    });
    const transcript = readFileSync(
      path.join(outputDir, "transcript.jsonl"),
      "utf8",
    );
    assert.ok(!transcript.includes("sk-ant-oat01-supersecret-value-123456"));

    const implOut = path.join(tmp, "out-impl");
    let capturedFallbackToken = "";
    const implRes = await executeCommandAsync({
      command: "invoke-agent-adapter",
      workspaceDir: tmp,
      stage: "work-implementation",
      runProcess: async (_cmd, _args, opts) => {
        capturedFallbackToken = opts.env.CLAUDE_CODE_OAUTH_TOKEN ?? "";
        return {
          exitCode: 0,
          stdout: `${JSON.stringify({
            type: "result",
            num_turns: 1,
            structured_output: { verdict: "pass" },
            result: "Updated implementation cleanly",
            usage: { input_tokens: 50, output_tokens: 15 },
          })}\n`,
          stderr: "",
          timedOut: false,
        };
      },
      payload: {
        providerId: "claude",
        credentialKind: "fallback",
        promptPath,
        jsonSchemaPath: schemaPath,
        outputDir: implOut,
        workingDir: tmp,
        tools: ["Read", "Edit", "Write", "Bash"],
        allowedTools: ["Read", "Edit", "Write", "Bash"],
        exportPatchOnSuccess: true,
      },
    });
    assert.equal(implRes.outputs.outcome, "failure");
    assert.equal(implRes.outputs["failure-class"], "auth");
    assert.equal(capturedFallbackToken, "");

    const prevFallback = process.env.FALLBACK_CLAUDE_CODE_OAUTH_TOKEN;
    process.env.FALLBACK_CLAUDE_CODE_OAUTH_TOKEN =
      "sk-ant-oat01-fallback-credential-999999";
    try {
      const implOk = await executeCommandAsync({
        command: "invoke-agent-adapter",
        workspaceDir: tmp,
        stage: "work-implementation",
        runProcess: async (_cmd, _args, opts) => {
          capturedFallbackToken = opts.env.CLAUDE_CODE_OAUTH_TOKEN ?? "";
          return {
            exitCode: 0,
            stdout: `${JSON.stringify({
              type: "result",
              num_turns: 1,
              structured_output: { verdict: "pass" },
              result: "Patch ready",
              usage: { input_tokens: 50, output_tokens: 15 },
            })}\n`,
            stderr: "",
            timedOut: false,
          };
        },
        payload: {
          providerId: "claude",
          credentialKind: "fallback",
          promptPath,
          jsonSchemaPath: schemaPath,
          outputDir: path.join(tmp, "out-impl-ok"),
          workingDir: tmp,
          tools: ["Read", "Edit", "Write", "Bash"],
          allowedTools: ["Read", "Edit", "Write", "Bash"],
          exportPatchOnSuccess: true,
        },
      });
      assert.equal(implOk.outputs.outcome, "success");
      assert.equal(
        implOk.outputs.credential,
        "FALLBACK_CLAUDE_CODE_OAUTH_TOKEN",
      );
      assert.equal(
        capturedFallbackToken,
        "sk-ant-oat01-fallback-credential-999999",
      );

      const unblockOk = await executeCommandAsync({
        command: "invoke-agent-adapter",
        workspaceDir: tmp,
        stage: "pull-request-unblocking",
        runProcess: async () => ({
          exitCode: 0,
          stdout: `${JSON.stringify({
            type: "result",
            num_turns: 1,
            structured_output: { verdict: "pass" },
            result: "Unblocked PR",
            usage: { input_tokens: 30, output_tokens: 10 },
          })}\n`,
          stderr: "",
          timedOut: false,
        }),
        payload: {
          providerId: "claude",
          credentialKind: "subscription",
          promptPath,
          jsonSchemaPath: schemaPath,
          outputDir: path.join(tmp, "out-unblock-ok"),
          workingDir: tmp,
          tools: ["Read", "Edit", "Write", "Bash"],
          allowedTools: ["Read", "Edit", "Write", "Bash"],
        },
      });
      assert.equal(unblockOk.outputs.outcome, "success");

      await assert.rejects(
        () =>
          executeCommandAsync({
            command: "invoke-agent-adapter",
            workspaceDir: tmp,
            stage: "code-review",
            runProcess: async () => ({
              exitCode: 0,
              stdout: "{}",
              stderr: "",
              timedOut: false,
            }),
            payload: {
              providerId: "claude",
              credentialKind: "subscription",
              promptPath,
              jsonSchemaPath: schemaPath,
              outputDir: path.join(tmp, "out-readonly-deny"),
              workingDir: tmp,
              tools: ["Read", "Edit"],
              allowedTools: ["Read", "Edit"],
            },
          }),
        /READ_ONLY_CAPABILITY_VIOLATION|forbidden/,
      );
    } finally {
      if (prevFallback === undefined) {
        delete process.env.FALLBACK_CLAUDE_CODE_OAUTH_TOKEN;
      } else {
        process.env.FALLBACK_CLAUDE_CODE_OAUTH_TOKEN = prevFallback;
      }
    }
  } finally {
    if (prevToken === undefined) {
      delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    } else {
      process.env.CLAUDE_CODE_OAUTH_TOKEN = prevToken;
    }
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("derive-trace-context and emit-telemetry await NDJSON files and produce canonical LifecycleEvent v1", async () => {
  const tmp = makeTempDir("telemetry-e2e-");
  try {
    const otelOutputFile = path.join(tmp, "otel.jsonl");
    const lifecycleOutputFile = path.join(tmp, "lifecycle.v1.jsonl");
    const rollupOutputFile = path.join(tmp, "rollup.jsonl");

    const traceRes = await executeCommandAsync({
      command: "derive-trace-context",
      workspaceDir: tmp,
      stage: "code-review",
      payload: { runId: "9001", runAttempt: 2 },
    });
    assert.match(
      traceRes.outputs.traceparent ?? "",
      /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/,
    );

    const emitRes = await executeCommandAsync({
      command: "emit-telemetry",
      workspaceDir: tmp,
      stage: "code-review",
      traceparent: traceRes.outputs.traceparent,
      payload: {
        stage: "code-review",
        capability: "pull-request-review",
        partitionId: "01",
        legId: "p01-primary",
        repository: "melodic-software/ci-workflows",
        entityKind: "pr",
        entityId: "42",
        taskResult: "success",
        model: "claude-opus-5-5",
        inputTokens: 120,
        outputTokens: 30,
        otelOutputFile,
        lifecycleOutputFile,
        rollupOutputFile,
      },
    });
    assert.equal(emitRes.outputs.traceparent, traceRes.outputs.traceparent);
    const validateLifecycle = createDraft2020Validator(
      "lifecycle-event.schema.json",
    );
    const validateSpan = createDraft2020Validator("otel-span.schema.json");
    const lifecycleLines = readFileSync(lifecycleOutputFile, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.equal(lifecycleLines.length, 1);
    const firstEvent = lifecycleLines[0];
    assert.ok(firstEvent);
    assert.equal(firstEvent.schemaVersion, 1);
    assert.equal(firstEvent.eventType, "stage.completed");
    assert.equal(
      (firstEvent.dispatchMetadata as Record<string, unknown>).legId,
      "p01-primary",
    );
    assert.equal(
      validateLifecycle(firstEvent),
      true,
      JSON.stringify(validateLifecycle.errors),
    );
    const otelLines = readFileSync(otelOutputFile, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.ok(otelLines.length >= 2);
    const readSpanAttr = (
      record: Record<string, unknown>,
      key: string,
    ): unknown => {
      const spans = (
        (
          (record.resourceSpans as Array<Record<string, unknown>>)?.[0]
            ?.scopeSpans as Array<Record<string, unknown>>
        )?.[0]?.spans as Array<Record<string, unknown>>
      )?.[0];
      const attrs =
        (spans?.attributes as Array<{
          key: string;
          value?: { stringValue?: string };
        }>) ?? [];
      return attrs.find((a) => a.key === key)?.value?.stringValue;
    };
    const firstSpan = otelLines[0];
    assert.ok(firstSpan);
    assert.equal(readSpanAttr(firstSpan, "automation.work_type"), "review");
    assert.equal(
      validateSpan(firstSpan),
      true,
      JSON.stringify(validateSpan.errors),
    );

    const inferredRes = await executeCommandAsync({
      command: "emit-telemetry",
      workspaceDir: tmp,
      stage: "code-review",
      payload: {
        stage: "code-review",
        capability: "pull-request-review",
        repository: "melodic-software/ci-workflows",
        entityKind: "pr",
        entityId: "42",
        models: ["gpt-5.4"],
        taskResult: "success",
        otelOutputFile,
        lifecycleOutputFile,
        rollupOutputFile,
      },
    });
    assert.ok(inferredRes.outputs.traceparent);
    const eventsAfter = readFileSync(lifecycleOutputFile, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const secondEvent = eventsAfter[1];
    assert.ok(secondEvent);
    assert.equal(
      validateLifecycle(secondEvent),
      true,
      JSON.stringify(validateLifecycle.errors),
    );
    const spansAfter = readFileSync(otelOutputFile, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const secondStageSpan = spansAfter[2];
    assert.ok(secondStageSpan);
    assert.equal(
      validateSpan(secondStageSpan),
      true,
      JSON.stringify(validateSpan.errors),
    );
    assert.equal(
      readSpanAttr(secondStageSpan, "automation.work_type"),
      "review",
    );
    assert.equal(readSpanAttr(secondStageSpan, "gen_ai.system"), "openai");
    assert.ok(readFileSync(rollupOutputFile, "utf8").trim().length > 0);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("PR risk, D3 spec-verify short-circuit, D6 overlap, verdict comments, reduction, auto-merge, Dependabot, and checks work E2E", async () => {
  const tmp = makeTempDir("pr-e2e-");
  try {
    const rawSkipRes = await executeCommandAsync({
      command: "score-merge-risk",
      workspaceDir: tmp,
      payload: {
        files: [
          {
            filename: ".github/workflows/ci.yml",
            additions: 5,
            deletions: 2,
            changes: 7,
          },
        ],
        hasLinkedIssueCriteria: false,
      },
    });
    assert.equal(rawSkipRes.outputs["spec-verify-skip"], "true");

    const noSkipRes = await executeCommandAsync({
      command: "score-merge-risk",
      workspaceDir: tmp,
      payload: {
        files: [
          {
            filename: ".github/workflows/ci.yml",
            additions: 5,
            deletions: 2,
            changes: 7,
          },
        ],
        hasLinkedIssueCriteria: true,
        linkedIssueCriteriaCount: 2,
      },
    });
    assert.equal(noSkipRes.outputs["spec-verify-skip"], "false");
    assert.equal(noSkipRes.outputs["security-review-skip"], "false");

    const overlapRes = await executeCommandAsync({
      command: "detect-open-pr-overlap",
      workspaceDir: tmp,
      payload: {
        prNumber: 10,
        changedFiles: ["packages/automation-core/src/shared/kernel/types.ts"],
        openPullRequests: [
          {
            prNumber: 11,
            headBranch: "feat/other",
            changedFiles: [
              "packages/automation-core/src/shared/kernel/types.ts",
            ],
          },
        ],
      },
    });
    assert.equal(overlapRes.outputs["overlap-detected"], "true");
    assert.equal(overlapRes.outputs["overlap-count"], "1");

    const commentFile = path.join(tmp, "verdict.md");
    const commentRes = await executeCommandAsync({
      command: "render-verdict-comment",
      workspaceDir: tmp,
      payload: {
        outcome: "pass",
        headSha: "abcdef1234567890",
        summary: "All checks green",
        outputFile: commentFile,
      },
    });
    assert.match(
      commentRes.outputs["comment-body"] ?? "",
      /<!-- automation-review-pull-request -->/,
    );

    const reducedRes = await executeCommandAsync({
      command: "reduce-pr-verdicts",
      workspaceDir: tmp,
      payload: {
        headSha: "a".repeat(40),
        ctxResult: "success",
        stage: "all",
        runCodeReview: false,
        runSecurityReview: false,
        runSpecVerify: false,
        specEnabled: false,
        specSkip: true,
        securitySkipReason: "docs-only-low-risk",
        partitionSummary: { partitions: [], coverage_mode: "full" },
      },
    });
    assert.equal(
      JSON.parse(reducedRes.outputs["result-json"] ?? "{}").pipelineOutcome,
      "pass",
    );

    const mergeRes = await executeCommandAsync({
      command: "evaluate-auto-merge",
      workspaceDir: process.cwd(),
      payload: {
        mergeEnabled: true,
        pipelineOutcome: "pass",
        headSha: "a".repeat(40),
        pr: {
          nodeId: "PR_node_1",
          number: 5,
          state: "OPEN",
          mergeable: "MERGEABLE",
          reviewDecision: "APPROVED",
          checks: [{ name: "CI", state: "SUCCESS" }],
          unresolvedThreads: [],
        },
      },
    });
    assert.equal(mergeRes.outputs["should-enable"], "true");

    const policyFile = path.join(tmp, "policy.json");
    writeFileSync(policyFile, '{"autoMerge":{"reviewOnly":[]}}');
    const depRes = await executeCommandAsync({
      command: "classify-dependabot-tier",
      workspaceDir: process.cwd(),
      payload: {
        repository: "acme/demo",
        pr: { authorLogin: "dependabot[bot]", headSha: "a".repeat(40) },
        policyFile,
        commits: [
          {
            sha: "a".repeat(40),
            authorId: DEPENDABOT_USER_ID,
            committerId: WEB_FLOW_USER_ID,
            verified: true,
            verificationReason: "valid",
            message: "- dependency-name: vitest",
          },
        ],
        dependencyType: "direct:development",
        updateType: "version-update:semver-patch",
        files: [{ filename: "package-lock.json" }],
      },
    });
    assert.equal(depRes.outputs["dependabot-tier"], "auto-merge-candidate");
    assert.equal(depRes.outputs["dependabot-skip-ai-review"], "true");

    const summaryRes = await executeCommandAsync({
      command: "render-summary",
      workspaceDir: tmp,
      payload: { stageId: "smoke", status: "pass", summary: "ok" },
    });
    assert.match(summaryRes.summaryMarkdown, /PASS/);

    const checksRes = await executeCommandAsync({
      command: "evaluate-checks",
      workspaceDir: process.cwd(),
      payload: { outcomes: { biome: "success", actionlint: "success" } },
    });
    assert.equal(checksRes.outputs.outcome, "success");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("invoke-agent-adapter parses AUTOMATION_INVOKE_PLUGIN_DIRS and forwards --plugin-dir flags", async () => {
  const tmp = makeTempDir("invoke-plugin-dirs-");
  const prevEnv = {
    CLAUDE_CODE_OAUTH_TOKEN: process.env.CLAUDE_CODE_OAUTH_TOKEN,
    AUTOMATION_INVOKE_PROVIDER_ID: process.env.AUTOMATION_INVOKE_PROVIDER_ID,
    AUTOMATION_INVOKE_PROMPT_PATH: process.env.AUTOMATION_INVOKE_PROMPT_PATH,
    AUTOMATION_INVOKE_STAGE: process.env.AUTOMATION_INVOKE_STAGE,
    AUTOMATION_INVOKE_PLUGIN_DIRS: process.env.AUTOMATION_INVOKE_PLUGIN_DIRS,
  };
  let capturedArgs: readonly string[] = [];
  try {
    const promptPath = path.join(tmp, "prompt.md");
    const outputDir = path.join(tmp, "out");
    writeFileSync(promptPath, "Evaluate plugin.", "utf8");
    process.env.CLAUDE_CODE_OAUTH_TOKEN = "sk-ant-oat01-plugin-test-token-123";
    process.env.AUTOMATION_INVOKE_PROVIDER_ID = "claude";
    process.env.AUTOMATION_INVOKE_PROMPT_PATH = promptPath;
    process.env.AUTOMATION_INVOKE_STAGE = "measure-skill-edit";
    process.env.AUTOMATION_INVOKE_PLUGIN_DIRS =
      '["plugins/review", "plugins/tidy"]';

    const res = await executeCommandAsync({
      command: "invoke-agent-adapter",
      workspaceDir: tmp,
      stage: "measure-skill-edit",
      runProcess: async (_cmd, args) => {
        capturedArgs = args;
        return {
          exitCode: 0,
          stdout: `${JSON.stringify({
            type: "result",
            num_turns: 1,
            result: "Done",
            usage: { input_tokens: 10, output_tokens: 5 },
          })}\n`,
          stderr: "",
          timedOut: false,
        };
      },
      payload: undefined,
    });
    assert.equal(res.outputs.outcome, "success");
    const pluginFlagPairs = capturedArgs.flatMap((arg, index) =>
      arg === "--plugin-dir" ? [capturedArgs[index + 1]] : [],
    );
    assert.deepEqual(pluginFlagPairs, ["plugins/review", "plugins/tidy"]);

    capturedArgs = [];
    process.env.AUTOMATION_INVOKE_PLUGIN_DIRS = "plugins/alpha\nplugins/beta\n";
    const nlRes = await executeCommandAsync({
      command: "invoke-agent-adapter",
      workspaceDir: tmp,
      stage: "measure-skill-edit",
      runProcess: async (_cmd, args) => {
        capturedArgs = args;
        return {
          exitCode: 0,
          stdout: `${JSON.stringify({
            type: "result",
            num_turns: 1,
            result: "Done",
            usage: { input_tokens: 10, output_tokens: 5 },
          })}\n`,
          stderr: "",
          timedOut: false,
        };
      },
      payload: {
        providerId: "claude",
        promptPath,
        outputDir,
        workingDir: tmp,
        pluginDirs: "plugins/alpha\nplugins/beta\n",
      },
    });
    assert.equal(nlRes.outputs.outcome, "success");
    const nlFlagPairs = capturedArgs.flatMap((arg, index) =>
      arg === "--plugin-dir" ? [capturedArgs[index + 1]] : [],
    );
    assert.deepEqual(nlFlagPairs, ["plugins/alpha", "plugins/beta"]);
  } finally {
    for (const [key, val] of Object.entries(prevEnv)) {
      if (val === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = val;
      }
    }
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("partition-pr-diff forwards specVerify skipPaths, escalateOn, and hasLinkedIssueCriteria into riskInputOutFile", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "automation-risk-pregate-"));
  try {
    writeFileSync(
      path.join(tmp, "automation.json"),
      JSON.stringify({
        schemaVersion: 1,
        stages: {
          specVerify: { mode: "advisory", skipPaths: ["docs/**"] },
          "merge-risk": { escalateOn: ["security-path"] },
        },
      }),
      "utf8",
    );
    const rawFile = path.join(tmp, "raw.tsv");
    const numstatFile = path.join(tmp, "numstat.tsv");
    const riskNoCriteria = path.join(tmp, "risk-none.json");
    const riskWithCriteria = path.join(tmp, "risk-ac.json");
    writeFileSync(
      rawFile,
      `:100644 100644 ${"a".repeat(40)} ${"b".repeat(40)} M\0src/app.ts\0`,
      "utf8",
    );
    writeFileSync(numstatFile, "5\t2\t\0src/app.ts\0", "utf8");

    await executeCommandAsync({
      command: "partition-pr-diff",
      workspaceDir: tmp,
      payload: {
        rawFile,
        numstatFile,
        patchFile: "",
        requireFullPatches: false,
        prNumber: 12,
        headSha: "b".repeat(40),
        title: "fix: small refactor",
        body: "## Summary\nNo structured acceptance criteria.",
        riskInputOutFile: riskNoCriteria,
      },
    });
    const noCriteriaPayload = JSON.parse(readFileSync(riskNoCriteria, "utf8"));
    assert.equal(noCriteriaPayload.hasLinkedIssueCriteria, false);
    assert.deepEqual(noCriteriaPayload.skipPaths, ["docs/**"]);
    assert.deepEqual(noCriteriaPayload.escalateOn, ["security-path"]);
    const skipRes = await executeCommandAsync({
      command: "score-merge-risk",
      workspaceDir: tmp,
      payloadFile: riskNoCriteria,
    });
    assert.equal(skipRes.outputs["spec-verify-skip"], "true");

    await executeCommandAsync({
      command: "partition-pr-diff",
      workspaceDir: tmp,
      payload: {
        rawFile,
        numstatFile,
        patchFile: "",
        requireFullPatches: false,
        prNumber: 13,
        headSha: "b".repeat(40),
        title: "feat: verified change",
        body: "## Acceptance Criteria\n- [ ] CLI exits 0 on valid input\n",
        riskInputOutFile: riskWithCriteria,
      },
    });
    const withCriteriaPayload = JSON.parse(
      readFileSync(riskWithCriteria, "utf8"),
    );
    assert.equal(withCriteriaPayload.hasLinkedIssueCriteria, true);
    const runRes = await executeCommandAsync({
      command: "score-merge-risk",
      workspaceDir: tmp,
      payloadFile: riskWithCriteria,
    });
    assert.equal(runRes.outputs["spec-verify-skip"], "false");

    const riskNestedCriteria = path.join(tmp, "risk-nested-ac.json");
    await executeCommandAsync({
      command: "partition-pr-diff",
      workspaceDir: tmp,
      payload: {
        rawFile,
        numstatFile,
        patchFile: "",
        requireFullPatches: false,
        prNumber: 14,
        headSha: "b".repeat(40),
        title: "feat: nested criteria",
        body: "## Acceptance Criteria\n\n### CLI\n\n- [ ] CLI exits 0\n\n## Notes\n- extra\n",
        riskInputOutFile: riskNestedCriteria,
      },
    });
    const nestedPayload = JSON.parse(readFileSync(riskNestedCriteria, "utf8"));
    assert.equal(nestedPayload.hasLinkedIssueCriteria, true);
    const nestedRes = await executeCommandAsync({
      command: "score-merge-risk",
      workspaceDir: tmp,
      payloadFile: riskNestedCriteria,
    });
    assert.equal(nestedRes.outputs["spec-verify-skip"], "false");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("invoke-agent-adapter logs outcome.harnessProblems to stderr on zero-turn failure", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "automation-zero-turn-"));
  const prevToken = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  const origWrite = process.stderr.write.bind(process.stderr);
  const chunks: string[] = [];
  process.stderr.write = ((chunk: string | Uint8Array) => {
    chunks.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    process.env.CLAUDE_CODE_OAUTH_TOKEN = "test-oauth-secret-zero-turn";
    const promptPath = path.join(tmp, "prompt.md");
    writeFileSync(promptPath, "Verify spec.", "utf8");
    const res = await executeCommandAsync({
      command: "invoke-agent-adapter",
      workspaceDir: tmp,
      stage: "spec-verify",
      runProcess: async () => ({
        exitCode: 1,
        stdout: "",
        stderr: "Error: unsupported JSON schema keyword\n",
        timedOut: false,
      }),
      payload: {
        providerId: "claude",
        promptPath,
        outputDir: path.join(tmp, "out"),
        workingDir: tmp,
      },
    });
    assert.equal(res.outputs.outcome, "failure");
    assert.match(
      chunks.join(""),
      /::error::harness exited with status 1 before its first turn: Error: unsupported JSON schema keyword/u,
    );
  } finally {
    process.stderr.write = origWrite;
    if (prevToken === undefined) {
      delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    } else {
      process.env.CLAUDE_CODE_OAUTH_TOKEN = prevToken;
    }
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("invoke-agent-adapter marks the invocation trusted-input-only when the payload or the run asks for it", async () => {
  const tmp = makeTempDir("invoke-trusted-inputs-");
  const prevToken = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  try {
    const promptPath = path.join(tmp, "prompt.md");
    writeFileSync(promptPath, "Review.", "utf8");
    process.env.CLAUDE_CODE_OAUTH_TOKEN = "sk-ant-oat01-trusted-input-token";
    const projectConfigSwitch = async (
      trustedPromptsOnly: boolean,
      allowWorkspaceOverride: boolean,
    ) => {
      let env: Readonly<Record<string, string | undefined>> = {};
      await executeCommandAsync({
        command: "invoke-agent-adapter",
        workspaceDir: tmp,
        stage: "code-review",
        allowWorkspaceOverride,
        runProcess: async (_cmd, _args, opts) => {
          env = opts.env;
          return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
        },
        payload: {
          providerId: "claude",
          harness: "opencode",
          promptPath,
          outputDir: path.join(
            tmp,
            `out-${trustedPromptsOnly}-${allowWorkspaceOverride}`,
          ),
          workingDir: tmp,
          trustedPromptsOnly,
        },
      });
      return env.OPENCODE_DISABLE_PROJECT_CONFIG;
    };

    assert.equal(await projectConfigSwitch(true, true), "1");
    assert.equal(await projectConfigSwitch(false, false), "1");
    assert.equal(await projectConfigSwitch(false, true), undefined);
  } finally {
    if (prevToken === undefined) {
      delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    } else {
      process.env.CLAUDE_CODE_OAUTH_TOKEN = prevToken;
    }
    rmSync(tmp, { recursive: true, force: true });
  }
});
