import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { executeCommandAsync } from "./cli.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createSchemaValidator(schemaFile: string): (data: unknown) => boolean {
  const require = createRequire(import.meta.url);
  const mod = require("ajv/dist/2020.js") as
    | {
        default?: new (
          opts: Record<string, unknown>,
        ) => {
          addFormat?: (name: string, validator: RegExp) => void;
          compile: (
            schema: Record<string, unknown>,
          ) => (data: unknown) => boolean;
        };
      }
    | (new (
        opts: Record<string, unknown>,
      ) => {
        addFormat?: (name: string, validator: RegExp) => void;
        compile: (
          schema: Record<string, unknown>,
        ) => (data: unknown) => boolean;
      });
  const AjvConstructor = typeof mod === "function" ? mod : mod?.default;
  if (AjvConstructor === undefined) {
    throw new Error("Ajv 2020 constructor is required");
  }
  const ajv = new AjvConstructor({ allErrors: true, strict: false });
  ajv.addFormat?.("uri", /^https?:\/\/\S+$/u);
  ajv.addFormat?.("date-time", /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/u);
  const schema = JSON.parse(
    readFileSync(path.join(REPO_ROOT, "schemas/v1", schemaFile), "utf8"),
  ) as Record<string, unknown>;
  return ajv.compile(schema);
}

