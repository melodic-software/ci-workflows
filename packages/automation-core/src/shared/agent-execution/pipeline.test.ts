import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { AgentInvocation } from "#shared/kernel/index.ts";
import {
  createExecutionPipeline,
  DEFAULT_EXECUTION_MIDDLEWARES,
  withTraceContext,
} from "./index.ts";

function makeInvocation(
  workingDir: string,
  overrides?: Partial<AgentInvocation>,
): AgentInvocation {
  return {
    promptPath: "",
    workingDir,
    stage: "code-review",
    model: "claude-opus-4-6",
    maxTurns: 10,
    allowedTools: ["read", "search"],
    sandbox: {
      workspaceDir: workingDir,
      allowNetworkHosts: ["api.anthropic.com"],
      readOnlyPaths: [],
      mode: "external",
    },
    traceparent: "00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01",
    credential: {
      provider: "oidc-token-broker",
      authMode: "oauth-secret",
      envVar: "CLAUDE_CODE_OAUTH_TOKEN",
      secretName: "CLAUDE_CODE_OAUTH_TOKEN",
      value: "Bearer super-secret-oauth-9876",
      extraEnv: { AUX_SECRET: "aux-secret-token-xyz" },
      headers: { "x-session-key": "header-secret-5555" },
      metadata: { nested: { fallbackKey: "nested-meta-secret-111" } },
    },
    ...overrides,
  };
}

