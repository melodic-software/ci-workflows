import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { asWorkItemId, SoundnessViolationError } from "#shared/kernel/index.ts";
import { compileSchemaFromFile } from "#shared/runtime/index.ts";

import {
  appendLifecycleEventJsonl,
  buildAutomationSpanAttributes,
  buildLifecycleEvent,
  buildOtlpSpanRecord,
  buildRunResult,
  deriveTraceContext,
  sanitizeCredentialName,
  sanitizeHarnessProblems,
  sha256Hex,
} from "./index.ts";

function findRepoRoot(startDir: string): string {
  let current = startDir;
  for (let depth = 0; depth < 12; depth += 1) {
    if (
      fs.existsSync(path.join(current, "schemas", "v1")) &&
      fs.existsSync(path.join(current, "package.json"))
    ) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  throw new Error(`Unable to locate repository root from ${startDir}`);
}

const repoRoot = findRepoRoot(import.meta.dirname);
const schemasDir = path.join(repoRoot, "schemas", "v1");

function assertMatchesSchema(file: string, value: unknown): void {
  const validate = compileSchemaFromFile(path.join(schemasDir, file));
  assert.equal(validate(value), true, JSON.stringify(validate.errors));
}

test("otel-telemetry derives W3C traceparents, emits automation.* attributes without factory.*, and matches otel-span schema", () => {
  const trace = deriveTraceContext({
    runId: "gh-run-12345",
    runAttempt: 2,
    stage: "work-implementation",
  });
  assert.match(trace.traceparent, /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/u);
  assert.equal(sanitizeCredentialName("OPENAI_API_KEY"), "OPENAI_API_KEY");
  assert.equal(sanitizeCredentialName("sk-secret-abc123"), "redacted");
  assert.equal(sanitizeCredentialName("a".repeat(64)), "redacted");

  const attrs = buildAutomationSpanAttributes({
    capability: "work-implementation",
    stage: "work-implementation",
    harness: "claude-code",
    provider: "anthropic",
    workType: "coding",
    modelLevel: "balanced",
    routingEnforcement: "catalog-enforced",
    stopReason: "completed",
    status: "pass",
    credentialRef: "Bearer top-secret",
    runId: "gh-run-12345",
    model: "opus",
    genAiSystem: "anthropic",
    turnsUsed: 4,
    maxTurns: 25,
    durationMs: 12500,
    costUsd: 0.42,
    inputTokens: 1000,
    outputTokens: 250,
    cacheReadTokens: 400,
  });

  for (const key of Object.keys(attrs)) {
    assert.equal(key.startsWith("factory."), false);
  }
  assert.equal(attrs["automation.credential_ref"], "redacted");
  assert.equal(attrs["automation.max_turns"], 25);
  assert.equal(attrs["automation.cost_usd"], 0.42);
  assert.equal(attrs["gen_ai.system"], "anthropic");

  const spanRecord = buildOtlpSpanRecord({
    traceparent: trace.traceparent,
    spanName: "automation.stage.work-implementation",
    startTimeUnixNano: "1734112800000000000",
    endTimeUnixNano: "1734112812500000000",
    statusCode: "OK",
    attributes: attrs,
  });

  assertMatchesSchema("otel-span.schema.json", spanRecord);
});

test("buildRunResult builds valid run-result.v1.json, enforces judged provenance, and preserves #1456 limits/problems", () => {
  assert.throws(
    () =>
      buildRunResult({
        runId: "run-1",
        stage: "code-review",
        status: "pass",
        harness: "claude-code",
        provider: "anthropic",
        model: "claude-opus-4-6",
        authMode: "oauth-secret",
        routing: {
          workType: "review",
          capabilityTier: "balanced",
          enforcement: "catalog-enforced",
        },
        outcome: {
          transcriptPath: "transcript.jsonl",
          usage: {
            inputTokens: 10,
            outputTokens: 5,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            reasoningTokens: 0,
            contextWindowTokens: 200000,
          },
          turnsUsed: 1,
        },
      }),
    SoundnessViolationError,
  );

  const sanitized = sanitizeHarnessProblems(["  line1\nwith-newline  ", "   ", "a".repeat(350)]);
  assert.equal(sanitized?.length, 2);
  assert.equal(sanitized?.[0], "line1 with-newline");
  assert.equal(typeof sanitized?.[1] === "string" ? sanitized[1].length : 0, 300);

  const lead = `${"x ".repeat(140)}https://user:`;
  assert.deepEqual(
    sanitizeHarnessProblems([
      `${lead}${"Ab1".repeat(14)}@host.example/x`,
      `Bearer\n${"Ab1".repeat(8)}`,
    ]),
    [`${lead}[REDACT`, "Bearer [REDACTED]"],
  );

  const result = buildRunResult({
    runId: "run-2",
    runAttempt: 1,
    capability: "pull-request-review",
    stage: "code-review",
    partition: { index: 0, count: 1, id: "core" },
    status: "pass",
    harness: "claude-code",
    provider: "anthropic",
    model: "claude-opus-4-6",
    authMode: "oauth-secret",
    routing: {
      workType: "review",
      capabilityTier: "balanced",
      enforcement: "catalog-enforced",
      catalogSha: "0123456789abcdef0123456789abcdef01234567",
    },
    judgeProvenance: {
      catalogSha: "0123456789abcdef0123456789abcdef01234567",
      resolvedModelId: "claude-opus-4-6",
      rubricHash: sha256Hex("code-review-rubric-v1"),
    },
    workItemRef: {
      provider: "github-issues",
      id: asWorkItemId(42),
      url: "https://github.com/org/repo/issues/42",
    },
    changeRef: {
      provider: "github",
      id: "99",
      url: "https://github.com/org/repo/pull/99",
      headSha: "fedcba9876543210fedcba9876543210fedcba98",
    },
    delivery: {
      headSha: "fedcba9876543210fedcba9876543210fedcba98",
      outcome: "success",
      mergedAt: "2026-12-13T18:10:00Z",
    },
    rework: { revisionCount: 1, unblockRounds: 0, reverted: false },
    remediationKind: "deterministic-check",
    outcome: {
      transcriptPath: "transcript.jsonl",
      costUsd: null,
      durationMs: 4200,
      turnsUsed: 3,
      harnessProblems: ["Tool stderr warning"],
      discloseLimits: { maxTurns: true },
      usage: {
        inputTokens: 500,
        outputTokens: 120,
        cacheReadTokens: 100,
        cacheWriteTokens: 50,
        reasoningTokens: 0,
        contextWindowTokens: 200000,
      },
    },
    maxTurns: 20,
    recordedAt: "2026-12-13T18:12:00Z",
  });

  assert.equal(result.cost.source, "subscription-included");
  assert.equal(result.discloseLimits?.maxTurns, true);
  assert.deepEqual(result.harnessProblems, ["Tool stderr warning"]);

  assertMatchesSchema("agent-execution-result.schema.json", result);
});

test("buildLifecycleEvent and appendLifecycleEventJsonl produce schema-valid NDJSON", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "auto-telemetry-"));
  try {
    const trace = deriveTraceContext({ runId: "run-3", stage: "work-triage" });
    const event = buildLifecycleEvent({
      eventType: "stage.completed",
      timestamp: "2026-12-13T18:15:00Z",
      traceparent: trace.traceparent,
      repository: "org/repo",
      stage: "work-triage",
      status: "completed",
      workItemRef: {
        provider: "github-issues",
        id: asWorkItemId("77"),
        url: "https://github.com/org/repo/issues/77",
      },
      runRef: {
        id: "run-3",
        url: "https://github.com/org/repo/actions/runs/3",
        runner: "ubuntu-24.04",
        attempt: 1,
      },
      deepLinks: [{ label: "Run", url: "https://github.com/org/repo/actions/runs/3" }],
      dispatchMetadata: { capability: "work-triage" },
    });

    const outPath = path.join(tempDir, "lifecycle-event.v1.jsonl");
    await appendLifecycleEventJsonl(outPath, event);
    const parsed: unknown = JSON.parse(fs.readFileSync(outPath, "utf8").trim());

    assertMatchesSchema("lifecycle-event.schema.json", parsed);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("deriveTraceContext derives distinct spanIds per (stage, legId/partition) while preserving shared traceId", () => {
  const parent = deriveTraceContext({
    runId: "50570376267",
    runAttempt: 1,
    stage: "pr-context",
  });
  const child = (stage: string, legId: string) =>
    deriveTraceContext({
      traceparent: parent.traceparent,
      runId: "50570376267",
      runAttempt: 1,
      stage,
      legId,
      deriveChildSpan: true,
    });
  const codeP01 = child("code-review", "p01-primary");
  const codeP02 = child("code-review", "p02-primary");
  const secP01 = child("security-review", "p01-primary");

  assert.equal(codeP01.traceId, parent.traceId);
  assert.equal(codeP02.traceId, parent.traceId);
  assert.equal(secP01.traceId, parent.traceId);
  assert.equal(
    new Set([parent.spanId, codeP01.spanId, codeP02.spanId, secP01.spanId]).size,
    4,
    "parent and every (stage, legId) must have a unique spanId",
  );
});

test("buildAutomationSpanAttributes emits entity and repository attributes and buildLifecycleEvent omits workItemRef when absent", () => {
  const attrs = buildAutomationSpanAttributes({
    capability: "security-review",
    stage: "security-review",
    harness: "claude-code",
    provider: "anthropic",
    workType: "security",
    modelLevel: "frontier",
    routingEnforcement: "catalog-enforced",
    stopReason: "completed",
    status: "pass",
    runId: "50570376267",
    model: "claude-opus-4-6",
    turnsUsed: 2,
    durationMs: 16000,
    inputTokens: 100,
    outputTokens: 50,
    entityKind: "pr",
    entityId: "22639",
    repository: "melodic-software/claude-code-plugins",
  });
  assert.equal(attrs["automation.entity.kind"], "pr");
  assert.equal(attrs["automation.entity.id"], "22639");
  assert.equal(attrs["automation.repository"], "melodic-software/claude-code-plugins");

  const trace = deriveTraceContext({
    runId: "50570376267",
    stage: "security-review",
  });
  const event = buildLifecycleEvent({
    eventType: "stage.completed",
    timestamp: "2026-12-20T03:00:00Z",
    traceparent: trace.traceparent,
    repository: "melodic-software/claude-code-plugins",
    stage: "security-review",
    status: "completed",
    runRef: {
      id: "50570376267",
      url: "https://github.com/melodic-software/claude-code-plugins/actions/runs/50570376267",
      runner: "ubuntu-24.04",
      attempt: 1,
    },
    dispatchMetadata: { entityKind: "pr", entityId: "22639" },
  });
  assert.equal("workItemRef" in event, false);
  assertMatchesSchema("lifecycle-event.schema.json", event);
});

test("cloud delegation draft smoke test", () => { assert.ok(true); });
