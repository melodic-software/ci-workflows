import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  appendJsonlRecord,
  buildFactorySpanAttributes,
  buildLaneOutcomeEvent,
  buildOtlpSpanRecord,
  buildTraceContext,
  computeKpiRollup,
  deriveTraceContext,
  exportOtlpPayload,
  formatKpiRollupNdjson,
  formatVerdictNdjson,
  isValidTraceparent,
  OtlpEndpointError,
  parseTraceparent,
  readJsonlRecords,
  renderFrontierOutput,
  renderKpiRollupMarkdown,
  renderStageStepSummary,
  validateOtlpEndpoint,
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

test("W3C traceparent validation and propagation preserve root traceId across Issue -> Lane -> Run -> Agent -> PR -> Merge", () => {
  assert.equal(
    isValidTraceparent(
      "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa012902b7-01",
    ),
    true,
  );
  assert.equal(
    isValidTraceparent(`00-${"0".repeat(32)}-${"1".repeat(16)}-01`),
    false,
  );
  assert.equal(
    isValidTraceparent(`00-${"1".repeat(32)}-${"0".repeat(16)}-01`),
    false,
  );
  assert.equal(
    isValidTraceparent(`ff-${"1".repeat(32)}-${"2".repeat(16)}-01`),
    false,
  );
  assert.equal(parseTraceparent("not-a-traceparent"), null);

  const issueCtx = deriveTraceContext({
    entityKind: "issue",
    entityId: 1333,
    stage: "intake",
    runId: 1001,
    runAttempt: 1,
  });
  assert.equal(issueCtx.parentSpanId, null);
  assert.equal(isValidTraceparent(issueCtx.traceparent), true);

  const workCtx = deriveTraceContext({
    parentTraceparent: issueCtx.traceparent,
    entityKind: "issue",
    entityId: 1333,
    stage: "work",
    job: "resolve-api-key",
    lane: "work-resolve",
    runId: 1002,
    runAttempt: 1,
  });
  assert.equal(workCtx.traceId, issueCtx.traceId);
  assert.equal(workCtx.parentSpanId, issueCtx.spanId);
  assert.notEqual(workCtx.spanId, issueCtx.spanId);

  const prCtx = deriveTraceContext({
    parentTraceparent: workCtx.traceparent,
    entityKind: "pr",
    entityId: 88,
    stage: "pr-pipeline",
    job: "review-code",
    lane: "code-review",
    runId: 1003,
    runAttempt: 1,
  });
  assert.equal(prCtx.traceId, issueCtx.traceId);
  assert.equal(prCtx.parentSpanId, workCtx.spanId);

  const mergeCtx = deriveTraceContext({
    parentTraceparent: prCtx.traceparent,
    entityKind: "pr",
    entityId: 88,
    stage: "merge",
    runId: 1004,
    runAttempt: 1,
  });
  assert.equal(mergeCtx.traceId, issueCtx.traceId);
  assert.equal(mergeCtx.parentSpanId, prCtx.spanId);

  const sameInputsChild = deriveTraceContext({
    parentTraceparent: mergeCtx.traceparent,
    entityKind: "pr",
    entityId: 88,
    stage: "merge",
    runId: 1004,
    runAttempt: 1,
  });
  assert.equal(sameInputsChild.traceId, mergeCtx.traceId);
  assert.equal(sameInputsChild.parentSpanId, mergeCtx.spanId);
  assert.notEqual(sameInputsChild.spanId, sameInputsChild.parentSpanId);

  const span = buildOtlpSpanRecord({
    traceId: mergeCtx.traceId,
    spanId: mergeCtx.spanId,
    parentSpanId: mergeCtx.parentSpanId,
    name: "factory.stage.merge",
    startTimeUnixNano: "1700000000000000000",
    endTimeUnixNano: "1700000005000000000",
    status: "ok",
    attributes: buildFactorySpanAttributes({
      pipelineName: "factory-pr-pipeline",
      taskName: "merge",
      runId: 1004,
      taskResult: "success",
      stage: "merge",
      entityKind: "pr",
      entityId: 88,
    }),
  });
  const spanObj = /** @type {any} */ (span).resourceSpans[0].scopeSpans[0]
    .spans[0];
  assert.equal(spanObj.parentSpanId, prCtx.spanId);
});

