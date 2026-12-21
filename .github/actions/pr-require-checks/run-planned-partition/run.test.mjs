import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import {
  MAX_EXPRESSION_CHARS,
  resolvePartitionSuites,
  runPlannedPartition,
  validateMatrixPayload,
  validatePartitionSlug,
} from "./run.mjs";

describe("run-planned-partition", () => {
  test("validates semantic partition slugs and rejects malformed or long slugs", () => {
    for (const good of ["a", "guardrails", "planning-browser", "bash-2"]) {
      assert.equal(validatePartitionSlug(good), good);
    }
    for (const bad of [
      "",
      "-leading",
      "trailing-",
      "double--dash",
      "UpperCase",
      "under_score",
      "path/sep",
      "a".repeat(33),
    ]) {
      assert.throws(
        () => validatePartitionSlug(bad),
        /invalid partition slug/u,
      );
    }
  });

  test("validates compact matrix items and guards against empty arrays or oversized payloads", () => {
    const valid = validateMatrixPayload(
      JSON.stringify([
        { id: "guardrails", runner: "ubuntu-24.04", toolchains: ["node"] },
        {
          id: "planning-browser",
          runner: "ubuntu-24.04",
          toolchains: ["node", "playwright"],
        },
      ]),
    );
    assert.equal(valid.length, 2);

    assert.throws(() => validateMatrixPayload("[]"), /must be non-empty/u);
    assert.throws(
      () =>
        validateMatrixPayload(
          JSON.stringify([
            {
              id: "guardrails",
              runner: "ubuntu-24.04",
              toolchains: [],
              suites: ["should-live-in-artifact"],
            },
          ]),
        ),
      /unsupported key/u,
    );
    assert.throws(
      () =>
        validateMatrixPayload(
          JSON.stringify([
            { id: "dup", runner: "ubuntu-24.04", toolchains: [] },
            { id: "dup", runner: "ubuntu-24.04", toolchains: [] },
          ]),
        ),
      /duplicate partition id/u,
    );
    assert.throws(
      () => validateMatrixPayload("x".repeat(MAX_EXPRESSION_CHARS + 1)),
      /exceeds/u,
    );
  });

  test("resolves suites from schema v1 plan artifact file and runs command with --suites-from", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "planned-part-"));
    try {
      const planFile = path.join(tmpDir, "plan.json");
      writeFileSync(
        planFile,
        JSON.stringify({
          schemaVersion: 1,
          lane: "test-bash",
          partitions: [
            {
              id: "source-control",
              runner: "ubuntu-24.04",
              toolchains: ["node", "python"],
              suites: ["tests/a.test.sh", "tests/b.test.sh"],
            },
          ],
        }),
      );
      const outLog = path.join(tmpDir, "invoked.txt");
      const runnerScript = path.join(tmpDir, "runner.sh");
      writeFileSync(
        runnerScript,
        `#!/usr/bin/env bash
set -euo pipefail
printf 'ARGS=%s\\nID=%s\\nTC=%s\\n' "$*" "$PARTITION_ID" "$PARTITION_TOOLCHAINS" > "${outLog}"
cat "$2" >> "${outLog}"
`,
        { mode: 0o755 },
      );

      const res = runPlannedPartition({
        partitionId: "source-control",
        planFile,
        command: runnerScript,
        suitesArg: "--suites-from",
        runnerTemp: tmpDir,
      });
      assert.equal(res.status, 0);
      assert.equal(res.suiteCount, 2);
      assert.equal(res.toolchains, "node,python");
      const log = readFileSync(outLog, "utf8");
      assert.match(log, /ID=source-control/u);
      assert.match(log, /TC=node,python/u);
      assert.match(log, /tests\/a\.test\.sh\ntests\/b\.test\.sh/u);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("fails closed on empty suites, missing partition, or oversized inline plan-json", () => {
    assert.throws(
      () =>
        resolvePartitionSuites({
          partitionId: "empty-slice",
          planJson: JSON.stringify({ "empty-slice": [] }),
        }),
      /refusing empty partition/u,
    );
    assert.throws(
      () =>
        resolvePartitionSuites({
          partitionId: "missing-slice",
          planJson: JSON.stringify({ other: ["a.test.sh"] }),
        }),
      /not found in plan/u,
    );
    assert.throws(
      () =>
        resolvePartitionSuites({
          partitionId: "oversized",
          planJson: `{"oversized":["${"a".repeat(MAX_EXPRESSION_CHARS)}"]}`,
        }),
      /exceeds/u,
    );
  });
});