test("emit-telemetry leaves an empty base branch out of the lifecycle record", async () => {
  const tmp = makeTempDir("telemetry-empty-base-");
  try {
    const lifecycleOutputFile = path.join(tmp, "lifecycle.v1.jsonl");
    const traceRes = await executeCommandAsync({
      command: "derive-trace-context",
      workspaceDir: tmp,
      stage: "code-review",
      payload: { runId: "9002", runAttempt: 1 },
    });
    await executeCommandAsync({
      command: "emit-telemetry",
      workspaceDir: tmp,
      stage: "code-review",
      traceparent: traceRes.outputs.traceparent,
      payload: {
        stage: "code-review",
        capability: "pull-request-review",
        repository: "melodic-software/ci-workflows",
        entityKind: "pr",
        entityId: "42",
        baseRef: "  ",
        taskResult: "success",
        otelOutputFile: path.join(tmp, "otel.jsonl"),
        lifecycleOutputFile,
      },
    });
    const [event] = readFileSync(lifecycleOutputFile, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.ok(event);
    const meta = event.dispatchMetadata as Record<string, unknown>;
    assert.equal(Object.hasOwn(meta, "baseRef"), false);
    assert.equal(Object.hasOwn(meta, "usage"), false);
    assert.equal(Object.hasOwn(meta, "costUsd"), false);
    assert.equal(Object.hasOwn(meta, "turns"), false);
    assert.equal(Object.hasOwn(meta, "maxTurns"), false);
    assert.equal(Object.hasOwn(meta, "models"), false);
    assert.equal(Object.hasOwn(meta, "credential"), false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("emit-telemetry round-trips usage, costUsd, turns, maxTurns, models, and sanitized credential into telemetry.jsonl and lifecycle-event.v1.jsonl", async () => {
  const tmp = makeTempDir("telemetry-full-fields-");
  try {
    const otelOutputFile = path.join(tmp, "telemetry.jsonl");
    const lifecycleOutputFile = path.join(tmp, "lifecycle-event.v1.jsonl");
    const traceRes = await executeCommandAsync({
      command: "derive-trace-context",
      workspaceDir: tmp,
      stage: "pull-request-unblocking",
      payload: { runId: "9003", runAttempt: 1 },
    });
    await executeCommandAsync({
      command: "emit-telemetry",
      workspaceDir: tmp,
      stage: "pull-request-unblocking",
      traceparent: traceRes.outputs.traceparent,
      payload: {
        stage: "pull-request-unblocking",
        capability: "pull-request-unblocking",
        repository: "melodic-software/ci-workflows",
        entityKind: "pr",
        entityId: "123",
        taskResult: "success",
        credentialSecretName: "CLAUDE_CODE_OAUTH_TOKEN",
        models: ["claude-sonnet-4-6", "claude-haiku-4-5"],
        turns: 7,
        maxTurns: 25,
        durationMs: 14200,
        inputTokens: 12000,
        outputTokens: 3400,
        cacheReadTokens: 8000,
        cacheCreationTokens: 1500,
        costUsd: 0.185,
        otelOutputFile,
        lifecycleOutputFile,
      },
    });

    const validateSpan = createSchemaValidator("otel-span.schema.json");
    const validateLifecycle = createSchemaValidator(
      "lifecycle-event.schema.json",
    );

    const otelRecords = readFileSync(otelOutputFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.equal(otelRecords.length, 2);

    const [spanRecord, telemetryLifecycleEvent] = otelRecords;
    assert.ok(spanRecord);
    assert.ok(telemetryLifecycleEvent);
    assert.equal(validateSpan(spanRecord), true);
    assert.equal(validateLifecycle(telemetryLifecycleEvent), true);

    const resourceSpans = spanRecord.resourceSpans as Array<
      Record<string, unknown>
    >;
    const scopeSpans = (resourceSpans[0]?.scopeSpans ?? []) as Array<
      Record<string, unknown>
    >;
    const spans = (scopeSpans[0]?.spans ?? []) as Array<
      Record<string, unknown>
    >;
    const span = spans[0];
    const spanAttrs = new Map(
      (
        (span?.attributes as Array<{
          key: string;
          value: Record<string, unknown>;
        }>) ?? []
      ).map((attr) => [attr.key, attr.value]),
    );
    assert.deepEqual(spanAttrs.get("automation.turns_used"), { intValue: "7" });
    assert.deepEqual(spanAttrs.get("automation.max_turns"), { intValue: "25" });
    assert.deepEqual(spanAttrs.get("automation.cost_usd"), {
      doubleValue: 0.185,
    });
    assert.deepEqual(spanAttrs.get("automation.credential_ref"), {
      stringValue: "CLAUDE_CODE_OAUTH_TOKEN",
    });
    assert.deepEqual(spanAttrs.get("gen_ai.usage.input_tokens"), {
      intValue: "12000",
    });
    assert.deepEqual(spanAttrs.get("gen_ai.usage.output_tokens"), {
      intValue: "3400",
    });
    assert.deepEqual(spanAttrs.get("gen_ai.usage.cache_read_input_tokens"), {
      intValue: "8000",
    });
    assert.deepEqual(
      spanAttrs.get("gen_ai.usage.cache_creation_input_tokens"),
      { intValue: "1500" },
    );

    const [lifecycleEvent] = readFileSync(lifecycleOutputFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.ok(lifecycleEvent);
    assert.equal(validateLifecycle(lifecycleEvent), true);
    assert.deepEqual(lifecycleEvent, telemetryLifecycleEvent);

    const meta = lifecycleEvent.dispatchMetadata as Record<string, unknown>;
    assert.deepEqual(meta.usage, {
      inputTokens: 12000,
      outputTokens: 3400,
      cacheReadTokens: 8000,
      cacheCreationTokens: 1500,
    });
    assert.equal(meta.costUsd, 0.185);
    assert.equal(meta.turns, 7);
    assert.equal(meta.maxTurns, 25);
    assert.deepEqual(meta.models, ["claude-sonnet-4-6", "claude-haiku-4-5"]);
    assert.equal(meta.credential, "CLAUDE_CODE_OAUTH_TOKEN");

    const secretLifecycleFile = path.join(tmp, "secret-lifecycle.v1.jsonl");
    await executeCommandAsync({
      command: "emit-telemetry",
      workspaceDir: tmp,
      stage: "code-review",
      payload: {
        stage: "code-review",
        capability: "pull-request-review",
        repository: "melodic-software/ci-workflows",
        taskResult: "success",
        credential: "sk-ant-secret-token-value",
        lifecycleOutputFile: secretLifecycleFile,
      },
    });
    const [secretEvent] = readFileSync(secretLifecycleFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.ok(secretEvent);
    assert.equal(
      (secretEvent.dispatchMetadata as Record<string, unknown>).credential,
      "redacted",
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("emit-telemetry persists harnessProblemsCount and redacted harnessProblems[]; report-harness-problems reads run-result.v1.json; analyze-telemetry flags recurring problems", async () => {
  const tmp = makeTempDir("telemetry-harness-problems-");
  try {
    const otelOutputFile = path.join(tmp, "telemetry.jsonl");
    const lifecycleOutputFile = path.join(tmp, "lifecycle-event.v1.jsonl");
    const runResultFile = path.join(tmp, "run-result.v1.json");
    const leakedToken = ["ghp", "1234567890abcdefghijklmn"].join("_");
    writeFileSync(
      runResultFile,
      JSON.stringify({
        harnessProblems: [
          `curl failed with ${leakedToken}`,
          "bwrap denied /tmp",
        ],
      }),
      "utf8",
    );

    const reported = await executeCommandAsync({
      command: "report-harness-problems",
      workspaceDir: tmp,
      stage: "work-implementation",
      payloadFile: runResultFile,
    });
    assert.equal(reported.outputs["harness-problems"], "2");
    const reportedList = JSON.parse(
      reported.outputs["harness-problems-json"] ?? "[]",
    ) as string[];
    assert.deepEqual(reportedList, [
      "curl failed with [REDACTED]",
      "bwrap denied /tmp",
    ]);
    assert.equal(JSON.stringify(reported).includes(leakedToken), false);

    await executeCommandAsync({
      command: "emit-telemetry",
      workspaceDir: tmp,
      stage: "work-implementation",
      payload: {
        stage: "work-implementation",
        capability: "work-implementation",
        repository: "melodic-software/ci-workflows",
        taskResult: "failure",
        failureClass: "max-turns",
        stopReason: "max-turns",
        harnessProblemsCount: 2,
        harnessProblems: [
          `curl failed with ${leakedToken}`,
          "bwrap denied /tmp",
        ],
        otelOutputFile,
        lifecycleOutputFile,
      },
    });

    const validateSpan = createSchemaValidator("otel-span.schema.json");
    const validateLifecycle = createSchemaValidator(
      "lifecycle-event.schema.json",
    );
    const [spanRecord, lifecycleRecord] = readFileSync(otelOutputFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.equal(validateSpan(spanRecord), true);
    assert.equal(validateLifecycle(lifecycleRecord), true);

    const resourceSpans = spanRecord?.resourceSpans as Array<
      Record<string, unknown>
    >;
    const scopeSpans = (resourceSpans[0]?.scopeSpans ?? []) as Array<
      Record<string, unknown>
    >;
    const spans = (scopeSpans[0]?.spans ?? []) as Array<
      Record<string, unknown>
    >;
    const spanAttrs = new Map(
      (
        (spans[0]?.attributes as Array<{
          key: string;
          value: Record<string, unknown>;
        }>) ?? []
      ).map((attr) => [attr.key, attr.value]),
    );
    assert.deepEqual(spanAttrs.get("automation.harness_problems_count"), {
      intValue: "2",
    });

    const meta = lifecycleRecord?.dispatchMetadata as Record<string, unknown>;
    assert.equal(meta.harnessProblemsCount, 2);
    assert.deepEqual(meta.harnessProblems, [
      "curl failed with [REDACTED]",
      "bwrap denied /tmp",
    ]);
    assert.equal(
      readFileSync(lifecycleOutputFile, "utf8").includes(leakedToken),
      false,
    );

    const analyzed = await executeCommandAsync({
      command: "analyze-telemetry",
      workspaceDir: tmp,
      payload: {
        repository: "melodic-software/ci-workflows",
        lookbackDays: 14,
        samples: [
          {
            runId: "101",
            stageId: "work-implementation",
            status: "fail",
            harnessProblemsCount: 2,
            harnessProblems: [
              `curl failed with ${leakedToken}`,
              "bwrap denied /tmp",
            ],
          },
        ],
      },
    });
    assert.equal(analyzed.outputs["harness-problems-total"], "2");
    assert.equal(analyzed.outputs["recurring-harness-problems-failed"], "true");
    assert.match(
      analyzed.outputs["recurring-harness-problems-body"] ?? "",
      /work-implementation/u,
    );
    assert.equal(
      (analyzed.outputs["recurring-harness-problems-body"] ?? "").includes(
        leakedToken,
      ),
      false,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
