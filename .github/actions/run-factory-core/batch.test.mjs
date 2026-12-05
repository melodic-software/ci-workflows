import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { executeCommand, executeCommandAsync } from "./cli.mjs";

function makeTempDir() {
  return mkdtempSync(path.join(os.tmpdir(), "run-factory-core-batch-"));
}

test("batch executes multiple sync subcommands in one process and merges outputs", () => {
  const dir = makeTempDir();
  try {
    const batchFile = path.join(dir, "batch.json");
    writeFileSync(
      batchFile,
      JSON.stringify([
        {
          id: "trace",
          command: "derive-trace-context",
          stage: "work",
          payload: {
            runId: "42",
            runAttempt: "1",
            entityKind: "issue",
            entityId: "7",
          },
        },
        {
          id: "cfg",
          command: "resolve-config",
          stage: "code-review",
        },
        {
          id: "risk",
          command: "score-merge-risk",
          payload: {
            files: [
              {
                filename: "docs/readme.md",
                additions: 3,
                deletions: 1,
                changes: 4,
              },
            ],
          },
        },
      ]),
      "utf8",
    );

    const res = executeCommand({
      command: "batch",
      workspaceDir: dir,
      payloadFile: batchFile,
    });
    assert.match(res.outputs.traceparent, /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/u);
    assert.equal(res.outputs["stage-enabled"], "true");
    assert.equal(res.outputs.model, "sonnet");
    assert.equal(res.outputs["merge-risk-tier"], "low");

    const parsed = JSON.parse(res.outputs["result-json"]);
    assert.deepEqual(parsed.order, ["trace", "cfg", "risk"]);
    assert.equal(
      parsed.results.trace.outputs.traceparent,
      res.outputs.traceparent,
    );
    assert.equal(parsed.results.cfg.outputs.model, "sonnet");
    assert.equal(parsed.results.risk.outputs["merge-risk-tier"], "low");
    assert.match(res.summaryMarkdown, /Deterministic merge risk/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("executeCommandAsync batch supports mixed sync and async commands", async () => {
  const dir = makeTempDir();
  try {
    const otelFile = path.join(dir, "otel.jsonl");
    const batchFile = path.join(dir, "async-batch.json");
    writeFileSync(
      batchFile,
      JSON.stringify({
        steps: [
          { id: "cfg", command: "resolve-config", stage: "checks" },
          {
            id: "telemetry",
            command: "emit-telemetry",
            payload: {
              pipelineName: "factory-checks",
              stage: "checks",
              lane: "checks",
              taskResult: "success",
              runId: "99",
              runAttempt: "1",
              otelOutputFile: otelFile,
            },
          },
        ],
      }),
      "utf8",
    );

    const res = await executeCommandAsync({
      command: "batch",
      workspaceDir: dir,
      payloadFile: batchFile,
    });
    const parsed = JSON.parse(res.outputs["result-json"]);
    assert.deepEqual(parsed.order, ["cfg", "telemetry"]);
    assert.match(res.outputs.traceparent, /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/u);
    assert.equal(parsed.results.cfg.command, "resolve-config");
    assert.equal(parsed.results.telemetry.command, "emit-telemetry");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("batch rejects invalid payloads, duplicate ids, and nested batches", () => {
  const dir = makeTempDir();
  try {
    assert.throws(
      () =>
        executeCommand({
          command: "batch",
          workspaceDir: dir,
          payload: [{ id: "a", command: "batch" }],
        }),
      /nested batch/u,
    );
    assert.throws(
      () =>
        executeCommand({
          command: "batch",
          workspaceDir: dir,
          payload: [
            { id: "dup", command: "resolve-config" },
            { id: "dup", command: "resolve-config" },
          ],
        }),
      /duplicate batch step id/u,
    );
    assert.throws(
      () =>
        executeCommand({
          command: "batch",
          workspaceDir: dir,
          payload: "not-an-array",
        }),
      /must be a JSON array/u,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
