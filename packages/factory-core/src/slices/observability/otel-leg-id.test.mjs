import assert from "node:assert/strict";
import { test } from "node:test";

import {
  buildLaneOutcomeEvent,
  deriveTraceContext,
  isValidTraceparent,
  selectPerfBudgetEvents,
} from "./index.mjs";

test("deriveTraceContext includes legId so concurrent matrix shards emit distinct W3C spanIds", () => {
  const parent = deriveTraceContext({
    entityKind: "pr",
    entityId: 1421,
    stage: "pr-pipeline",
    runId: 9001,
    runAttempt: 1,
  });

  const baseInput = {
    parentTraceparent: parent.traceparent,
    runId: 9001,
    runAttempt: 1,
    stage: "agent-leg",
    job: "run-agent-leg",
    lane: "code-review",
    credentialSecretName: "REVIEWS_CLAUDE_API_KEY",
  };

  const shard1 = deriveTraceContext({ ...baseInput, legId: "s1-api-key" });
  const shard2 = deriveTraceContext({ ...baseInput, legId: "s2-api-key" });
  const withoutLeg = deriveTraceContext(baseInput);
  const emptyLeg = deriveTraceContext({ ...baseInput, legId: "   " });

  assert.equal(isValidTraceparent(shard1.traceparent), true);
  assert.equal(isValidTraceparent(shard2.traceparent), true);
  assert.equal(shard1.traceId, parent.traceId);
  assert.equal(shard2.traceId, parent.traceId);
  assert.equal(shard1.parentSpanId, parent.spanId);
  assert.equal(shard2.parentSpanId, parent.spanId);
  assert.notEqual(shard1.spanId, shard2.spanId);
  assert.notEqual(shard1.spanId, withoutLeg.spanId);
  assert.equal(withoutLeg.spanId, emptyLeg.spanId);
});

test("buildLaneOutcomeEvent records legId and both matrix shards survive selectPerfBudgetEvents", () => {
  const parent = deriveTraceContext({
    entityKind: "pr",
    entityId: 1421,
    stage: "pr-pipeline",
    runId: 9002,
    runAttempt: 1,
  });

  const shared = {
    parentTraceparent: parent.traceparent,
    runId: 9002,
    runAttempt: 1,
    stage: "agent-leg",
    job: "run-agent-leg",
    lane: "code-review",
    credentialSecretName: "REVIEWS_CLAUDE_API_KEY",
  };

  const s1Trace = deriveTraceContext({ ...shared, legId: "s1-api-key" });
  const s2Trace = deriveTraceContext({ ...shared, legId: "s2-api-key" });

  const ev1 = buildLaneOutcomeEvent({
    lane: "code-review",
    stage: "agent-leg",
    legId: "s1-api-key",
    outcome: "success",
    traceId: s1Trace.traceId,
    spanId: s1Trace.spanId,
    parentSpanId: s1Trace.parentSpanId,
    runId: 9002,
    runAttempt: 1,
    durationMs: 18_500,
    effort: "xhigh",
    recordedAt: "2026-12-09T17:30:00Z",
  });
  const ev2 = buildLaneOutcomeEvent({
    lane: "code-review",
    stage: "agent-leg",
    legId: "s2-api-key",
    outcome: "success",
    traceId: s2Trace.traceId,
    spanId: s2Trace.spanId,
    parentSpanId: s2Trace.parentSpanId,
    runId: 9002,
    runAttempt: 1,
    durationMs: 24_200,
    recordedAt: "2026-12-09T17:30:05Z",
  });
  const withoutLeg = buildLaneOutcomeEvent({
    lane: "code-review",
    stage: "agent-leg",
    outcome: "success",
    traceId: s1Trace.traceId,
    spanId: "1".repeat(16),
    runId: 9003,
    runAttempt: 1,
    durationMs: 1000,
    recordedAt: "2026-12-09T17:30:10Z",
  });

  assert.equal(ev1.legId, "s1-api-key");
  assert.equal(ev2.legId, "s2-api-key");
  assert.equal("legId" in withoutLeg, false);
  assert.equal(ev1.effort, "xhigh");
  assert.equal(
    "effort" in ev2,
    false,
    "a leg with no requested effort records no effort field",
  );

  const kept = selectPerfBudgetEvents([ev1, ev2]);
  assert.equal(kept.length, 2);
  assert.deepEqual(
    kept.map((item) => item.legId),
    ["s1-api-key", "s2-api-key"],
  );
  assert.deepEqual(
    kept.map((item) => item.spanId),
    [s1Trace.spanId, s2Trace.spanId],
  );
});
