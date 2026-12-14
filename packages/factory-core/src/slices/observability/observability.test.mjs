import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  formatUnblockRoundMarker,
  parseUnblockRoundMarkers,
} from "../unblock/index.mjs";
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
  formatSeverityBadge,
  formatVerdictNdjson,
  isValidTraceparent,
  OtlpEndpointError,
  PR_VERDICT_COMMENT_MARKER,
  parseTraceparent,
  readJsonlRecords,
  renderFrontierOutput,
  renderKpiRollupMarkdown,
  renderPrVerdictComment,
  renderStageStepSummary,
  renderUnblockStickyComment,
  selectPerfBudgetEvents,
  UNBLOCK_STICKY_COMMENT_MARKER,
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

test("renderPrVerdictComment emits sticky marker, severity badges, and collapsible details", () => {
  assert.match(formatSeverityBadge("critical"), /CRITICAL/u);
  assert.match(formatSeverityBadge("high"), /HIGH/u);
  assert.match(formatSeverityBadge("medium"), /MEDIUM/u);
  assert.match(formatSeverityBadge("low"), /LOW/u);
  assert.match(formatSeverityBadge("info"), /INFO/u);

  const body = renderPrVerdictComment({
    outcome: "fail",
    headSha: SHA,
    codeVerdict: "changes-requested",
    codeFindingsCount: 1,
    securityVerdict: "fail",
    securityFindingsCount: 1,
    specStatus: "pass",
    verifyHold: false,
    coverageMode: "full",
    shardCount: 1,
    riskTier: "high",
    riskScore: 72,
    failureReasons: ["security-review failed on @owner mention"],
    holdReasons: [],
    findings: [
      {
        lane: "security-review",
        severity: "critical",
        path: "src/auth.mjs",
        line: 42,
        message: "Token leaked to @reviewer",
        action: "Use env secret",
      },
      {
        lane: "code-review",
        severity: "medium",
        path: "src/app.mjs",
        line: 10,
        message: "Missing guard",
      },
    ],
  });

  assert.ok(body.startsWith(PR_VERDICT_COMMENT_MARKER));
  assert.match(
    body,
    new RegExp(
      `<!-- factory-pr-pipeline-verdict:v1 sha=${SHA} outcome=fail code=changes-requested code_findings=1 code_provenance=none security=fail security_findings=1 security_provenance=none -->`,
      "u",
    ),
  );
  assert.match(body, /<details open>/u);
  assert.match(body, /<summary>Findings \(2\)<\/summary>/u);
  assert.match(body, /🔴 \*\*CRITICAL\*\*/u);
  assert.match(body, /🟡 \*\*MEDIUM\*\*/u);
  assert.match(body, /`src\/auth\.mjs:42`/u);
  assert.doesNotMatch(body, /@reviewer\b/u);
  assert.doesNotMatch(body, /@owner\b/u);
  assert.doesNotMatch(body, /—/u);
});

