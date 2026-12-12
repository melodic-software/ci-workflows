import assert from "node:assert/strict";
import { test } from "node:test";

import {
  buildFactorySpanAttributes,
  buildLaneOutcomeEvent,
  computeKpiRollup,
} from "./index.mjs";

test("buildLaneOutcomeEvent and buildFactorySpanAttributes include cacheCreation, credential name, stopReason, and fallbackReason while rejecting raw secrets", () => {
  const richEvent = buildLaneOutcomeEvent({
    lane: "work-resolve",
    stage: "agent-leg",
    legId: "subscription",
    outcome: "success",
    credential: "WORK_CLAUDE_CODE_OAUTH_TOKEN",
    stopReason: "end_turn",
    fallbackReason: "credit-stop",
    traceId: "a".repeat(32),
    spanId: "b".repeat(16),
    runId: 9101,
    runAttempt: 1,
    models: ["claude-sonnet-4-6"],
    inputTokens: 4000,
    outputTokens: 900,
    cacheReadTokens: 12000,
    cacheCreationTokens: 1500,
    costUsd: 0.21,
    recordedAt: "2026-12-10T10:00:00Z",
  });

  assert.equal(richEvent.credential, "WORK_CLAUDE_CODE_OAUTH_TOKEN");
  assert.equal(richEvent.stopReason, "end_turn");
  assert.equal(richEvent.fallbackReason, "credit-stop");
  assert.deepEqual(richEvent.usage, {
    input: 4000,
    output: 900,
    cacheRead: 12000,
    cacheCreation: 1500,
  });

  const fakeAnthropicKey = ["sk", "ant", "api03", "never-emit"].join("-");
  const redactedEvent = buildLaneOutcomeEvent({
    lane: "work-resolve",
    stage: "agent-leg",
    outcome: "success",
    credential: fakeAnthropicKey,
    stopReason: "invalid stop reason with spaces",
    fallbackReason: "not valid!",
    traceId: "a".repeat(32),
    spanId: "c".repeat(16),
    runId: 9102,
    inputTokens: 100,
    outputTokens: 50,
    cacheReadTokens: 0,
    recordedAt: "2026-12-10T10:01:00Z",
  });
  assert.equal("credential" in redactedEvent, false);
  assert.equal("stopReason" in redactedEvent, false);
  assert.equal("fallbackReason" in redactedEvent, false);
  assert.deepEqual(redactedEvent.usage, {
    input: 100,
    output: 50,
    cacheRead: 0,
  });

  const attrs = buildFactorySpanAttributes({
    pipelineName: "agent-leg",
    taskName: "work-resolve",
    runId: 9101,
    taskResult: "success",
    stage: "agent-leg",
    model: "claude-sonnet-4-6",
    credential: "WORK_CLAUDE_CODE_OAUTH_TOKEN",
    stopReason: "end_turn",
    fallbackReason: "credit-stop",
    inputTokens: 4000,
    outputTokens: 900,
    cacheReadTokens: 12000,
    cacheCreationTokens: 1500,
  });
  assert.equal(
    attrs["factory.credential.name"],
    "WORK_CLAUDE_CODE_OAUTH_TOKEN",
  );
  assert.equal(attrs["gen_ai.response.finish_reason"], "end_turn");
  assert.equal(attrs["factory.fallback.reason"], "credit-stop");
  assert.equal(attrs["gen_ai.usage.cache_creation.input_tokens"], 1500);

  const fakeGitHubToken = `${"gh"}${"p_"}${"a".repeat(36)}`;
  const leakedAttrs = buildFactorySpanAttributes({
    pipelineName: "agent-leg",
    taskName: "work-resolve",
    runId: 9102,
    taskResult: "success",
    credential: fakeGitHubToken,
  });
  assert.equal("factory.credential.name" in leakedAttrs, false);
});

