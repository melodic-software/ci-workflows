import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import {
  AGENT_RUN_STATUSES,
  ALLOWED_EFFECTS,
  AUTH_MODES,
  BoundaryParseError,
  buildAutomationSpanAttributes,
  buildOtlpSpanRecord,
  CANONICAL_TRANSCRIPT_KINDS,
  CAPABILITY_IDS,
  CAPABILITY_METADATA,
  CAPABILITY_TIERS,
  COST_SOURCES,
  ConfigValidationError,
  calculateBackoffMs,
  DEFAULT_CONFIG_PATH,
  DEFAULT_PR_PIPELINE_STAGE_ORDER,
  deriveTraceContext,
  EFFORT_LEVELS,
  evaluatePrReadiness,
  evaluateStackFrontier,
  FAILURE_CLASSES,
  HARNESS_IDS,
  inferWorkTypeForStage,
  isRetryableHttpStatus,
  isValidTraceparent,
  JUDGED_STAGE_IDS,
  LIFECYCLE_EVENT_STATUSES,
  LIFECYCLE_EVENT_TYPES,
  loadConfig,
  loadConfigStrict,
  parseAgentExecutionResult,
  parseCanonicalTranscriptEvent,
  parseGitHubPrSnapshot,
  parseLifecycleEvent,
  parseRateLimitResetMs,
  parseRetryAfterMs,
  parseTraceparent,
  REMEDIATION_KINDS,
  ROUTING_ENFORCEMENTS,
  SECRET_PROVIDERS,
  STOP_REASONS,
  sha256Hex,
  WORK_TYPES,
} from "./index.ts";