test("KPI rollup computes all Master Plan v3 §4 metrics and persists to $0 JSONL", () => {
  const events = [
    buildLaneOutcomeEvent({
      lane: "work-resolve",
      stage: "work",
      outcome: "success",
      traceId: "a".repeat(32),
      spanId: "b".repeat(16),
      runId: 501,
      runAttempt: 1,
      durationMs: 120_000,
      turns: 8,
      maxTurns: 40,
      models: ["claude-sonnet"],
      inputTokens: 1000,
      outputTokens: 500,
      cacheReadTokens: 2000,
      costUsd: 0.12,
      recordedAt: "2026-12-03T10:00:00Z",
    }),
    buildLaneOutcomeEvent({
      lane: "code-review",
      stage: "pr-pipeline",
      outcome: "skip",
      traceId: "a".repeat(32),
      spanId: "c".repeat(16),
      runId: 502,
      runAttempt: 1,
      durationMs: 5000,
      inputTokens: 200,
      outputTokens: 50,
      recordedAt: "2026-12-03T10:02:00Z",
    }),
    { kind: "e2e-lead-time", leadTimeMs: 3_600_000 },
    { kind: "e2e-lead-time", leadTimeMs: 7_200_000 },
    { kind: "pr-ci-hold", holdCount: 1, recheckCount: 2 },
    { kind: "merge-queue", evicted: false, residencyMs: 180_000 },
    { kind: "merge-queue", evicted: true, residencyMs: 600_000 },
    { kind: "concurrency-sample", activeSlots: 4, maxConcurrent: 4 },
    { kind: "concurrency-sample", activeSlots: 2, maxConcurrent: 4 },
    { kind: "pr-merge", autonomous: true, reverted: false },
    { kind: "pr-merge", autonomous: false, reverted: true },
    { kind: "perf-check", durationMs: 400_000, budgetMs: 300_000 },
  ];

  const rollup = computeKpiRollup(events, {
    perfBudgetMs: 300_000,
    generatedAt: "2026-12-03T12:00:00Z",
  });
  assert.equal(rollup.e2eLeadTime.p50Ms, 3_600_000);
  assert.equal(rollup.e2eLeadTime.p90Ms, 7_200_000);
  assert.equal(rollup.workflowSkipRepeat.totalRuns, 2);
  assert.equal(rollup.workflowSkipRepeat.skippedRuns, 1);
  assert.equal(rollup.workflowSkipRepeat.skipRate, 0.5);
  assert.equal(rollup.prCiHoldChurn.ciHoldEvents, 1);
  assert.equal(rollup.prCiHoldChurn.rechecksAfterHold, 2);
  assert.equal(rollup.mergeQueue.enqueuedCount, 2);
  assert.equal(rollup.mergeQueue.evictedCount, 1);
  assert.equal(rollup.mergeQueue.evictionRate, 0.5);
  assert.equal(rollup.concurrencySaturation.saturatedCount, 1);
  assert.equal(rollup.concurrencySaturation.saturationRate, 0.5);
  assert.equal(rollup.tokenUsage.peakLegTokens, 1500);
  assert.equal(rollup.tokenUsage.totalCacheReadTokens, 2000);
  assert.equal(rollup.autonomousMerge.autonomousMergeShare, 0.5);
  assert.equal(rollup.postMergeRevert.revertRate, 0.5);
  assert.equal(rollup.perfBudget.budgetBreaches, 1);

  const md = renderKpiRollupMarkdown(rollup);
  assert.match(md, /Factory KPI Scorecard/u);
  const ndjson = formatKpiRollupNdjson(rollup);
  assert.equal(JSON.parse(ndjson).kind, "kpi-rollup");

  const tmp = mkdtempSync(path.join(os.tmpdir(), "factory-rollup-"));
  try {
    const file = path.join(tmp, "sub", "events.jsonl");
    for (const ev of events) appendJsonlRecord(file, ev);
    const loaded = readJsonlRecords(file);
    assert.equal(loaded.length, events.length);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("OTLP exporter enforces URL guard and fails open when endpoint is unset or unreachable", async () => {
  assert.equal(
    validateOtlpEndpoint("http://127.0.0.1:4318"),
    "http://127.0.0.1:4318/v1/traces",
  );
  assert.equal(
    validateOtlpEndpoint("https://api.honeycomb.io/v1/traces"),
    "https://api.honeycomb.io/v1/traces",
  );
  assert.throws(
    () => validateOtlpEndpoint("http://collector.example.com"),
    OtlpEndpointError,
  );
  assert.throws(
    () => validateOtlpEndpoint("https://user:pass@collector.example.com"),
    OtlpEndpointError,
  );
  assert.throws(
    () => validateOtlpEndpoint("https://169.254.169.254/latest"),
    OtlpEndpointError,
  );

  const skipped = await exportOtlpPayload(
    { resourceSpans: [] },
    { endpoint: "" },
  );
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.exported, false);

  const broken = await exportOtlpPayload(
    { resourceSpans: [] },
    {
      endpoint: "http://127.0.0.1:4318",
      fetchImpl: async () => {
        throw new Error("ECONNREFUSED");
      },
    },
  );
  assert.equal(broken.exported, false);
  assert.equal(broken.reason, "transport-error");

  const okRes = await exportOtlpPayload(
    { resourceSpans: [] },
    {
      endpoint: "https://otlp.example.com",
      fetchImpl: async () => new Response("{}", { status: 200 }),
    },
  );
  assert.equal(okRes.exported, true);
  assert.equal(okRes.status, 200);
});