test("computeKpiRollup avoids repeatRuns inflation across shards, fallback legs, eval passes, and leg+stage pairs while counting true repeats", () => {
  const events = [
    buildLaneOutcomeEvent({
      lane: "code-review",
      stage: "agent-leg",
      legId: "s1-api-key",
      outcome: "success",
      traceId: "1".repeat(32),
      spanId: "1".repeat(16),
      runId: 5001,
      inputTokens: 1000,
      outputTokens: 200,
      cacheReadTokens: 5000,
      cacheCreationTokens: 300,
      costUsd: 0.05,
      recordedAt: "2026-12-10T10:00:00Z",
    }),
    buildLaneOutcomeEvent({
      lane: "code-review",
      stage: "agent-leg",
      legId: "s2-api-key",
      outcome: "success",
      traceId: "1".repeat(32),
      spanId: "2".repeat(16),
      runId: 5001,
      inputTokens: 1500,
      outputTokens: 300,
      cacheReadTokens: 6000,
      cacheCreationTokens: 400,
      costUsd: 0.07,
      recordedAt: "2026-12-10T10:01:00Z",
    }),
    buildLaneOutcomeEvent({
      lane: "pr-pipeline",
      stage: "pr-pipeline",
      outcome: "success",
      traceId: "1".repeat(32),
      spanId: "3".repeat(16),
      runId: 5001,
      recordedAt: "2026-12-10T10:02:00Z",
    }),
    buildLaneOutcomeEvent({
      lane: "work-resolve",
      stage: "agent-leg",
      legId: "api-key",
      outcome: "failure",
      failureClass: "credit-stop",
      handoff: true,
      handoffReason: "credit-stop",
      traceId: "2".repeat(32),
      spanId: "4".repeat(16),
      runId: 5002,
      inputTokens: 200,
      outputTokens: 50,
      cacheReadTokens: 0,
      cacheCreationTokens: 100,
      costUsd: 0.01,
      recordedAt: "2026-12-10T10:03:00Z",
    }),
    buildLaneOutcomeEvent({
      lane: "work-resolve",
      stage: "agent-leg",
      legId: "subscription",
      outcome: "success",
      fallbackReason: "credit-stop",
      traceId: "2".repeat(32),
      spanId: "5".repeat(16),
      runId: 5002,
      inputTokens: 4000,
      outputTokens: 800,
      cacheReadTokens: 9000,
      cacheCreationTokens: 600,
      costUsd: 0.25,
      recordedAt: "2026-12-10T10:04:00Z",
    }),
    buildLaneOutcomeEvent({
      lane: "work-resolve",
      stage: "work",
      outcome: "success",
      traceId: "2".repeat(32),
      spanId: "6".repeat(16),
      runId: 5002,
      recordedAt: "2026-12-10T10:05:00Z",
    }),
    buildLaneOutcomeEvent({
      lane: "eval-ablation",
      stage: "evals",
      legId: "baseline",
      outcome: "success",
      traceId: "3".repeat(32),
      spanId: "7".repeat(16),
      runId: 5003,
      costUsd: 0.1,
      recordedAt: "2026-12-10T10:06:00Z",
    }),
    buildLaneOutcomeEvent({
      lane: "eval-ablation",
      stage: "evals",
      legId: "treatment",
      outcome: "success",
      traceId: "3".repeat(32),
      spanId: "8".repeat(16),
      runId: 5003,
      costUsd: 0.12,
      recordedAt: "2026-12-10T10:07:00Z",
    }),
  ];

  const cleanRollup = computeKpiRollup(events, {
    generatedAt: "2026-12-10T11:00:00Z",
  });
  assert.equal(cleanRollup.workflowSkipRepeat.totalRuns, 3);
  assert.equal(cleanRollup.workflowSkipRepeat.repeatRuns, 0);
  assert.equal(cleanRollup.workflowSkipRepeat.repeatRate, 0);
  assert.equal(cleanRollup.tokenUsage.totalCacheCreationTokens, 1400);
  assert.equal(cleanRollup.tokenUsage.totalCostUsd, 0.6);

  const withRepeats = [
    ...events,
    buildLaneOutcomeEvent({
      lane: "work-resolve",
      stage: "agent-leg",
      legId: "subscription",
      outcome: "success",
      traceId: "2".repeat(32),
      spanId: "9".repeat(16),
      runId: 5002,
      recordedAt: "2026-12-10T10:08:00Z",
    }),
    {
      kind: "workflow-run",
      lane: "factory-work",
      stage: "work",
      runId: 5004,
      outcome: "success",
      repeated: true,
    },
  ];
  const repeatRollup = computeKpiRollup(withRepeats, {
    generatedAt: "2026-12-10T11:00:00Z",
  });
  assert.equal(repeatRollup.workflowSkipRepeat.totalRuns, 4);
  assert.equal(repeatRollup.workflowSkipRepeat.repeatRuns, 2);
  assert.equal(repeatRollup.workflowSkipRepeat.repeatRate, 0.5);

  const rerunThreeShardEvents = [1, 2].flatMap((attempt) =>
    ["s1-api-key", "s2-api-key", "s3-api-key"].map((legId, idx) =>
      buildLaneOutcomeEvent({
        lane: "code-review",
        stage: "agent-leg",
        legId,
        outcome: "success",
        traceId: "4".repeat(32),
        spanId: `${attempt}${idx}`.padEnd(16, "0"),
        runId: 7777,
        runAttempt: attempt,
        recordedAt: `2026-12-10T10:1${attempt}:0${idx}Z`,
      }),
    ),
  );
  const rerunRollup = computeKpiRollup(rerunThreeShardEvents, {
    generatedAt: "2026-12-10T11:00:00Z",
  });
  assert.equal(rerunRollup.workflowSkipRepeat.totalRuns, 1);
  assert.equal(rerunRollup.workflowSkipRepeat.repeatRuns, 1);
  assert.equal(rerunRollup.workflowSkipRepeat.repeatRate, 1);
});