function findUpContaining(startDir: string, marker: string): string | null {
  let current = path.resolve(startDir);
  while (true) {
    if (existsSync(path.join(current, marker))) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

const PKG_ROOT = findUpContaining(import.meta.dirname, "package.json") ?? "";
assert.ok(PKG_ROOT, "Could not locate automation-console package root");
const SCHEMAS_DIR = path.join(PKG_ROOT, "schemas", "v1");

function readMirroredSchema(name: string): Record<string, unknown> {
  const fullPath = path.join(SCHEMAS_DIR, name);
  assert.equal(existsSync(fullPath), true, `missing mirrored schema ${name}`);
  return JSON.parse(readFileSync(fullPath, "utf8")) as Record<string, unknown>;
}

test("contract domain enums match mirrored v1 JSON schemas 1:1", () => {
  const automation = readMirroredSchema("automation.schema.json");
  const autoDefs = automation.$defs as Record<string, { enum: string[] }>;
  assert.deepEqual([...HARNESS_IDS], autoDefs.harnessId?.enum);
  assert.deepEqual([...CAPABILITY_TIERS], autoDefs.capabilityTier?.enum);
  assert.deepEqual([...EFFORT_LEVELS], autoDefs.effort?.enum);
  assert.deepEqual([...WORK_TYPES], autoDefs.workType?.enum);
  assert.deepEqual([...AUTH_MODES], autoDefs.authMode?.enum);
  assert.deepEqual([...SECRET_PROVIDERS], autoDefs.secretProvider?.enum);
  assert.deepEqual([...ALLOWED_EFFECTS], autoDefs.allowedEffects?.enum);

  const runResult = readMirroredSchema("agent-execution-result.schema.json");
  const rrProps = runResult.properties as Record<string, { enum: string[] }>;
  const rrDefs = runResult.$defs as Record<string, { enum: string[] }>;
  const rrIf = runResult.if as {
    properties: { stage: { enum: string[] } };
  };
  assert.deepEqual([...AGENT_RUN_STATUSES], rrProps.status?.enum);
  assert.deepEqual([...HARNESS_IDS], rrDefs.harnessId?.enum);
  assert.deepEqual([...CAPABILITY_TIERS], rrDefs.capabilityTier?.enum);
  assert.deepEqual([...EFFORT_LEVELS], rrDefs.effort?.enum);
  assert.deepEqual([...WORK_TYPES], rrDefs.workType?.enum);
  assert.deepEqual([...REMEDIATION_KINDS], rrDefs.remediationKind?.enum);
  assert.deepEqual([...COST_SOURCES], rrDefs.costSource?.enum);
  assert.deepEqual([...ROUTING_ENFORCEMENTS], rrDefs.routingEnforcement?.enum);
  assert.deepEqual([...STOP_REASONS], rrDefs.stopReason?.enum);
  assert.deepEqual([...FAILURE_CLASSES], rrDefs.failureClass?.enum);
  assert.deepEqual([...JUDGED_STAGE_IDS], rrIf.properties.stage.enum);

  const lifecycle = readMirroredSchema("lifecycle-event.schema.json");
  const lcProps = lifecycle.properties as Record<string, { enum: string[] }>;
  assert.deepEqual([...LIFECYCLE_EVENT_TYPES], lcProps.eventType?.enum);
  assert.deepEqual([...LIFECYCLE_EVENT_STATUSES], lcProps.status?.enum);

  const transcript = readMirroredSchema("canonical-transcript.schema.json");
  const trProps = transcript.properties as Record<string, { enum: string[] }>;
  assert.deepEqual([...CANONICAL_TRANSCRIPT_KINDS], trProps.kind?.enum);
  assert.deepEqual([...HARNESS_IDS], trProps.harness?.enum);
  assert.deepEqual([...STOP_REASONS], trProps.stopReason?.enum);

  const manifest = readMirroredSchema("prompt-manifest.schema.json");
  const mfProps = manifest.properties as {
    capability: { enum: string[] };
    workType: { enum: string[] };
    allowedEffects: { items: { enum: string[] } };
  };
  assert.deepEqual([...CAPABILITY_IDS], mfProps.capability.enum);
  assert.deepEqual([...WORK_TYPES], mfProps.workType.enum);
  assert.deepEqual([...ALLOWED_EFFECTS], mfProps.allowedEffects.items.enum);

  const summary = readMirroredSchema("telemetry-summary.schema.json");
  const sumDefs = summary.$defs as Record<string, { enum: string[] }>;
  assert.deepEqual([...REMEDIATION_KINDS], sumDefs.remediationKind?.enum);

  const otel = readMirroredSchema("otel-span.schema.json");
  assert.ok(
    Array.isArray(otel.required) && otel.required.includes("resourceSpans"),
  );
  assert.equal(DEFAULT_PR_PIPELINE_STAGE_ORDER.length, 4);
  assert.equal(inferWorkTypeForStage("pull-request-review"), "review");
  assert.ok("work-implementation" in CAPABILITY_METADATA);
});

test("parseLifecycleEvent, parseCanonicalTranscriptEvent, and parseAgentExecutionResult validate schema contracts", () => {
  const ctx = deriveTraceContext({
    runId: "9001",
    runAttempt: 1,
    stage: "code-review",
  });
  assert.equal(isValidTraceparent(ctx.traceparent), true);
  assert.equal(parseTraceparent(ctx.traceparent)?.traceId, ctx.traceId);
  assert.equal(
    sha256Hex("abc"),
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  );

  const validLifecycle = parseLifecycleEvent({
    schemaVersion: 1,
    eventId: "evt-1",
    eventType: "human.action_required",
    timestamp: "2026-12-16T00:00:00Z",
    traceparent: ctx.traceparent,
    repository: "acme/app",
    stage: "code-review",
    status: "waiting-human",
    workItemRef: {
      provider: "github",
      id: "42",
      url: "https://github.com/acme/app/issues/42",
    },
    changeRef: {
      provider: "github",
      id: "77",
      url: "https://github.com/acme/app/pull/77",
      headSha: "a".repeat(40),
    },
    runRef: {
      id: "1001",
      url: "https://github.com/acme/app/actions/runs/1001",
      runner: "ubuntu-24.04",
      attempt: 1,
    },
    humanActionRequired: {
      tier: 2,
      kind: "approval",
      summary: "Approve architectural shift",
      options: ["approve", "reject"],
      deepLinks: [
        { label: "PR #77", url: "https://github.com/acme/app/pull/77" },
      ],
    },
    deepLinks: [
      { label: "Run", url: "https://github.com/acme/app/actions/runs/1001" },
    ],
    dispatchMetadata: { triggeredBy: "console" },
  });
  assert.equal(validLifecycle.eventType, "human.action_required");
  assert.equal(validLifecycle.humanActionRequired?.tier, 2);

  assert.throws(
    () => parseLifecycleEvent({ schemaVersion: 1, traceparent: "invalid" }),
    BoundaryParseError,
  );

  const validTranscript = parseCanonicalTranscriptEvent({
    schemaVersion: 1,
    sequence: 0,
    timestamp: "2026-12-16T00:00:00Z",
    kind: "rate_limit",
    harness: "claude-code",
    stopReason: "rate-limited",
    rateLimit: {
      window: "5h",
      utilization: 0.9,
      resetsAt: "2026-12-16T01:00:00Z",
      status: "throttled",
    },
  });
  assert.equal(validTranscript.kind, "rate_limit");
  assert.throws(
    () =>
      parseCanonicalTranscriptEvent({
        schemaVersion: 1,
        sequence: 0,
        timestamp: "2026-12-16T00:00:00Z",
        kind: "bogus",
        harness: "claude-code",
      }),
    BoundaryParseError,
  );

  const validRunResult = parseAgentExecutionResult({
    schemaVersion: 1,
    runId: "1001",
    stage: "code-review",
    status: "pass",
    harness: "claude-code",
    provider: "anthropic",
    model: "claude-sonnet-5-5",
    routing: {
      workType: "review",
      capabilityTier: "balanced",
      effort: "medium",
      enforcement: "catalog-enforced",
    },
    stopReason: "completed",
    usage: {
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 20,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      contextWindowTokens: 200_000,
    },
    cost: { amountUsd: null, source: "subscription-included" },
    durationMs: 1200,
    turnsUsed: 1,
    judgeProvenance: {
      catalogSha: "b".repeat(40),
      resolvedModelId: "claude-sonnet-5-5",
      rubricHash: "c".repeat(64),
    },
    recordedAt: "2026-12-16T00:00:00Z",
  });
  assert.equal(validRunResult.stage, "code-review");
  assert.throws(
    () =>
      parseAgentExecutionResult({
        ...validRunResult,
        judgeProvenance: undefined,
      }),
    BoundaryParseError,
  );

  const otlp = buildOtlpSpanRecord({
    traceparent: ctx.traceparent,
    spanName: "automation.code-review",
    startTimeUnixNano: String(BigInt(1_700_000_000) * 1_000_000_000n),
    endTimeUnixNano: String(BigInt(1_700_000_005) * 1_000_000_000n),
    statusCode: "OK",
    attributes: buildAutomationSpanAttributes({
      capability: "pull-request-review",
      stage: "code-review",
      harness: "claude-code",
      provider: "anthropic",
      workType: "review",
      capabilityTier: "balanced",
      routingEnforcement: "catalog-enforced",
      stopReason: "completed",
      status: "pass",
      runId: "1001",
      model: "claude-sonnet-5-5",
      turnsUsed: 1,
      durationMs: 5000,
      inputTokens: 100,
      outputTokens: 50,
    }),
  });
  assert.equal(
    otlp.resourceSpans[0].scopeSpans[0].spans[0].traceId,
    ctx.traceId,
  );
});

test("loadConfig validates repo automation.json and rejects divergent payloads", () => {
  assert.equal(DEFAULT_CONFIG_PATH, "automation.json");
  const repoRoot = findUpContaining(path.dirname(PKG_ROOT), "automation.json");
  if (repoRoot !== null) {
    const repoJson = readFileSync(
      path.join(repoRoot, "automation.json"),
      "utf8",
    );
    const parsedRepo = loadConfigStrict(repoJson);
    assert.deepEqual(parsedRepo.execution.blockedCapabilityTiers, ["fast"]);
    assert.equal(parsedRepo.stages["code-review"]?.enabled, true);
  }

  const valid = loadConfig({
    jsonText: JSON.stringify({
      schemaVersion: 1,
      stages: {
        "work-triage": { enabled: true },
        "merge-risk": { enabled: false },
      },
      execution: {
        defaultHarness: "claude-code",
        stages: { "security-review": { harness: "codex-cli", model: "gpt-5" } },
      },
      workAdmission: { enabled: true, lowWater: 2, highWater: 6 },
    }),
    strict: true,
  });
  assert.equal(valid.workAdmission.highWater, 6);
  assert.equal(valid.stages["merge-risk"]?.enabled, false);

  assert.throws(
    () =>
      loadConfig({
        jsonText: JSON.stringify({
          schemaVersion: 1,
          reviewers: ["platform-team"],
        }),
        strict: true,
      }),
    ConfigValidationError,
  );
  assert.throws(
    () =>
      loadConfig({
        jsonText: JSON.stringify({ schemaVersion: 1, unknownField: true }),
        strict: true,
      }),
    ConfigValidationError,
  );
});

test("PR readiness, stack frontier, and HTTP retry helpers behave deterministically", () => {
  const readyPr = parseGitHubPrSnapshot({
    number: 10,
    headSha: "d".repeat(40),
    baseRef: "main",
    state: "OPEN",
    isDraft: false,
    mergeable: "MERGEABLE",
    reviewDecision: "APPROVED",
    checks: [{ name: "CI Status", kind: "check", state: "SUCCESS" }],
    unresolvedThreads: [],
  });
  const blockedPr = parseGitHubPrSnapshot({
    number: 11,
    headSha: "e".repeat(40),
    baseRef: "main",
    state: "OPEN",
    isDraft: false,
    mergeable: "CONFLICTING",
    reviewDecision: "APPROVED",
    checks: [],
    unresolvedThreads: [],
  });
  assert.equal(evaluatePrReadiness(readyPr).status, "READY");
  const frontier = evaluateStackFrontier([readyPr, blockedPr]);
  assert.equal(frontier.frontierPr, 11);
  assert.equal(frontier.verdicts[1]?.status, "BLOCKED");

  assert.equal(isRetryableHttpStatus(429), true);
  assert.equal(isRetryableHttpStatus(404), false);
  assert.equal(parseRetryAfterMs({ "retry-after": "5" }, 1000), 5000);
  assert.equal(
    parseRateLimitResetMs({ "x-ratelimit-reset": "100" }, 90_000),
    11_000,
  );
  assert.equal(
    calculateBackoffMs(2, {
      baseDelayMs: 500,
      maxDelayMs: 5000,
      jitterRatio: 0,
    }),
    1000,
  );
});
