import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { buildTelemetryPayload } from "../publish-stage-telemetry/stage-payload.mjs";
import { executeCommandAsync } from "./cli.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..", "..");

test("publish-stage-telemetry and emit-telemetry thread leg-id into distinct shard spanIds and lane-outcome legId", async () => {
  const agentLegYaml = readFileSync(
    path.join(REPO_ROOT, ".github", "workflows", "_agent-leg.yml"),
    "utf8",
  );
  assert.match(agentLegYaml, /leg-id:\s*\$\{\{\s*inputs\.leg-id\s*\}\}/u);
  assert.match(
    agentLegYaml,
    /FACTORY_LEG_ID:\s*\$\{\{\s*inputs\.leg-id\s*\}\}/u,
  );

  const publishActionYaml = readFileSync(
    path.join(
      REPO_ROOT,
      ".github",
      "actions",
      "publish-stage-telemetry",
      "action.yml",
    ),
    "utf8",
  );
  assert.match(publishActionYaml, /^\s{2}leg-id:/mu);
  assert.match(publishActionYaml, /LEG_ID:\s*\$\{\{\s*inputs\.leg-id\s*\}\}/u);

  const tmp = mkdtempSync(path.join(os.tmpdir(), "telemetry-leg-id-"));
  try {
    const parentTraceparent = `00-${"a".repeat(32)}-${"b".repeat(16)}-01`;
    const emitShard = async (legId, durationMs) => {
      const payloadFile = path.join(tmp, `${legId}-payload.json`);
      const otelFile = path.join(tmp, `${legId}-telemetry.jsonl`);
      const staged = buildTelemetryPayload({
        PIPELINE_NAME: "agent-leg",
        TASK_NAME: "code-review",
        STAGE: "agent-leg",
        LANE: "code-review",
        LEG_ID: legId,
        TASK_RESULT: "success",
        PARENT_TRACEPARENT: parentTraceparent,
        RUN_ID: "55501",
        RUN_ATTEMPT: "1",
        JOB_ID: "run-agent-leg",
        CREDENTIAL: "REVIEWS_CLAUDE_API_KEY",
        DURATION_MS: String(durationMs),
        OTEL_FILE: otelFile,
      });
      assert.equal(staged.legId, legId);
      writeFileSync(payloadFile, JSON.stringify(staged), "utf8");
      const res = await executeCommandAsync({
        command: "emit-telemetry",
        workspaceDir: tmp,
        payloadFile,
      });
      const records = readFileSync(otelFile, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      return { res, records };
    };

    const shard1 = await emitShard("s1-api-key", 11_000);
    const shard2 = await emitShard("s2-api-key", 19_000);

    assert.equal(shard1.res.outputs["trace-id"], "a".repeat(32));
    assert.equal(shard2.res.outputs["trace-id"], "a".repeat(32));
    assert.notEqual(
      shard1.res.outputs["span-id"],
      shard2.res.outputs["span-id"],
    );

    const outcome1 = shard1.records.find((r) => r.kind === "lane-outcome");
    const outcome2 = shard2.records.find((r) => r.kind === "lane-outcome");
    assert.equal(outcome1?.legId, "s1-api-key");
    assert.equal(outcome2?.legId, "s2-api-key");
    assert.equal(outcome1?.spanId, shard1.res.outputs["span-id"]);
    assert.equal(outcome2?.spanId, shard2.res.outputs["span-id"]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