test("computeKpiRollup computes spendByCategory, spendByLane, spendByCredential, spendByModel, and wasteSummary", () => {
  const events = [
    buildLaneOutcomeEvent({
      lane: "work-resolve",
      stage: "agent-leg",
      legId: "api-key",
      outcome: "failure",
      failureClass: "credit-stop",
      handoff: true,
      handoffReason: "credit-stop",
      credential: "WORK_CLAUDE_API_KEY",
      models: ["claude-opus-4-6"],
      traceId: "a".repeat(32),
      spanId: "1".repeat(16),
      runId: 6001,
      inputTokens: 500,
      outputTokens: 100,
      cacheReadTokens: 1000,
      cacheCreationTokens: 200,
      costUsd: 0.04,
      recordedAt: "2026-12-10T10:00:00Z",
    }),
    buildLaneOutcomeEvent({
      lane: "work-resolve",
      stage: "agent-leg",
      legId: "subscription",
      outcome: "failure",
      failureClass: "max-turns",
      stopReason: "error_max_turns",
      fallbackReason: "credit-stop",
      credential: "WORK_CLAUDE_CODE_OAUTH_TOKEN",
      models: ["claude-opus-4-6", "claude-sonnet-4-6"],
      traceId: "a".repeat(32),
      spanId: "2".repeat(16),
      runId: 6001,
      inputTokens: 3000,
      outputTokens: 900,
      cacheReadTokens: 8000,
      cacheCreationTokens: 700,
      costUsd: 0.4,
      recordedAt: "2026-12-10T10:05:00Z",
    }),
    {
      kind: "lane-outcome",
      lane: "eval-prompt-suite",
      stage: "evals",
      legId: "pass-1",
      outcome: "success",
      credential: { secret: "EVALS_CLAUDE_API_KEY", kind: "api-key" },
      models: ["claude-sonnet-4-6"],
      runId: 6002,
      usage: { input: 2000, output: 500, cacheRead: 3000, cacheCreation: 400 },
      costUsd: 0.15,
      recordedAt: "2026-12-10T10:10:00Z",
    },
    buildLaneOutcomeEvent({
      lane: "maintenance-sync-standards",
      stage: "maintenance",
      outcome: "success",
      credential: "MAINT_CLAUDE_CODE_OAUTH_TOKEN",
      models: ["claude-sonnet-4-6"],
      traceId: "c".repeat(32),
      spanId: "3".repeat(16),
      runId: 6003,
      inputTokens: 1000,
      outputTokens: 200,
      cacheReadTokens: 500,
      cacheCreationTokens: 100,
      costUsd: 0.05,
      recordedAt: "2026-12-10T10:15:00Z",
    }),
  ];

  const rollup = computeKpiRollup(events, {
    generatedAt: "2026-12-10T11:00:00Z",
  });

  assert.equal(rollup.tokenUsage.totalCacheCreationTokens, 1400);
  assert.equal(rollup.tokenUsage.totalCostUsd, 0.64);

  assert.deepEqual(rollup.spendByCategory, {
    factory: {
      costUsd: 0.44,
      runs: 1,
      inputTokens: 3500,
      outputTokens: 1000,
      cacheReadTokens: 9000,
      cacheCreationTokens: 900,
    },
    evals: {
      costUsd: 0.15,
      runs: 1,
      inputTokens: 2000,
      outputTokens: 500,
      cacheReadTokens: 3000,
      cacheCreationTokens: 400,
    },
    maintenance: {
      costUsd: 0.05,
      runs: 1,
      inputTokens: 1000,
      outputTokens: 200,
      cacheReadTokens: 500,
      cacheCreationTokens: 100,
    },
  });

  assert.deepEqual(rollup.spendByLane, [
    {
      lane: "work-resolve",
      category: "factory",
      costUsd: 0.44,
      runs: 1,
      failedRuns: 2,
      maxTurnsCount: 1,
      inputTokens: 3500,
      outputTokens: 1000,
      cacheReadTokens: 9000,
      cacheCreationTokens: 900,
    },
    {
      lane: "eval-prompt-suite",
      category: "evals",
      costUsd: 0.15,
      runs: 1,
      failedRuns: 0,
      maxTurnsCount: 0,
      inputTokens: 2000,
      outputTokens: 500,
      cacheReadTokens: 3000,
      cacheCreationTokens: 400,
    },
    {
      lane: "maintenance-sync-standards",
      category: "maintenance",
      costUsd: 0.05,
      runs: 1,
      failedRuns: 0,
      maxTurnsCount: 0,
      inputTokens: 1000,
      outputTokens: 200,
      cacheReadTokens: 500,
      cacheCreationTokens: 100,
    },
  ]);

  assert.deepEqual(rollup.spendByCredential, {
    EVALS_CLAUDE_API_KEY: { costUsd: 0.15, runs: 1, handoffs: 0 },
    MAINT_CLAUDE_CODE_OAUTH_TOKEN: { costUsd: 0.05, runs: 1, handoffs: 0 },
    WORK_CLAUDE_API_KEY: { costUsd: 0.04, runs: 1, handoffs: 1 },
    WORK_CLAUDE_CODE_OAUTH_TOKEN: { costUsd: 0.4, runs: 1, handoffs: 0 },
  });

  assert.deepEqual(rollup.spendByModel, {
    "claude-opus-4-6": { costUsd: 0.24, runs: 2 },
    "claude-sonnet-4-6": { costUsd: 0.4, runs: 3 },
  });

  assert.deepEqual(rollup.wasteSummary, {
    maxTurnsCount: 1,
    maxTurnsCostUsd: 0.4,
    fallbackHandoffCount: 1,
    fallbackCostUsd: 0.04,
    failedRunCostUsd: 0.44,
    handoffReasons: {
      "credit-stop": 1,
    },
  });
});

