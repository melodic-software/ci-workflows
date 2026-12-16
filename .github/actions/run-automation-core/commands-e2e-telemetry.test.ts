import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { executeCommandAsync } from "./cli.ts";

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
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
    assert.equal(
      Object.hasOwn(event.dispatchMetadata as object, "baseRef"),
      false,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
