import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  buildFactorySpanAttributes,
  buildOtlpSpanRecord,
  buildTraceContext,
  formatVerdictNdjson,
  renderFrontierOutput,
  renderStageStepSummary,
  writeStepSummary,
} from "./index.mjs";

const SHA = "c".repeat(40);

test("Step summary backend renders clean Markdown tables with zero workflow annotations", () => {
  const md = renderStageStepSummary({
    stageId: "factory-checks",
    status: "pass",
    summary: "All parallel checks green | 0 errors",
    metrics: { parallelSteps: 12, durationMs: 4200 },
    findings: [
      {
        severity: "info",
        message: "Clean run",
        proofCommand: "node --test",
      },
    ],
  });
  assert.match(md, /### Factory Stage: `factory-checks`/u);
  assert.match(md, /All parallel checks green \\\| 0 errors/u);
  assert.doesNotMatch(md, /::(?:error|warning|notice)::/u);

  const tmp = mkdtempSync(path.join(os.tmpdir(), "factory-summary-"));
  try {
    const file = path.join(tmp, "summary.md");
    assert.equal(writeStepSummary(md, file), true);
    assert.equal(readFileSync(file, "utf8"), md);
    assert.equal(writeStepSummary(md, ""), false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("NDJSON backend emits schemaVersion 1 records and --pretty renders Markdown", () => {
  /** @type {import("../../shared/types.js").ReadyPr} */
  const readyVerdict = {
    status: "READY",
    exitCode: 0,
    number: 55,
    headSha: SHA,
    proof: {
      mergeability: "clear",
      threads: [],
      ci: {
        status: "clean",
        checks: [{ name: "CI Status", kind: "check", state: "SUCCESS" }],
      },
      gate: {
        state: "OPEN",
        isDraft: false,
        ownerGatePending: false,
        reviewDecision: "APPROVED",
      },
    },
  };
  /** @type {import("../../shared/types.js").StackFrontierVerdict} */
  const stack = {
    frontierPr: null,
    verdicts: [readyVerdict],
  };

  const line = formatVerdictNdjson({
    sequence: 1,
    observedAt: "2026-12-03T06:00:00Z",
    verdict: readyVerdict,
  });
  const parsed = JSON.parse(line);
  assert.equal(parsed.schemaVersion, 1);
  assert.equal(parsed.sequence, 1);
  assert.equal(parsed.terminal, true);
  assert.equal(parsed.exitCode, 0);
  assert.equal(parsed.verdict.status, "READY");

  const pretty = renderFrontierOutput({
    stack,
    observedAt: "2026-12-03T06:00:00Z",
    pretty: true,
  });
  assert.match(pretty, /### PR Readiness Frontier/u);
  assert.match(pretty, /\| #55 \|/u);
});

test("OTel backend produces deterministic W3C traceparent, cicd.*/gen_ai.* attributes, and redacted OTLP span", () => {
  const ctx1 = buildTraceContext({
    runId: 12345,
    runAttempt: 1,
    job: "agent-leg",
    lane: "code-review",
    credentialSecretName: "REVIEWS_CLAUDE_API_KEY",
  });
  const ctx2 = buildTraceContext({
    runId: 12345,
    runAttempt: 1,
    job: "agent-leg",
    lane: "code-review",
    credentialSecretName: "REVIEWS_CLAUDE_API_KEY",
  });
  assert.deepEqual(ctx1, ctx2);
  assert.match(ctx1.traceId, /^[0-9a-f]{32}$/u);
  assert.match(ctx1.spanId, /^[0-9a-f]{16}$/u);
  assert.equal(ctx1.traceparent, `00-${ctx1.traceId}-${ctx1.spanId}-01`);

  const attrs = buildFactorySpanAttributes({
    pipelineName: "factory-pr-pipeline",
    taskName: "code-review",
    runId: 12345,
    taskResult: "success",
    providerSystem: "anthropic",
    model: "claude-sonnet",
    inputTokens: 1200,
    outputTokens: 300,
    cacheReadTokens: 4000,
  });
  assert.equal(attrs["cicd.pipeline.name"], "factory-pr-pipeline");
  assert.equal(attrs["cicd.pipeline.task.run.result"], "success");
  assert.equal(attrs["gen_ai.system"], "anthropic");
  assert.equal(attrs["gen_ai.usage.input_tokens"], 1200);

  const span = buildOtlpSpanRecord({
    traceId: ctx1.traceId,
    spanId: ctx1.spanId,
    name: "factory.stage.code-review",
    startTimeUnixNano: "1700000000000000000",
    endTimeUnixNano: "1700000001000000000",
    status: "ok",
    attributes: attrs,
  });
  const recorded = /** @type {any} */ (span).resourceSpans[0].scopeSpans[0]
    .spans[0];
  assert.equal(recorded.traceId, ctx1.traceId);
});