test("renderUnblockStickyComment preserves prior round markers and folds history into collapsible details", () => {
  const sha1 = "1".repeat(40);
  const sha2 = "2".repeat(40);
  const m1 = formatUnblockRoundMarker({ round: 1, headSha: sha1 });
  const m2 = formatUnblockRoundMarker({ round: 2, headSha: sha2 });

  const round1 = renderUnblockStickyComment({
    status: "unblocked",
    round: 1,
    maxRounds: 3,
    summary: "Fixed lint issue",
    verificationCommand: "npm test",
    pushed: true,
    newHeadSha: sha2,
    resolvedThreadCount: 2,
    marker: m1,
  });
  assert.ok(round1.startsWith(UNBLOCK_STICKY_COMMENT_MARKER));
  assert.match(round1, /Round 1\/3/u);
  assert.match(round1, /- \*\*Resolved threads:\*\* 2/u);
  assert.match(round1, /<details>/u);
  assert.doesNotMatch(round1, /—/u);

  const round2 = renderUnblockStickyComment({
    status: "needs-human",
    round: 2,
    maxRounds: 3,
    summary: "Remaining flaky test",
    escalationReason: "Requires architecture decision",
    marker: m2,
    previousBody: round1,
  });
  assert.ok(round2.startsWith(UNBLOCK_STICKY_COMMENT_MARKER));
  assert.match(round2, /Round 2\/3/u);
  assert.match(round2, /Unblock round history \(2 update\(s\)\)/u);
  assert.match(round2, /Fixed lint issue/u);
  assert.match(round2, /Remaining flaky test/u);

  const parsed = parseUnblockRoundMarkers([{ body: round2 }]);
  assert.equal(parsed.totalRounds, 2);
  assert.equal(parsed.highestRound, 2);
  assert.deepEqual(parsed.attemptedHeads, [sha1, sha2]);
  assert.equal(parsed.lastHeadSha, sha2);

  const escalated = renderUnblockStickyComment({
    status: "escalate-max-rounds",
    round: 3,
    maxRounds: 3,
    summary: "Budget exhausted",
    escalated: true,
    previousBody: round2,
  });
  assert.ok(escalated.startsWith(UNBLOCK_STICKY_COMMENT_MARKER));
  assert.match(escalated, /Escalated/u);
  assert.doesNotMatch(escalated, /—/u);
  assert.match(escalated, /- \*\*Escalated\*\* \(/u);
  assert.match(escalated, /Unblock round history \(3 update\(s\)\)/u);
  const parsedAfterEscalate = parseUnblockRoundMarkers([{ body: escalated }]);
  assert.equal(parsedAfterEscalate.totalRounds, 2);
  assert.deepEqual(parsedAfterEscalate.attemptedHeads, [sha1, sha2]);

  const hugeHistoryBody = [
    UNBLOCK_STICKY_COMMENT_MARKER,
    "<!-- factory-unblock-history:start -->",
    ...Array.from(
      { length: 200 },
      (_, i) => `- **Round ${i + 1}/200**: ${"x".repeat(400)}`,
    ),
    "<!-- factory-unblock-history:end -->",
    m1,
  ].join("\n");
  const truncated = renderUnblockStickyComment({
    status: "unblocked",
    round: 2,
    maxRounds: 3,
    summary: "Truncated history test",
    marker: m2,
    previousBody: hugeHistoryBody,
  });
  assert.ok(truncated.length <= 60000);
  const parsedTruncated = parseUnblockRoundMarkers([{ body: truncated }]);
  assert.equal(parsedTruncated.totalRounds, 2);
  assert.deepEqual(parsedTruncated.attemptedHeads, [sha1, sha2]);

  const pf1 = `<!-- factory-unblock-push-failures: 1 head=${sha1} -->`;
  const pf2 = `<!-- factory-unblock-push-failures: 2 head=${sha1} -->`;
  const firstPushFail = renderUnblockStickyComment({
    status: "push-failed",
    round: 1,
    maxRounds: 3,
    summary: "First push failure",
    pushFailureMarker: pf1,
  });
  assert.ok(firstPushFail.includes(pf1));
  const secondPushFail = renderUnblockStickyComment({
    status: "needs-human",
    round: 1,
    maxRounds: 3,
    summary: "Second push failure escalated",
    marker: m1,
    pushFailureMarker: pf2,
    previousBody: firstPushFail,
  });
  assert.ok(secondPushFail.includes(m1));
  assert.ok(secondPushFail.includes(pf2));
  assert.equal(secondPushFail.includes(pf1), false);
});

test("selectPerfBudgetEvents and computeKpiRollup deduplicate OTel checks outcomes against workflow runs without dropping distinct lanes", () => {
  const events = [
    {
      kind: "lane-outcome",
      lane: "checks",
      stage: "checks",
      outcome: "success",
      runId: "9001",
      durationMs: 420_000,
    },
    {
      kind: "perf-check",
      repository: "acme/app",
      workflow: "pr-require-checks",
      name: "PR Require Checks",
      url: "https://github.com/acme/app/actions/runs/9001",
      runId: 9001,
      durationMs: 420_000,
    },
    {
      kind: "perf-check",
      workflow: "pr-require-checks",
      runId: 9001,
      durationMs: 420_000,
    },
    {
      kind: "lane-outcome",
      lane: "code-review",
      stage: "pr-pipeline",
      outcome: "success",
      repository: "acme/app",
      runId: 5001,
      durationMs: 45_000,
    },
    {
      kind: "lane-outcome",
      lane: "security-review",
      stage: "pr-pipeline",
      outcome: "success",
      repository: "acme/app",
      runId: 5001,
      durationMs: 60_000,
    },
  ];

  const selected = selectPerfBudgetEvents(events);
  assert.equal(selected.length, 3);
  assert.equal(selected[0]?.kind, "perf-check");
  assert.equal(selected[0]?.repository, "acme/app");
  assert.equal(selected[1]?.lane, "code-review");
  assert.equal(selected[2]?.lane, "security-review");

  const rollup = computeKpiRollup(events, {
    perfBudgetMs: 300_000,
    generatedAt: "2026-12-09T12:00:00Z",
  });
  assert.equal(rollup.perfBudget.checksCount, 3);
  assert.equal(rollup.perfBudget.budgetBreaches, 1);
  assert.equal(rollup.perfBudget.maxDurationMs, 420_000);

  const duplicateLaneEvents = [
    {
      kind: "lane-outcome",
      lane: "checks",
      stage: "checks",
      outcome: "success",
      repository: "unknown",
      runId: 9901,
      durationMs: 480_000,
    },
    {
      kind: "lane-outcome",
      lane: "checks",
      stage: "checks",
      outcome: "success",
      repository: "acme/app",
      url: "https://github.com/acme/app/actions/runs/9901",
      runId: "9901",
      durationMs: 95_000,
    },
    {
      kind: "lane-outcome",
      lane: "code-review",
      stage: "pr-pipeline",
      outcome: "success",
      repository: "acme/app",
      runId: 9902,
      durationMs: 40_000,
    },
    {
      kind: "lane-outcome",
      lane: "security-review",
      stage: "pr-pipeline",
      outcome: "success",
      repository: "acme/app",
      runId: 9902,
      durationMs: 55_000,
    },
  ];
  const dedupedLanes = selectPerfBudgetEvents(duplicateLaneEvents);
  assert.equal(dedupedLanes.length, 3);
  assert.equal(dedupedLanes[0]?.repository, "acme/app");
  assert.equal(dedupedLanes[0]?.durationMs, 95_000);
  const dedupedRollup = computeKpiRollup(duplicateLaneEvents, {
    perfBudgetMs: 300_000,
    generatedAt: "2026-12-09T12:00:00Z",
  });
  assert.equal(dedupedRollup.perfBudget.checksCount, 3);
  assert.equal(dedupedRollup.perfBudget.budgetBreaches, 0);
});

test("selectPerfBudgetEvents preserves distinct matrix shard and fallback lane-outcome executions while deduplicating identical spans", () => {
  const shardedEvents = [
    {
      kind: "lane-outcome",
      lane: "code-review",
      stage: "agent-leg",
      outcome: "success",
      repository: "acme/app",
      runId: 7701,
      runAttempt: 1,
      spanId: "1111111111111111",
      durationMs: 1_000,
    },
    {
      kind: "lane-outcome",
      lane: "code-review",
      stage: "agent-leg",
      outcome: "success",
      repository: "unknown",
      runId: 7701,
      runAttempt: 1,
      spanId: "2222222222222222",
      durationMs: 600_000,
    },
    {
      kind: "lane-outcome",
      lane: "code-review",
      stage: "agent-leg",
      outcome: "success",
      repository: "acme/app",
      url: "https://github.com/acme/app/actions/runs/7701",
      runId: 7701,
      runAttempt: 1,
      spanId: "2222222222222222",
      durationMs: 600_000,
    },
  ];

  const selected = selectPerfBudgetEvents(shardedEvents);
  assert.equal(selected.length, 2);
  assert.deepEqual(
    selected.map((ev) => [ev.spanId, ev.repository, ev.durationMs]),
    [
      ["1111111111111111", "acme/app", 1_000],
      ["2222222222222222", "acme/app", 600_000],
    ],
  );

  const rollup = computeKpiRollup(shardedEvents, {
    perfBudgetMs: 300_000,
    generatedAt: "2026-12-09T12:00:00Z",
  });
  assert.equal(rollup.perfBudget.checksCount, 2);
  assert.equal(rollup.perfBudget.budgetBreaches, 1);
  assert.equal(rollup.perfBudget.maxDurationMs, 600_000);

  const fallbackAndShardEvents = [
    {
      kind: "lane-outcome",
      lane: "security-review",
      stage: "agent-leg",
      outcome: "failure",
      repository: "acme/app",
      runId: 7702,
      shard: "01",
      leg: "s01-api-key",
      credentialKind: "api-key",
      attempt: 1,
      durationMs: 2_000,
    },
    {
      kind: "lane-outcome",
      lane: "security-review",
      stage: "agent-leg",
      outcome: "success",
      repository: "acme/app",
      runId: 7702,
      shard: "01",
      leg: "s01-subscription",
      credentialKind: "subscription",
      attempt: 1,
      durationMs: 420_000,
    },
    {
      kind: "lane-outcome",
      lane: "security-review",
      stage: "agent-leg",
      outcome: "success",
      repository: "acme/app",
      runId: 7702,
      shard: "02",
      leg: "s02-subscription",
      credentialKind: "subscription",
      attempt: 1,
      durationMs: 15_000,
    },
    {
      kind: "lane-outcome",
      lane: "security-review",
      stage: "agent-leg",
      outcome: "success",
      repository: "acme/app",
      runId: 7702,
      shard: "02",
      leg: "s02-subscription",
      credentialKind: "subscription",
      attempt: 2,
      durationMs: 25_000,
    },
    {
      kind: "lane-outcome",
      lane: "security-review",
      stage: "agent-leg",
      outcome: "success",
      repository: "unknown",
      runId: 7702,
      shard: "02",
      leg: "s02-subscription",
      credentialKind: "subscription",
      attempt: 2,
      durationMs: 25_000,
    },
  ];
  const selectedFallbacks = selectPerfBudgetEvents(fallbackAndShardEvents);
  assert.equal(selectedFallbacks.length, 4);
  const fallbackRollup = computeKpiRollup(fallbackAndShardEvents, {
    perfBudgetMs: 300_000,
    generatedAt: "2026-12-09T12:00:00Z",
  });
  assert.equal(fallbackRollup.perfBudget.checksCount, 4);
  assert.equal(fallbackRollup.perfBudget.budgetBreaches, 1);
  assert.equal(fallbackRollup.perfBudget.maxDurationMs, 420_000);

  const objectCredEvents = [
    {
      kind: "lane-outcome",
      lane: "code-review",
      stage: "agent-leg",
      outcome: "failure",
      repository: "acme/app",
      runId: 7703,
      credential: { kind: "api-key", secret: "REVIEWS_CLAUDE_API_KEY" },
      durationMs: 3_000,
    },
    {
      kind: "lane-outcome",
      lane: "code-review",
      stage: "agent-leg",
      outcome: "success",
      repository: "acme/app",
      runId: 7703,
      credential: { kind: "oauth-token", secret: "CLAUDE_CODE_OAUTH_TOKEN" },
      durationMs: 350_000,
    },
    {
      kind: "lane-outcome",
      lane: "code-review",
      stage: "agent-leg",
      outcome: "success",
      repository: "unknown",
      runId: 7703,
      credential: { kind: "oauth-token", secret: "CLAUDE_CODE_OAUTH_TOKEN" },
      durationMs: 350_000,
    },
  ];
  const selectedObjCred = selectPerfBudgetEvents(objectCredEvents);
  assert.equal(selectedObjCred.length, 2);
  assert.equal(selectedObjCred[0]?.durationMs, 3_000);
  assert.equal(selectedObjCred[1]?.repository, "acme/app");
  assert.equal(selectedObjCred[1]?.durationMs, 350_000);

  const zeroAndMissingDurationDuplicates = [
    {
      kind: "lane-outcome",
      lane: "code-review",
      stage: "agent-leg",
      outcome: "success",
      repository: "acme/app",
      url: "https://github.com/acme/app/actions/runs/7704",
      runId: 7704,
      spanId: "3333333333333333",
      durationMs: 0,
    },
    {
      kind: "lane-outcome",
      lane: "code-review",
      stage: "agent-leg",
      outcome: "success",
      repository: "acme/app",
      runId: 7704,
      spanId: "3333333333333333",
      durationMs: 600_000,
    },
    {
      kind: "lane-outcome",
      lane: "code-review",
      stage: "agent-leg",
      outcome: "success",
      repository: "acme/app",
      url: "https://github.com/acme/app/actions/runs/7704",
      runId: 7704,
      spanId: "4444444444444444",
    },
    {
      kind: "lane-outcome",
      lane: "code-review",
      stage: "agent-leg",
      outcome: "success",
      repository: "unknown",
      runId: 7704,
      spanId: "4444444444444444",
      durationMs: 450_000,
    },
  ];
  const durationWinnerRollup = computeKpiRollup(
    zeroAndMissingDurationDuplicates,
    {
      perfBudgetMs: 300_000,
      generatedAt: "2026-12-09T12:00:00Z",
    },
  );
  assert.equal(durationWinnerRollup.perfBudget.checksCount, 2);
  assert.equal(durationWinnerRollup.perfBudget.budgetBreaches, 2);
  assert.equal(durationWinnerRollup.perfBudget.maxDurationMs, 600_000);

  const emptyPrimaryAliasShards = [
    {
      kind: "lane-outcome",
      lane: "code-review",
      stage: "agent-leg",
      outcome: "success",
      repository: "acme/app",
      runId: 7705,
      spanId: "",
      span_id: "5555555555555551",
      shard: " ",
      shard_id: "01",
      durationMs: 1_000,
    },
    {
      kind: "lane-outcome",
      lane: "code-review",
      stage: "agent-leg",
      outcome: "success",
      repository: "acme/app",
      runId: 7705,
      spanId: "",
      span_id: "5555555555555552",
      shard: "",
      shard_id: "02",
      durationMs: 600_000,
    },
  ];
  const aliasRollup = computeKpiRollup(emptyPrimaryAliasShards, {
    perfBudgetMs: 300_000,
    generatedAt: "2026-12-09T12:00:00Z",
  });
  assert.equal(aliasRollup.perfBudget.checksCount, 2);
  assert.equal(aliasRollup.perfBudget.budgetBreaches, 1);
});

test("renderPrVerdictComment escapes emphasis and shows at most 20 reasons per list", () => {
  const body = renderPrVerdictComment({
    outcome: "fail",
    headSha: SHA,
    codeVerdict: "changes-requested",
    codeFindingsCount: 1,
    securityVerdict: "pass",
    securityFindingsCount: 0,
    failureReasons: Array.from({ length: 25 }, (_, i) => `**r${i}** _x_`),
    findings: [{ message: "**bold** _it_", action: "__a__" }],
  });
  assert.match(body, /<summary>❌ Failure reasons \(25\)<\/summary>/u);
  assert.match(body, /^- \\\*\\\*r19\\\*\\\* \\_x\\_$/mu);
  assert.ok(!body.includes("r20"));
  assert.match(body, /^- \(cut\) 5 more not shown\.$/mu);
  assert.ok(body.includes(String.raw`\*\*bold\*\* \_it\_; *Fix:* \_\_a\_\_`));
});

test("renderPrVerdictComment marks omitted findings, bounds the body, and neutralizes markers in finding text", () => {
  const base = {
    outcome: "fail",
    headSha: SHA,
    codeVerdict: "changes-requested",
    codeFindingsCount: 28,
    securityVerdict: "pass",
    securityFindingsCount: 0,
  };
  const marker = formatUnblockRoundMarker({ round: 3, headSha: SHA });
  const markup = "![x](https://example.com/p) <img src=x>";
  const body = renderPrVerdictComment({
    ...base,
    failureReasons: [markup],
    holdReasons: [markup],
    degradedReasons: [markup],
    findings: Array.from({ length: 25 }, () => ({
      message: `${marker} ${markup} ${"m".repeat(400)}`,
      action: markup,
    })),
  });
  assert.match(body, /<summary>Findings \(25 of 28\)<\/summary>/u);
  assert.match(body, /^- \(cut\) 3 more finding\(s\) not shown\.$/mu);
  assert.ok(body.endsWith("</details>\n"));
  assert.equal(parseUnblockRoundMarkers([{ body }]).totalRounds, 0);

  assert.ok(!body.includes("![x"));
  assert.ok(!body.includes("<img"));
  assert.equal(body.split("!&#91;x](https").length - 1, 53);

  for (const pad of ["", "x"]) {
    const oversized = renderPrVerdictComment({
      ...base,
      failureReasons: [`${pad}${"\u{1F600}".repeat(40_000)}`],
    });
    assert.ok(oversized.length <= 60_001);
    assert.ok(oversized.endsWith("\n\n(cut)\n"));
    assert.ok(oversized.isWellFormed());
  }
});
