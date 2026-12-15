import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { loadPrVerdictArtifacts } from "./commands/pr-verdict-artifacts.mjs";

test("loadPrVerdictArtifacts keeps an other leg over a later leg's limit stop in the same attempt", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "verdict-classes-"));
  try {
    for (const [name, legs, expected] of [
      [
        "refused",
        { "subscription-2": "other", "fallback-2": "rate-limit" },
        "other",
      ],
      [
        "older",
        { "subscription-1": "other", "fallback-2": "rate-limit" },
        "rate-limit",
      ],
      [
        "limits",
        { "subscription-2": "credit-stop", "fallback-2": "rate-limit" },
        "rate-limit",
      ],
    ]) {
      const otelDir = path.join(tmp, name);
      for (const [leg, failureClass] of Object.entries(legs)) {
        const dir = path.join(otelDir, `factory-otel-code-review-s01-${leg}`);
        mkdirSync(dir, { recursive: true });
        writeFileSync(
          path.join(dir, "telemetry.jsonl"),
          `${JSON.stringify({ failureClass })}\n`,
        );
      }
      const loaded = loadPrVerdictArtifacts({
        shards: [{ id: "01", shardId: "s01" }],
        outputsDir: "",
        otelDir,
        runAttempt: "2",
      });
      assert.equal(loaded.codeShardFailureClasses.s01, expected, name);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
