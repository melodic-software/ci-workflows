import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  createExecutionPipeline,
  DEFAULT_EXECUTION_MIDDLEWARES,
  readMidRunHarnessProblems,
  withTraceContext,
} from "./index.ts";
import {
  dirtyAfterFirstStatus,
  EXPLORATION_REQUEST,
  makeInvocation,
  successExecutor,
  withTempRoot,
} from "./pipeline.fixture.ts";

test("mid-run .automation-context/harness-problems.jsonl merges into run-result.v1.json on max-turns without tripping read-only workspace checks", async () => {
  await withTempRoot("auto-sink-", async (tempRoot, outputDir) => {
    const contextDir = path.join(tempRoot, ".automation-context");
    fs.mkdirSync(contextDir, { recursive: true });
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
      ...EXPLORATION_REQUEST,
      allowedEffects: ["read-only"],
      invocation: makeInvocation(tempRoot, { stage: "exploration" }),
      outputDir,
      promptText: "Explore repo.",
      timeoutMs: 120_000,
      gitExecutor: dirtyAfterFirstStatus("?? .automation-context/harness-problems.jsonl\n"),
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
  });
});

test("the OTel span and the run result share a trace when the trace step is absent and the traceparent is invalid", async () => {
  await withTempRoot("auto-trace-", async (tempRoot, outputDir) => {
    const pipeline = createExecutionPipeline({
      middlewares: DEFAULT_EXECUTION_MIDDLEWARES.filter((step) => step !== withTraceContext),
      processExecutor: successExecutor({ result: "done" }),
    });
    const report = await pipeline.run({
      runId: "gh-run-106",
      ...EXPLORATION_REQUEST,
      invocation: makeInvocation(tempRoot, {
        stage: "exploration",
        traceparent: "invalid",
      }),
      outputDir,
      promptText: "Explore repo.",
    });
    const { resourceSpans } = JSON.parse(fs.readFileSync(report.outcome.otelFile ?? "", "utf8"));
    const span = resourceSpans[0].scopeSpans[0].spans[0];
    assert.equal(span.traceId, report.runResult.traceId);
    assert.equal(span.spanId, report.runResult.spanId);
  });
});

test("a failed OTLP export is reported in the outcome and run-result.v1.json", async () => {
  await withTempRoot("auto-otlp-fail-", async (tempRoot, outputDir) => {
    const { outcome } = await createExecutionPipeline({
      processExecutor: successExecutor({ result: "done" }),
    }).run({
      ...EXPLORATION_REQUEST,
      runId: "gh-run-otlp",
      invocation: makeInvocation(tempRoot, { stage: "exploration" }),
      outputDir,
      otlpEndpoint: "http://collector.example",
    });

    const expected = ["OTLP export warning: OTLP endpoint must use https"];
    assert.deepEqual(outcome.harnessProblems, expected);
    const written = JSON.parse(fs.readFileSync(path.join(outputDir, "run-result.v1.json"), "utf8"));
    assert.deepEqual(written.harnessProblems, expected);
    assert.equal(written.artifacts.otelPath, outcome.otelFile);
  });
});

test("a mid-run problem line that passes the read cap ends at a whole word", () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "auto-sink-cap-"));
  try {
    const contextDir = path.join(tempRoot, ".automation-context");
    fs.mkdirSync(contextDir);
    const first = "y".repeat(64 * 1024 - 40);
    fs.writeFileSync(
      path.join(contextDir, "harness-problems.jsonl"),
      `${first}\nproxy failed at https://user:${"Ab1".repeat(12)}@host.example/x`,
    );
    assert.deepEqual(readMidRunHarnessProblems(tempRoot), [first, "proxy failed at"]);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