test("8-step pipeline scrubs recursive AGENT_CREDENTIAL BEFORE parsing/writing artifacts and emits OTel + run-result", async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "auto-pipeline-"));
  const outputDir = path.join(tempRoot, "out");
  fs.mkdirSync(outputDir, { recursive: true });

  try {
    const pipeline = createExecutionPipeline({
      processExecutor: async () => ({
        exitCode: 0,
        stderr: "Auth header leak x-session-key=header-secret-5555",
        stdout: [
          JSON.stringify({ type: "system", model: "claude-opus-4-6" }),
          JSON.stringify({
            type: "result",
            subtype: "success",
            num_turns: 1,
            usage: { input_tokens: 100, output_tokens: 25 },
            structured_output: {
              verdict: "pass",
              summary:
                "Echoed super-secret-oauth-9876 and aux-secret-token-xyz and nested-meta-secret-111",
            },
          }),
        ].join("\n"),
      }),
    });

    const report = await pipeline.run({
      runId: "gh-run-100",
      capability: "pull-request-review",
      stage: "code-review",
      harness: "claude-code",
      provider: "anthropic",
      routing: {
        workType: "review",
        capabilityTier: "balanced",
        enforcement: "catalog-enforced",
        catalogSha: "0123456789abcdef0123456789abcdef01234567",
      },
      judgeProvenance: {
        catalogSha: "0123456789abcdef0123456789abcdef01234567",
        resolvedModelId: "claude-opus-4-6",
        rubricHash: "abcdef0123456789".repeat(4),
      },
      invocation: makeInvocation(tempRoot),
      outputDir,
      promptText: "Review codebase cleanly.",
      jsonSchema: {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        required: ["verdict", "summary"],
        properties: {
          verdict: { enum: ["pass", "fail"] },
          summary: { type: "string" },
        },
      },
    });

    assert.equal(report.runResult.status, "pass");
    assert.equal(report.runResult.stopReason, "completed");
    assert.equal(report.outcome.discloseLimits?.maxTurns, true);
    assert.ok(
      report.outcome.durationMs !== null &&
        report.outcome.durationMs !== undefined &&
        report.outcome.durationMs >= 0,
    );

    const writtenTranscript = fs.readFileSync(
      report.outcome.transcriptPath,
      "utf8",
    );
    const writtenOutput = fs.readFileSync(
      report.outcome.structuredOutputPath ?? "",
      "utf8",
    );
    const writtenOtel = fs.readFileSync(report.outcome.otelFile ?? "", "utf8");

    for (const secret of [
      "super-secret-oauth-9876",
      "aux-secret-token-xyz",
      "header-secret-5555",
      "nested-meta-secret-111",
    ]) {
      assert.equal(writtenTranscript.includes(secret), false);
      assert.equal(writtenOutput.includes(secret), false);
      assert.equal(writtenOtel.includes(secret), false);
    }
    assert.equal(writtenOtel.includes("factory."), false);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("mandatory Ajv structured output validator rejects invalid output even when harness claims native schema support", async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "auto-ajv-fail-"));
  const outputDir = path.join(tempRoot, "out");
  fs.mkdirSync(outputDir, { recursive: true });

  try {
    const pipeline = createExecutionPipeline({
      processExecutor: async () => ({
        exitCode: 0,
        stderr: "",
        stdout: JSON.stringify({
          type: "result",
          subtype: "success",
          num_turns: 1,
          usage: { input_tokens: 10, output_tokens: 5 },
          structured_output: { verdict: "invalid-token" },
        }),
      }),
    });

    const report = await pipeline.run({
      runId: "gh-run-101",
      stage: "work-implementation",
      harness: "claude-code",
      provider: "anthropic",
      routing: {
        workType: "coding",
        capabilityTier: "balanced",
        enforcement: "catalog-enforced",
      },
      invocation: makeInvocation(tempRoot, { stage: "work-implementation" }),
      outputDir,
      promptText: "Implement.",
      jsonSchema: {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        additionalProperties: false,
        required: ["verdict"],
        properties: { verdict: { enum: ["pass", "fail"] } },
      },
    });

    assert.equal(report.runResult.status, "error");
    assert.equal(report.runResult.failureClass, "schema-invalid");
    assert.equal(report.runResult.stopReason, "schema-invalid");
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("workspace patch validator detects read-only violations and exports diff patches on write stages", async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "auto-patch-"));
  const outRo = path.join(tempRoot, "out-ro");
  const outRw = path.join(tempRoot, "out-rw");
  fs.mkdirSync(outRo, { recursive: true });
  fs.mkdirSync(outRw, { recursive: true });

  try {
    let callCount = 0;
    const pipeline = createExecutionPipeline({
      processExecutor: async () => ({
        exitCode: 0,
        stderr: "",
        stdout: JSON.stringify({
          type: "item.completed",
          item: { type: "agent_message", text: "done" },
        }),
      }),
    });

    const roReport = await pipeline.run({
      runId: "gh-run-102",
      stage: "exploration",
      harness: "codex-cli",
      provider: "openai",
      allowedEffects: ["read-only"],
      routing: {
        workType: "exploration",
        capabilityTier: "balanced",
        enforcement: "catalog-enforced",
      },
      invocation: makeInvocation(tempRoot, {
        model: "gpt-5.4",
        stage: "exploration",
      }),
      outputDir: outRo,
      promptText: "Explore",
      gitExecutor: async (args) => {
        if (args[0] === "status") {
          callCount += 1;
          return {
            exitCode: 0,
            stdout: callCount === 1 ? "" : " M unauthorized-file.ts\n",
          };
        }
        return { exitCode: 0, stdout: "" };
      },
    });
    assert.equal(roReport.runResult.status, "fail");
    assert.equal(roReport.runResult.failureClass, "policy-denied");
    assert.equal(roReport.runResult.stopReason, "policy-blocked");

    for (const [stdout, exportPatchOnSuccess, status, problem] of [
      ["?? coverage/\n", false, "pass", "left untracked files: coverage/"],
      ["?? coverage/\n", true, "fail", "modified workspace paths: coverage/"],
      ["D  a.ts\n?? a.ts\n", false, "fail", "modified workspace paths: a.ts"],
    ] as const) {
      let statusCalls = 0;
      const report = await pipeline.run({
        runId: "gh-run-104",
        stage: "exploration",
        harness: "codex-cli",
        provider: "openai",
        allowedEffects: ["read-only"],
        routing: {
          workType: "exploration",
          capabilityTier: "balanced",
          enforcement: "catalog-enforced",
        },
        invocation: makeInvocation(tempRoot, {
          model: "gpt-5.4",
          stage: "exploration",
        }),
        outputDir: outRo,
        promptText: "Explore",
        exportPatchOnSuccess,
        gitExecutor: async () => {
          statusCalls += 1;
          return { exitCode: 0, stdout: statusCalls === 1 ? "" : stdout };
        },
      });
      assert.equal(report.runResult.status, status, problem);
      assert.equal(report.outcome.patchPath, undefined);
      assert.deepEqual(report.runResult.harnessProblems, [
        `Read-only stage ${problem}`,
      ]);
    }

    let rwStatusCalls = 0;
    const rwReport = await pipeline.run({
      runId: "gh-run-103",
      stage: "work-implementation",
      harness: "codex-cli",
      provider: "openai",
      allowedEffects: ["read-only", "branch-push"],
      routing: {
        workType: "coding",
        capabilityTier: "balanced",
        enforcement: "catalog-enforced",
      },
      invocation: makeInvocation(tempRoot, {
        model: "gpt-5.4",
        stage: "work-implementation",
      }),
      outputDir: outRw,
      promptText: "Implement",
      gitExecutor: async (args) => {
        if (args[0] === "status") {
          rwStatusCalls += 1;
          return {
            exitCode: 0,
            stdout: rwStatusCalls === 1 ? "" : " M feature.ts\n",
          };
        }
        return {
          exitCode: 0,
          stdout: "diff --git a/feature.ts b/feature.ts\n+ok\n",
        };
      },
    });
    assert.equal(rwReport.runResult.status, "pass");
    assert.ok(rwReport.outcome.patchPath !== undefined);
    assert.match(fs.readFileSync(rwReport.outcome.patchPath, "utf8"), /\+ok/u);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("openai-compatible-http transport executes over loopback HTTP without leaking ambient env", async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "auto-http-"));
  const outputDir = path.join(tempRoot, "out");
  fs.mkdirSync(outputDir, { recursive: true });

  const server = http.createServer((req, res) => {
    assert.equal(req.headers.authorization, "Bearer api-key-http-555");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        model: "llama-3.3-70b",
        choices: [
          {
            message: { role: "assistant", content: '{"status":"pass"}' },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 20, completion_tokens: 10 },
      }),
    );
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });

  try {
    const addr = server.address();
    if (addr === null || typeof addr === "string") {
      throw new Error("Expected port");
    }
    const pipeline = createExecutionPipeline();
    const report = await pipeline.run({
      runId: "gh-run-104",
      stage: "work-implementation",
      harness: "openai-compatible-http",
      provider: "vllm",
      endpointUrl: `http://127.0.0.1:${addr.port}/v1/chat/completions`,
      allowInsecureLocalHttp: true,
      routing: {
        workType: "coding",
        capabilityTier: "balanced",
        enforcement: "catalog-enforced",
      },
      invocation: makeInvocation(tempRoot, {
        model: "llama-3.3-70b",
        credential: {
          provider: "env",
          authMode: "metered-api-key",
          envVar: "VLLM_API_KEY",
          secretName: "VLLM_API_KEY",
          value: "api-key-http-555",
        },
      }),
      outputDir,
      promptText: "Return status pass.",
      jsonSchema: {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        required: ["status"],
        properties: { status: { const: "pass" } },
      },
    });
    assert.equal(report.runResult.status, "pass");
    assert.deepEqual(report.outcome.structuredOutput, { status: "pass" });
    assert.equal(report.runResult.discloseLimits?.maxTurns, false);
    assert.ok(
      typeof report.runResult.discloseLimits?.timeoutMs === "number" &&
        report.runResult.discloseLimits.timeoutMs > 0,
    );
    assert.ok(report.runResult.discloseLimits?.startedAt);
    assert.ok(report.runResult.discloseLimits?.deadlineAt);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("mid-run .automation-context/harness-problems.jsonl merges into run-result.v1.json on max-turns without tripping read-only workspace checks", async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "auto-sink-"));
  const outputDir = path.join(tempRoot, "out");
  const contextDir = path.join(tempRoot, ".automation-context");
  fs.mkdirSync(outputDir, { recursive: true });
  fs.mkdirSync(contextDir, { recursive: true });

  try {
    let statusCalls = 0;
    const pipeline = createExecutionPipeline({
      processExecutor: async () => {
        fs.writeFileSync(
          path.join(contextDir, "harness-problems.jsonl"),
          [
            JSON.stringify({
              problem: "tool timeout with super-secret-oauth-9876",
            }),
            JSON.stringify("missing fixture file"),
            "plain text harness warning",
          ].join("\n"),
          "utf8",
        );
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify({
            type: "result",
            subtype: "error_max_turns",
            num_turns: 10,
            usage: { input_tokens: 100, output_tokens: 50 },
          }),
        };
      },
    });

    const report = await pipeline.run({
      runId: "gh-run-105",
      stage: "exploration",
      harness: "claude-code",
      provider: "anthropic",
      allowedEffects: ["read-only"],
      routing: {
        workType: "exploration",
        capabilityTier: "balanced",
        enforcement: "catalog-enforced",
      },
      invocation: makeInvocation(tempRoot, { stage: "exploration" }),
      outputDir,
      promptText: "Explore repo.",
      timeoutMs: 120_000,
      gitExecutor: async (args) => {
        if (args[0] === "status") {
          statusCalls += 1;
          return {
            exitCode: 0,
            stdout:
              statusCalls === 1
                ? ""
                : "?? .automation-context/harness-problems.jsonl\n",
          };
        }
        return { exitCode: 0, stdout: "" };
      },
    });

    assert.equal(report.runResult.stopReason, "max-turns");
    assert.equal(report.runResult.failureClass, "max-turns");
    assert.equal(report.runResult.discloseLimits?.timeoutMs, 120_000);
    assert.deepEqual(report.runResult.harnessProblems, [
      "tool timeout with [REDACTED]",
      "missing fixture file",
      "plain text harness warning",
    ]);
    const writtenRunResult = JSON.parse(
      fs.readFileSync(report.outcome.runResultPath ?? "", "utf8"),
    ) as { harnessProblems?: string[] };
    assert.deepEqual(writtenRunResult.harnessProblems, [
      "tool timeout with [REDACTED]",
      "missing fixture file",
      "plain text harness warning",
    ]);
    const otelText = fs.readFileSync(report.outcome.otelFile ?? "", "utf8");
    assert.match(otelText, /"automation\.harness_problems_count"/u);
    assert.equal(otelText.includes("super-secret-oauth-9876"), false);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("the OTel span and the run result share a trace when the trace step is absent and the traceparent is invalid", async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "auto-trace-"));
  const outputDir = path.join(tempRoot, "out");
  fs.mkdirSync(outputDir, { recursive: true });

  try {
    const pipeline = createExecutionPipeline({
      middlewares: DEFAULT_EXECUTION_MIDDLEWARES.filter(
        (step) => step !== withTraceContext,
      ),
      processExecutor: async () => ({
        exitCode: 0,
        stderr: "",
        stdout: JSON.stringify({
          type: "result",
          subtype: "success",
          num_turns: 1,
          result: "done",
        }),
      }),
    });
    const report = await pipeline.run({
      runId: "gh-run-106",
      stage: "exploration",
      harness: "claude-code",
      provider: "anthropic",
      routing: {
        workType: "exploration",
        capabilityTier: "balanced",
        enforcement: "catalog-enforced",
      },
      invocation: makeInvocation(tempRoot, {
        stage: "exploration",
        traceparent: "invalid",
      }),
      outputDir,
      promptText: "Explore repo.",
    });
    const { resourceSpans } = JSON.parse(
      fs.readFileSync(report.outcome.otelFile ?? "", "utf8"),
    );
    const span = resourceSpans[0].scopeSpans[0].spans[0];
    assert.equal(span.traceId, report.runResult.traceId);
    assert.equal(span.spanId, report.runResult.spanId);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