test("computeKpiRollup reconciles unattributed credential spend, omits zero-cost skipped fallback legs, classifies maintenance probes, and tracks maxTurnsByRepo", () => {
  const rollup = computeKpiRollup(
    [
      {
        kind: "lane-outcome",
        repository: "acme/app",
        lane: "eval-browser-dispatch",
        stage: "evals",
        legId: "oauth",
        outcome: "success",
        credential: "EVALS_OAUTH",
        models: ["claude-sonnet-4-6"],
        runId: 8001,
        usage: { input: 1000, output: 200, cacheRead: 0, cacheCreation: 0 },
        costUsd: 1.25,
      },
      {
        kind: "lane-outcome",
        repository: "acme/app",
        lane: "eval-browser-dispatch",
        stage: "evals",
        legId: "api-key",
        outcome: "skip",
        credential: "EVALS_API_KEY",
        models: ["claude-sonnet-4-6"],
        runId: 8001,
        usage: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
        costUsd: 0,
      },
      {
        kind: "lane-outcome",
        repository: "acme/core",
        lane: "upstream-apply-changelog-scrub-probe",
        stage: "agent-leg",
        outcome: "failure",
        failureClass: "max-turns",
        runId: 8002,
        usage: { input: 500, output: 100, cacheRead: 0, cacheCreation: 0 },
        costUsd: 0.75,
      },
    ],
    { generatedAt: "2026-12-12T12:00:00Z" },
  );

  assert.equal(rollup.spendByCategory.maintenance.costUsd, 0.75);
  assert.deepEqual(rollup.spendByCredential, {
    EVALS_OAUTH: { costUsd: 1.25, runs: 1, handoffs: 0 },
    unattributed: { costUsd: 0.75, runs: 1, handoffs: 0 },
  });
  assert.equal(
    "EVALS_API_KEY" in rollup.spendByCredential,
    false,
    "zero-cost skipped fallback legs must not pollute spendByCredential",
  );
  assert.deepEqual(rollup.wasteSummary.maxTurnsByRepo, {
    "acme/core": { count: 1, costUsd: 0.75 },
  });
});
