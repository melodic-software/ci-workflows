import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";

import { DEPENDABOT_USER_ID, WEB_FLOW_USER_ID } from "#automation-core";
import { compileSchemaFromFile, readJsonlRecords } from "#automation-core/runtime";

import { executeCommandAsync } from "./cli.ts";
import { captureStderr, makeTemporaryDirectory, withEnv } from "./test-helpers.ts";
import "#scripts/use-text-rules-fixture.cjs";
import { makeRenamedCheckout } from "#automation-core/text-rules/fixture";

function compileSchema(name: string) {
  return compileSchemaFromFile(path.join(process.cwd(), "schemas", "v1", name));
}

const EDIT_TOOLS = ["Read", "Edit", "Write", "Bash"];

interface Invocation {
  readonly runProcess: NonNullable<Parameters<typeof executeCommandAsync>[0]["runProcess"]>;
  readonly tools: readonly string[];
  readonly [field: string]: unknown;
}

const finished = (event: object) => ({
  exitCode: 0,
  stdout: `${JSON.stringify({ type: "result", ...event })}\n`,
  stderr: "",
  timedOut: false,
});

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
        promptFile: "packages/automation-core/src/capabilities/work-triage/work-triage.md",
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
  assert.match(parsed.results.prm.outputs["resolved-prompt-file"], /work-triage\.md$/);
  assert.match(parsed.results.dag.outputs["pipeline-waves"], /code-review/);
  assert.ok(["anthropic", "claude"].includes(parsed.results.adp.outputs.provider));

  await assert.rejects(
    executeCommandAsync({
      command: "resolve-config",
      workspaceDir: process.cwd(),
      stage: "code-review",
      payload: { provider: "gemini-cli" },
    }),
    /unknown agent provider "gemini-cli"/u,
  );

  await assert.rejects(
    executeCommandAsync({
      command: "resolve-config",
      workspaceDir: process.cwd(),
      stage: "code-review",
      payload: { provider: "codex", model: "gpt-5.4" },
    }),
    /not enabled in execution\.harnesses/u,
  );

  const codexOptInDir = makeTempDir("resolve-config-codex-opt-in-");
  try {
    writeFileSync(
      path.join(codexOptInDir, "automation.json"),
      JSON.stringify({
        schemaVersion: 1,
        execution: {
          harnesses: ["claude-code", "codex"],
          stages: {
            "code-review": { provider: "anthropic" },
            "security-review": { enabled: false, harness: "codex" },
            "spec-verify": { provider: "anthropic", harness: "codex" },
            "work-implementation": { harness: "codex", model: "gpt-5.4" },
          },
        },
      }),
      "utf8",
    );
    const resolvedCodex = await executeCommandAsync({
      command: "resolve-config",
      workspaceDir: codexOptInDir,
      stage: "code-review",
      payload: { provider: "codex", model: "gpt-5.4" },
    });
    assert.equal(resolvedCodex.outputs.provider, "openai");
    assert.equal(resolvedCodex.outputs.harness, "codex");
    assert.equal(resolvedCodex.outputs["provider-credential-env"], "CODEX_AUTH_JSON");
    assert.equal(resolvedCodex.outputs.model, "gpt-5.4");

    const harnessOverride = await executeCommandAsync({
      command: "resolve-config",
      workspaceDir: codexOptInDir,
      stage: "code-review",
      payload: { harness: "codex", model: "gpt-5.4" },
    });
    assert.equal(harnessOverride.outputs.provider, "openai");
    assert.equal(harnessOverride.outputs.harness, "codex");
    assert.equal(harnessOverride.outputs["provider-credential-env"], "CODEX_AUTH_JSON");

    const sameHarnessOverride = await executeCommandAsync({
      command: "resolve-config",
      workspaceDir: codexOptInDir,
      stage: "work-implementation",
      payload: { harness: "codex" },
    });
    assert.equal(sameHarnessOverride.outputs.harness, "codex");
    assert.equal(sameHarnessOverride.outputs.model, "gpt-5.4");

    const disabledCodex = await executeCommandAsync({
      command: "resolve-config",
      workspaceDir: codexOptInDir,
      stage: "security-review",
    });
    assert.equal(disabledCodex.outputs["stage-enabled"], "false");
    assert.equal(disabledCodex.outputs.harness, "codex");
    assert.equal(disabledCodex.outputs.model, "");

    const telemetryDir = makeTempDir("resolve-config-codex-default-");
    try {
      writeFileSync(
        path.join(telemetryDir, "automation.json"),
        JSON.stringify({
          schemaVersion: 1,
          execution: { defaultHarness: "codex", harnesses: ["claude-code", "codex"] },
        }),
        "utf8",
      );
      const telemetryCfg = await executeCommandAsync({
        command: "resolve-config",
        workspaceDir: telemetryDir,
        stage: "telemetry-analysis",
      });
      assert.equal(telemetryCfg.outputs.harness, "codex");
      assert.equal(telemetryCfg.outputs.model, "");
    } finally {
      rmSync(telemetryDir, { recursive: true, force: true });
    }

    for (const command of ["resolve-config", "resolve-adapter"] as const) {
      await assert.rejects(
        executeCommandAsync({ command, workspaceDir: codexOptInDir, stage: "spec-verify" }),
        /does not match harness "codex"/u,
        command,
      );
    }
  } finally {
    rmSync(codexOptInDir, { recursive: true, force: true });
  }

  const aliasDir = makeTempDir("resolve-config-aliases-");
  try {
    writeFileSync(
      path.join(aliasDir, "automation.json"),
      JSON.stringify({
        schemaVersion: 1,
        execution: { stages: { scanArchitecture: { mode: "off" }, specVerify: { mode: "off" } } },
      }),
      "utf8",
    );
    for (const stage of [
      "architecture-scanning",
      "scanArchitecture",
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
  const tmp = makeTemporaryDirectory("invoke-e2e-");
  let capturedArgs: readonly string[] = [];
  let capturedHome = "";
  let capturedSettings: Record<string, unknown> = {};

  const env = {
    CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-supersecret-value-123456",
    GITHUB_ACTIONS: undefined,
    RUNNER_TEMP: undefined,
  };
  await withEnv(env, async () => {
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
    const invokeIn = async (
      workspaceDir: string,
      stage: string,
      { runProcess, tools, ...payload }: Invocation,
    ) =>
      await executeCommandAsync({
        command: "invoke-agent-adapter",
        workspaceDir,
        stage,
        runProcess,
        payload: {
          providerId: "claude",
          promptPath,
          jsonSchemaPath: schemaPath,
          workingDir: workspaceDir,
          tools,
          allowedTools: tools,
          ...payload,
        },
      });

    const res = await invokeIn(tmp, "code-review", {
      runProcess: async (_cmd, args, opts) => {
        capturedArgs = args;
        capturedHome = opts.env.HOME ?? "";
        const settingsIdx = args.indexOf("--settings");
        const settingsFile = settingsIdx >= 0 ? args[settingsIdx + 1] : undefined;
        if (settingsFile !== undefined) {
          capturedSettings = JSON.parse(readFileSync(settingsFile, "utf8")) as Record<
            string,
            unknown
          >;
        }
        return finished({
          num_turns: 2,
          structured_output: { verdict: "pass" },
          result: "Echo sk-ant-oat01-supersecret-value-123456 clean",
          usage: { input_tokens: 100, output_tokens: 20 },
        });
      },
      model: "claude-sonnet-5-5",
      outputDir,
      tools: ["Read", "Grep"],
      blockOutsideReads: true,
    });

    assert.equal(res.outputs.outcome, "success");
    assert.equal(res.outputs["turns-used"], "2");
    assert.ok(capturedArgs.includes("--tools"));
    assert.ok(capturedArgs.some((a) => a.includes("Read,Grep")));
    assert.notEqual(capturedHome, process.env.HOME);
    assert.equal((capturedSettings.sandbox as { enabled?: boolean } | undefined)?.enabled, true);
    assert.equal(
      (capturedSettings.sandbox as { allowUnsandboxedCommands?: boolean } | undefined)
        ?.allowUnsandboxedCommands,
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
    assert.deepEqual(JSON.parse(readFileSync(structuredPath, "utf8")), { verdict: "pass" });
    const transcript = readFileSync(path.join(outputDir, "transcript.jsonl"), "utf8");
    assert.ok(!transcript.includes("sk-ant-oat01-supersecret-value-123456"));

    let capturedFallbackToken = "";
    const implement = async (result: string, name: string) =>
      await invokeIn(tmp, "work-implementation", {
        runProcess: async (_cmd, _args, opts) => {
          capturedFallbackToken = opts.env.CLAUDE_CODE_OAUTH_TOKEN ?? "";
          return finished({
            num_turns: 1,
            structured_output: { verdict: "pass" },
            result,
            usage: { input_tokens: 50, output_tokens: 15 },
          });
        },
        credentialKind: "fallback",
        outputDir: path.join(tmp, name),
        tools: EDIT_TOOLS,
        exportPatchOnSuccess: true,
      });
    const implRes = await implement("Updated implementation cleanly", "out-impl");
    assert.equal(implRes.outputs.outcome, "failure");
    assert.equal(implRes.outputs["failure-class"], "no-credential");
    assert.equal(capturedFallbackToken, "");

    const fallbackToken = "sk-ant-oat01-fallback-credential-999999";
    await withEnv({ FALLBACK_CLAUDE_CODE_OAUTH_TOKEN: fallbackToken }, async () => {
      const implOk = await implement("Patch ready", "out-impl-ok");
      assert.equal(implOk.outputs.outcome, "success");
      assert.equal(implOk.outputs.credential, "FALLBACK_CLAUDE_CODE_OAUTH_TOKEN");
      assert.equal(capturedFallbackToken, fallbackToken);

      const unblockOk = await invokeIn(tmp, "pull-request-unblocking", {
        runProcess: async () =>
          finished({
            num_turns: 1,
            structured_output: { verdict: "pass" },
            result: "Unblocked PR",
            usage: { input_tokens: 30, output_tokens: 10 },
          }),
        credentialKind: "subscription",
        outputDir: path.join(tmp, "out-unblock-ok"),
        tools: EDIT_TOOLS,
      });
      assert.equal(unblockOk.outputs.outcome, "success");

      await assert.rejects(
        () =>
          invokeIn(tmp, "code-review", {
            runProcess: async () => ({ exitCode: 0, stdout: "{}", stderr: "", timedOut: false }),
            credentialKind: "subscription",
            outputDir: path.join(tmp, "out-readonly-deny"),
            tools: ["Read", "Edit"],
          }),
        /READ_ONLY_CAPABILITY_VIOLATION|forbidden/,
      );
    });
  });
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
    assert.match(traceRes.outputs.traceparent ?? "", /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);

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
        baseRef: "main",
        taskResult: "success",
        model: "claude-opus-5-5",
        inputTokens: 120,
        outputTokens: 30,
        otelOutputFile,
        lifecycleOutputFile,
        rollupOutputFile,
      },
    });
    assert.equal(emitRes.outputs["trace-id"], traceRes.outputs["trace-id"]);
    assert.notEqual(emitRes.outputs["span-id"], traceRes.outputs["span-id"]);
    assert.equal(emitRes.outputs["parent-span-id"], traceRes.outputs["span-id"]);
    const validateLifecycle = compileSchema("lifecycle-event.schema.json");
    const validateSpan = compileSchema("otel-span.schema.json");
    const lifecycleLines = await readJsonlRecords<Record<string, unknown>>(lifecycleOutputFile);
    assert.equal(lifecycleLines.length, 1);
    const firstEvent = lifecycleLines[0];
    assert.ok(firstEvent);
    assert.equal(firstEvent.schemaVersion, 1);
    assert.equal(firstEvent.eventType, "stage.completed");
    assert.equal((firstEvent.dispatchMetadata as Record<string, unknown>).legId, "p01-primary");
    assert.equal((firstEvent.dispatchMetadata as Record<string, unknown>).baseRef, "main");
    assert.equal(validateLifecycle(firstEvent), true, JSON.stringify(validateLifecycle.errors));
    const otelLines = await readJsonlRecords<Record<string, unknown>>(otelOutputFile);
    assert.ok(otelLines.length >= 2);
    const readSpanAttr = (record: Record<string, unknown>, key: string): unknown => {
      const spans = (
        (
          (record.resourceSpans as Array<Record<string, unknown>>)?.[0]?.scopeSpans as Array<
            Record<string, unknown>
          >
        )?.[0]?.spans as Array<Record<string, unknown>>
      )?.[0];
      const attrs =
        (spans?.attributes as Array<{ key: string; value?: { stringValue?: string } }>) ?? [];
      return attrs.find((a) => a.key === key)?.value?.stringValue;
    };
    const firstSpan = otelLines[0];
    assert.ok(firstSpan);
    assert.equal(readSpanAttr(firstSpan, "automation.work_type"), "review");
    assert.equal(validateSpan(firstSpan), true, JSON.stringify(validateSpan.errors));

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
        models: ["claude-opus-4-6"],
        taskResult: "success",
        otelOutputFile,
        lifecycleOutputFile,
        rollupOutputFile,
      },
    });
    assert.ok(inferredRes.outputs.traceparent);
    const eventsAfter = await readJsonlRecords<Record<string, unknown>>(lifecycleOutputFile);
    const secondEvent = eventsAfter[1];
    assert.ok(secondEvent);
    assert.equal(validateLifecycle(secondEvent), true, JSON.stringify(validateLifecycle.errors));
    const spansAfter = await readJsonlRecords<Record<string, unknown>>(otelOutputFile);
    const secondStageSpan = spansAfter[2];
    assert.ok(secondStageSpan);
    assert.equal(validateSpan(secondStageSpan), true, JSON.stringify(validateSpan.errors));
    assert.equal(readSpanAttr(secondStageSpan, "automation.work_type"), "review");
    assert.equal(readSpanAttr(secondStageSpan, "gen_ai.system"), "anthropic");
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
        files: [{ filename: ".github/workflows/ci.yml", additions: 5, deletions: 2, changes: 7 }],
        hasLinkedIssueCriteria: false,
      },
    });
    assert.equal(rawSkipRes.outputs["spec-verify-skip"], "true");

    const noSkipRes = await executeCommandAsync({
      command: "score-merge-risk",
      workspaceDir: tmp,
      payload: {
        files: [{ filename: ".github/workflows/ci.yml", additions: 5, deletions: 2, changes: 7 }],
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
            changedFiles: ["packages/automation-core/src/shared/kernel/types.ts"],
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
    assert.equal(JSON.parse(reducedRes.outputs["result-json"] ?? "{}").pipelineOutcome, "pass");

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
            message: "---\nupdated-dependencies:\n- dependency-name: vitest\n...",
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
      configPath: "config/automation.json",
      payload: { outcomes: { biome: "success", actionlint: "success" } },
    });
    assert.equal(checksRes.outputs.outcome, "success");
    assert.match(checksRes.summaryMarkdown, /config\/automation\.json/u);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("invoke-agent-adapter parses AUTOMATION_INVOKE_PLUGIN_DIRS and forwards --plugin-dir flags", async () => {
  const tmp = makeTemporaryDirectory("invoke-plugin-dirs-");
  const promptPath = path.join(tmp, "prompt.md");
  writeFileSync(promptPath, "Evaluate plugin.", "utf8");
  const pluginFlags = async (payload?: Record<string, unknown>) => {
    let capturedArgs: readonly string[] = [];
    const res = await executeCommandAsync({
      command: "invoke-agent-adapter",
      workspaceDir: tmp,
      stage: "work-implementation",
      runProcess: async (_cmd, args) => {
        capturedArgs = args;
        return finished({
          num_turns: 1,
          result: "Done",
          usage: { input_tokens: 10, output_tokens: 5 },
        });
      },
      payload,
    });
    assert.equal(res.outputs.outcome, "success");
    return capturedArgs.flatMap((arg, index) =>
      arg === "--plugin-dir" ? [capturedArgs[index + 1]] : [],
    );
  };
  const env = {
    CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-plugin-test-token-123",
    AUTOMATION_INVOKE_PROVIDER_ID: "claude",
    AUTOMATION_INVOKE_PROMPT_PATH: promptPath,
    RUNNER_TEMP: tmp,
    AUTOMATION_INVOKE_STAGE: "work-implementation",
    AUTOMATION_INVOKE_PLUGIN_DIRS: '["plugins/review", "plugins/tidy"]',
  };
  await withEnv(env, async () => {
    assert.deepEqual(await pluginFlags(), ["plugins/review", "plugins/tidy"]);

    process.env.AUTOMATION_INVOKE_PLUGIN_DIRS = "plugins/env\nplugins/lines\n";
    assert.deepEqual(await pluginFlags(), ["plugins/env", "plugins/lines"]);
    assert.deepEqual(
      await pluginFlags({
        providerId: "claude",
        promptPath,
        outputDir: path.join(tmp, "out"),
        workingDir: tmp,
        pluginDirs: "plugins/alpha\nplugins/beta\n",
      }),
      ["plugins/alpha", "plugins/beta"],
    );
  });
});

test("invoke-agent-adapter hands AUTOMATION_INVOKE_STANDARDS_DIR and AUTOMATION_INVOKE_SHELL_PATH to the shell of an ad-hoc run, which blocks outside reads", async () => {
  const tmp = makeTemporaryDirectory("invoke-standards-dir-");
  const standardsDir = path.join(realpathSync(tmp), "standards");
  const settingsDir = path.join(standardsDir, "components/global-agent-settings/rendered");
  mkdirSync(settingsDir, { recursive: true });
  writeFileSync(
    path.join(settingsDir, "claude-code.json"),
    JSON.stringify({ permissions: { deny: ["RemoteTrigger"] } }),
  );
  const promptPath = path.join(tmp, "prompt.md");
  writeFileSync(promptPath, "Run the checks.", "utf8");
  const env = {
    CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-standards-test-token-123",
    AUTOMATION_INVOKE_PROVIDER_ID: "claude",
    AUTOMATION_INVOKE_PROMPT_PATH: promptPath,
    AUTOMATION_INVOKE_STAGE: "ad-hoc-draft",
    AUTOMATION_INVOKE_TOOL_PROFILE: "workspace-edit",
    AUTOMATION_INVOKE_STANDARDS_DIR: standardsDir,
    AUTOMATION_INVOKE_SHELL_PATH: "/setup/bin",
    GITHUB_ACTIONS: undefined,
    RUNNER_TEMP: undefined,
  };
  await withEnv(env, async () => {
    const res = await executeCommandAsync({
      command: "invoke-agent-adapter",
      workspaceDir: tmp,
      stage: "ad-hoc-draft",
      runProcess: async (_cmd, args, options) => {
        const { sandbox, permissions } = JSON.parse(
          readFileSync(args[args.indexOf("--settings") + 1] ?? "", "utf8"),
        );
        assert.equal(options.env.STANDARDS_DIR, standardsDir);
        assert.match(readFileSync(options.env.CLAUDE_ENV_FILE ?? "", "utf8"), /"\/setup\/bin:/u);
        assert.ok(permissions.deny.includes("RemoteTrigger"));
        assert.equal(permissions.blockReadsOutsideWorkingDirectories, true);
        assert.deepEqual(sandbox.filesystem.allowRead, [standardsDir]);
        assert.ok(sandbox.filesystem.denyWrite.includes(standardsDir));
        return finished({ num_turns: 1, result: "Done" });
      },
    });
    assert.equal(res.outputs.outcome, "success");
  });
});

test("partition-pr-diff forwards escalateOn and hasLinkedIssueCriteria into riskInputOutFile", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "automation-risk-pregate-"));
  try {
    writeFileSync(
      path.join(tmp, "automation.json"),
      JSON.stringify({
        schemaVersion: 1,
        stages: {
          specVerify: { mode: "advisory" },
          "merge-risk": { escalateOn: ["security-path"] },
        },
      }),
      "utf8",
    );
    const rawFile = path.join(tmp, "raw.tsv");
    const numstatFile = path.join(tmp, "numstat.tsv");
    writeFileSync(
      rawFile,
      `:100644 100644 ${"a".repeat(40)} ${"b".repeat(40)} M\0docs/guide.md\0`,
      "utf8",
    );
    writeFileSync(numstatFile, "5\t2\t\0docs/guide.md\0", "utf8");

    const score = async (name: string, pr: { prNumber: number; title: string; body: string }) => {
      const riskFile = path.join(tmp, `${name}.json`);
      await executeCommandAsync({
        command: "partition-pr-diff",
        workspaceDir: tmp,
        payload: {
          rawFile,
          numstatFile,
          patchFile: "",
          requireFullPatches: false,
          headSha: "b".repeat(40),
          ...pr,
          riskInputOutFile: riskFile,
        },
      });
      const { outputs } = await executeCommandAsync({
        command: "score-merge-risk",
        workspaceDir: tmp,
        payloadFile: riskFile,
      });
      return {
        risk: JSON.parse(readFileSync(riskFile, "utf8")),
        skip: outputs["spec-verify-skip"],
      };
    };

    const none = await score("risk-none", {
      prNumber: 12,
      title: "fix: small refactor",
      body: "## Summary\nNo structured acceptance criteria.",
    });
    assert.equal(none.risk.hasLinkedIssueCriteria, false);
    assert.deepEqual(none.risk.escalateOn, ["security-path"]);
    assert.equal(none.skip, "true");

    const listed = await score("risk-ac", {
      prNumber: 13,
      title: "feat: verified change",
      body: "## Acceptance Criteria\n- [ ] CLI exits 0 on valid input\n",
    });
    assert.equal(listed.risk.hasLinkedIssueCriteria, true);
    assert.equal(listed.skip, "false");

    const nested = await score("risk-nested-ac", {
      prNumber: 14,
      title: "feat: nested criteria",
      body: "## Acceptance Criteria\n\n### CLI\n\n- [ ] CLI exits 0\n\n## Notes\n- extra\n",
    });
    assert.equal(nested.risk.hasLinkedIssueCriteria, true);
    assert.equal(nested.skip, "false");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("invoke-agent-adapter logs outcome.harnessProblems to stderr on zero-turn failure", async () => {
  const tmp = makeTemporaryDirectory("automation-zero-turn-");
  const promptPath = path.join(tmp, "prompt.md");
  writeFileSync(promptPath, "Verify spec.", "utf8");
  const run = () =>
    executeCommandAsync({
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
  const { result: res, log } = await withEnv(
    { CLAUDE_CODE_OAUTH_TOKEN: "test-oauth-secret-zero-turn" },
    () => captureStderr(run),
  );
  assert.equal(res.outputs.outcome, "failure");
  assert.match(
    log,
    /::error::harness exited with status 1 before its first turn: Error: unsupported JSON schema keyword/u,
  );
  const runResult = JSON.parse(readFileSync(res.outputs["run-result-file"] ?? "", "utf8"));
  assert.equal(runResult.judgeProvenance.resolvedModelId, "catalog-default");
});

test("partition-pr-diff reads a bug issue by renamed rules and gives their names to the agent", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "automation-renamed-rules-"));
  const { standardsDir, remove } = makeRenamedCheckout();
  const { STANDARDS_DIR } = process.env;
  process.env.STANDARDS_DIR = standardsDir;
  try {
    const [rawFile, numstatFile] = ["raw.tsv", "numstat.tsv"].map((name) => path.join(tmp, name));
    writeFileSync(
      rawFile ?? "",
      `:100644 100644 ${"a".repeat(40)} ${"b".repeat(40)} M\0docs/guide.md\0`,
    );
    writeFileSync(numstatFile ?? "", "5\t2\t\0docs/guide.md\0");
    const hasCriteria = async (section: string, label: string) => {
      const body = `## ${section}\n\n**${label}:** Run it.\n\n## Expected behavior\n\nExits 0.\n\n## Actual behavior\n\nCrashes.`;
      await executeCommandAsync({
        command: "partition-pr-diff",
        workspaceDir: tmp,
        payload: {
          ...{ rawFile, numstatFile, patchFile: "", requireFullPatches: false },
          ...{ prNumber: 12, title: "fix: crash", body: "", headSha: "b".repeat(40) },
          linkedIssues: [{ number: 7, body }],
          riskInputOutFile: path.join(tmp, "risk.json"),
          contextOutDir: path.join(tmp, "context"),
        },
      });
      return JSON.parse(readFileSync(path.join(tmp, "risk.json"), "utf8")).hasLinkedIssueCriteria;
    };
    assert.equal(await hasCriteria("How to repeat it", "Actions"), true);
    assert.equal(await hasCriteria("Reproduction", "Steps"), false);
    const context = JSON.parse(readFileSync(path.join(tmp, "context/pr-context.json"), "utf8"));
    assert.equal(context.criteria_names.bug_report.reproduction_section, "How to repeat it");
    assert.equal(context.criteria_names.bug_report.steps_line, "Actions");
    assert.equal(context.criteria_names.open_states[0].text, "Not known");
  } finally {
    process.env.STANDARDS_DIR = STANDARDS_DIR;
    remove();
    rmSync(tmp, { recursive: true, force: true });
  }
});
