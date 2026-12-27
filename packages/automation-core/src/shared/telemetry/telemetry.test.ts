import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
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
  exportOtlpPayload,
  MAX_TELEMETRY_HARNESS_PROBLEM_LEN,
  MAX_TELEMETRY_HARNESS_PROBLEMS,
  OtlpEndpointError,
  SECRET_LIKE_PATTERN,
  sanitizeCredentialName,
  sanitizeHarnessProblems,
  sanitizeTelemetryHarnessProblems,
  sha256Hex,
  validateOtlpEndpoint,
} from "./index.ts";
import { buildAutomationSpanAttributes as buildCoreAutomationSpanAttributes } from "./otlp-primitives.ts";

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

test("otlp-exporter blocks SSRF/metadata hosts and exports over loopback when opted in", async () => {
  assert.throws(
    () => validateOtlpEndpoint("http://169.254.169.254/latest/meta-data"),
    OtlpEndpointError,
  );
  assert.throws(() => validateOtlpEndpoint("http://10.0.0.5:4318/v1/traces"), OtlpEndpointError);
  assert.throws(
    () => validateOtlpEndpoint("http://collector.example.com/v1/traces"),
    OtlpEndpointError,
  );

  let receivedBody = "";
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      receivedBody = Buffer.concat(chunks).toString("utf8");
      res.writeHead(200);
      res.end("ok");
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });

  try {
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("Expected numeric loopback address");
    }
    const res = await exportOtlpPayload({
      endpoint: `http://127.0.0.1:${address.port}/v1/traces`,
      payload: { hello: "otel" },
      allowInsecureLocalHttp: true,
    });
    assert.equal(res.ok, true);
    assert.equal(res.status, 200);
    assert.deepEqual(JSON.parse(receivedBody), { hello: "otel" });
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
});

test("telemetry sha256Hex and derived trace context keep their known values", () => {
  assert.equal(sha256Hex(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  assert.equal(
    sha256Hex("hello world"),
    "b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9",
  );
  assert.equal(sha256Hex("\u20ac\ud800"), sha256Hex("\u20ac\ufffd"));
  for (const sample of ["", "abc", "hello world", "café naïve 🚀 日本語", "a".repeat(200)]) {
    assert.equal(sha256Hex(sample), createHash("sha256").update(sample, "utf8").digest("hex"));
  }
  const root = deriveTraceContext({ runId: "run-3", stage: "work-triage" });
  assert.deepEqual(root, {
    traceId: "a2aa1422ff51e08fb3d83a8285609b0f",
    spanId: "1ac4cfceb318a1a3",
    traceFlags: "01",
    traceparent: "00-a2aa1422ff51e08fb3d83a8285609b0f-1ac4cfceb318a1a3-01",
  });
  const child = deriveTraceContext({
    traceparent: root.traceparent,
    deriveChildSpan: true,
  });
  assert.deepEqual(child, {
    traceId: root.traceId,
    spanId: "380372cd05576c25",
    traceFlags: "01",
    traceparent: `00-${root.traceId}-380372cd05576c25-01`,
  });
});

test("span attributes keep optional text and token counts in a fixed order", () => {
  const base = {
    stage: "s",
    harness: "claude-code",
    provider: "p",
    model: "m",
    workType: "coding",
    modelLevel: "standard",
    routingEnforcement: "catalog-enforced",
    stopReason: "completed",
    status: "pass",
    runId: "r",
    turnsUsed: 1.9,
    durationMs: -5,
    inputTokens: 2.5,
    outputTokens: -1,
  } as unknown as Parameters<typeof buildAutomationSpanAttributes>[0];
  const required = buildAutomationSpanAttributes(base);
  assert.equal(required["automation.turns_used"], 1);
  assert.equal(required["automation.duration_ms"], 0);
  assert.equal(required["gen_ai.usage.input_tokens"], 2);
  assert.equal(required["gen_ai.usage.output_tokens"], 0);

  const full = buildAutomationSpanAttributes({
    ...base,
    capability: " cap ",
    cacheReadTokens: 3.7,
    cacheWriteTokens: -4,
    reasoningTokens: 0,
    entityKind: "sk-secret",
    entityId: "  ",
    repository: "o/r",
  });
  assert.deepEqual(Object.entries(full).slice(Object.keys(required).length), [
    ["automation.capability", "cap"],
    ["gen_ai.usage.cache_read_input_tokens", 3],
    ["gen_ai.usage.cache_creation_input_tokens", 0],
    ["gen_ai.usage.reasoning_tokens", 0],
    ["automation.entity.kind", "unknown"],
    ["automation.repository", "o/r"],
  ]);
});

test("buildOtlpSpanRecord keeps a valid traceparent and rejects an invalid one", () => {
  const build = (traceparent: string) =>
    buildOtlpSpanRecord({
      traceparent,
      spanName: "automation.stage.test",
      startTimeUnixNano: "1",
      endTimeUnixNano: "2",
      statusCode: "OK",
      attributes: {},
    }).resourceSpans[0]?.scopeSpans[0]?.spans[0];

  const traceId = "a2aa1422ff51e08fb3d83a8285609b0f";
  const span = build(`00-${traceId}-1ac4cfceb318a1a3-01`);
  assert.equal(span?.traceId, traceId);
  assert.equal(span?.spanId, "1ac4cfceb318a1a3");
  assert.throws(() => build("not-a-traceparent"), /otel-span:traceparent/);
  assert.throws(() => build(""), /otel-span:traceparent/);

  const customScope = buildOtlpSpanRecord({
    traceparent: `00-${traceId}-1ac4cfceb318a1a3-01`,
    spanName: "automation.stage.synthetic",
    startTimeUnixNano: "1",
    endTimeUnixNano: "2",
    statusCode: "OK",
    serviceName: "automation-console",
    scopeName: "automation-console",
    attributes: buildAutomationSpanAttributes({
      stage: "synthetic",
      harness: "claude-code",
      provider: "anthropic",
      workType: "coding",
      routingEnforcement: "catalog-enforced",
      stopReason: "completed",
      status: "pass",
      runId: "synth-1",
      model: "claude-sonnet-4-6",
      turnsUsed: 1,
      durationMs: 100,
      inputTokens: 10,
      outputTokens: 5,
    }),
  });
  assert.equal(customScope.resourceSpans[0]?.scopeSpans[0]?.scope.name, "automation-console");
  assert.equal(
    customScope.resourceSpans[0]?.scopeSpans[0]?.spans[0]?.attributes.some(
      (kv) => kv.key === "automation.capability_tier",
    ),
    false,
  );
  for (const secretLike of [
    "bEaReR secret-example",
    "bAsIc c2VjcmV0",
    "glpat-abc123",
    "npm_secret",
    "hf_secret",
    "xoxb-1234",
    "eyJhbGciOiJIUzI1NiJ9",
    "a".repeat(40),
  ]) {
    assert.equal(
      SECRET_LIKE_PATTERN.test(secretLike),
      true,
      `expected secret match: ${secretLike}`,
    );
  }
  assert.equal(SECRET_LIKE_PATTERN.test("OPENAI_API_KEY"), false);
  assert.equal(sanitizeCredentialName("NPM_TOKEN"), "NPM_TOKEN");
  assert.equal(sanitizeCredentialName("HF_TOKEN"), "HF_TOKEN");

  const coreWithoutSanitizer = buildCoreAutomationSpanAttributes({
    stage: "synthetic",
    harness: "claude-code",
    provider: "anthropic",
    workType: "coding",
    routingEnforcement: "catalog-enforced",
    stopReason: "completed",
    status: "pass",
    runId: "synth-2",
    model: "claude-sonnet-4-6",
    turnsUsed: 1,
    durationMs: 50,
    inputTokens: 10,
    outputTokens: 5,
    harnessProblems: ["raw error text"],
  });
  assert.equal(coreWithoutSanitizer["automation.harness_problems_count"], 1);
  assert.equal("automation.harness_problems" in coreWithoutSanitizer, false);
});

test("sanitizeTelemetryHarnessProblems bounds, deduplicates, and scrubs secrets, paths, IPs, URLs, and emails", () => {
  const token = ["ghp", "1234567890abcdefghijklmn"].join("_");
  const longLine = `error ${"x".repeat(260)}`;
  const cleaned = sanitizeTelemetryHarnessProblems([
    `curl failed with ${token} at /opt/actions-runner/_work/app`,
    `curl failed with ${token} at /opt/actions-runner/_work/app`,
    "contact ops@example.com about /root/.ssh/config and /home/<user>/app",
    longLine,
    String.raw`win D:\work\secret.txt and D:\\work\\nested.txt on 10.0.4.12 and 2001:db8::1`,
    "fetch https://internal.corp.local/api/v1 vs https://github.com/melodic-software/ci-workflows?token=secret",
    "problem 6 dropped",
  ]);
  assert.ok(cleaned);
  assert.equal(cleaned.length, MAX_TELEMETRY_HARNESS_PROBLEMS);
  assert.equal(cleaned[0]?.includes(token), false);
  assert.equal(cleaned[0]?.includes("/opt/actions-runner"), false);
  assert.match(cleaned[0] ?? "", /\[REDACTED\]/u);
  assert.match(cleaned[0] ?? "", /\[REDACTED_PATH\]/u);
  assert.equal(cleaned[1]?.includes("ops@example.com"), false);
  assert.equal(cleaned[1]?.includes("/root/"), false);
  assert.equal(cleaned[1]?.includes("/home/"), false);
  assert.match(cleaned[1] ?? "", /\[REDACTED_EMAIL\]/u);
  assert.equal(cleaned[2]?.length, MAX_TELEMETRY_HARNESS_PROBLEM_LEN);
  assert.equal(cleaned[3]?.includes("D:\\"), false);
  assert.equal(cleaned[3]?.includes("10.0.4.12"), false);
  assert.equal(cleaned[3]?.includes("2001:db8::1"), false);
  assert.match(
    cleaned[3] ?? "",
    /\[REDACTED_PATH\].*\[REDACTED_PATH\].*\[REDACTED_IP\].*\[REDACTED_IP\]/u,
  );
  assert.equal(cleaned[4]?.includes("internal.corp.local"), false);
  assert.equal(cleaned[4]?.includes("token=secret"), false);
  assert.match(cleaned[4] ?? "", /\[REDACTED_URL\]/u);
  assert.match(cleaned[4] ?? "", /https:\/\/github\.com\/melodic-software\/ci-workflows/u);

  const attrs = buildAutomationSpanAttributes({
    stage: "code-review",
    harness: "claude-code",
    provider: "anthropic",
    model: "opus",
    workType: "review",
    modelLevel: "frontier",
    routingEnforcement: "catalog-enforced",
    stopReason: "completed",
    status: "pass",
    runId: "123",
    turnsUsed: 4,
    durationMs: 1000,
    inputTokens: 100,
    outputTokens: 50,
    harnessProblemsCount: 7,
    harnessProblems: cleaned,
  });
  assert.equal(attrs["automation.harness_problems_count"], 7);
  assert.deepEqual(JSON.parse(String(attrs["automation.harness_problems"])), [...cleaned]);

  const colonAndHostCleaned = sanitizeTelemetryHarnessProblems([
    "error:/opt/actions-runner/_work/app failed on build.corp.local",
    "PATH=/usr/local/bin:/home/<user>/bin db.prod.internal:5432",
    "cannot reach 10.0.4.12. gcc -I/opt/actions-runner/_work/inc -L/usr/local/lib",
    "cannot read `/opt/actions-runner/_work/app` >/var/log/out.txt |/usr/bin/tee",
    "HTTP [404] exit [127] in .claude/settings.local.json could not resolve build.corp.local.",
  ]);
  assert.ok(colonAndHostCleaned);
  assert.equal(colonAndHostCleaned[0], "error:[REDACTED_PATH] failed on [REDACTED_HOST]");
  assert.equal(colonAndHostCleaned[1], "PATH=[REDACTED_PATH]:[REDACTED_PATH] [REDACTED_HOST]");
  assert.equal(
    colonAndHostCleaned[2],
    "cannot reach [REDACTED_IP]. gcc -I[REDACTED_PATH] -L[REDACTED_PATH]",
  );
  assert.equal(
    colonAndHostCleaned[3],
    "cannot read `[REDACTED_PATH]` >[REDACTED_PATH] |[REDACTED_PATH]",
  );
  assert.equal(
    colonAndHostCleaned[4],
    "HTTP [404] exit [127] in .claude/settings.local.json could not resolve [REDACTED_HOST].",
  );

  const schemesAndWinSpaces = sanitizeTelemetryHarnessProblems([
    "connect postgres://user:pass@db.internal:5432/app redis://10.0.0.5:6379 wss://socket.corp/live",
    String.raw`exec D:\Work Dir\sub\app.exe and D:\\Work Dir\\sub\\tool.exe failed`,
  ]);
  assert.ok(schemesAndWinSpaces);
  assert.equal(schemesAndWinSpaces[0], "connect [REDACTED_URL] [REDACTED_URL] [REDACTED_URL]");
  assert.equal(schemesAndWinSpaces[1], "exec [REDACTED_PATH] and [REDACTED_PATH] failed");
});
