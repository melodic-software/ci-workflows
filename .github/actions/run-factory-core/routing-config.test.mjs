import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { executeCommand } from "./cli.mjs";
import { DEFAULT_STAGE_ROUTING } from "./commands/shared.mjs";

function makeTempDir() {
  return mkdtempSync(path.join(os.tmpdir(), "run-factory-core-routing-"));
}

test("DEFAULT_STAGE_ROUTING aligns every stage with multi-agent capability tiers and effort escalation", () => {
  const dir = makeTempDir();
  try {
    const expected = [
      { stage: "intake", model: "sonnet", effort: "medium" },
      { stage: "dossier", model: "sonnet", effort: "medium" },
      { stage: "work", model: "opus", effort: "medium" },
      { stage: "code-review", model: "opus", effort: "high" },
      { stage: "security-review", model: "best", effort: "high" },
      { stage: "spec-verify", model: "opus", effort: "high" },
      { stage: "unblock", model: "opus", effort: "medium" },
      { stage: "sweep", model: "sonnet", effort: "medium" },
    ];
    for (const row of expected) {
      const res = executeCommand({
        command: "resolve-config",
        workspaceDir: dir,
        stage: row.stage,
      });
      assert.equal(
        res.outputs.model,
        row.model,
        `${row.stage} default model mismatch`,
      );
      assert.equal(
        res.outputs.effort,
        row.effort,
        `${row.stage} default effort mismatch`,
      );
    }
    assert.equal(DEFAULT_STAGE_ROUTING["security-review"].tier, "frontier");
    assert.equal(DEFAULT_STAGE_ROUTING["code-review"].tier, "strong");
    assert.equal(DEFAULT_STAGE_ROUTING["spec-verify"].tier, "strong");
    assert.equal(DEFAULT_STAGE_ROUTING.work.escalationEffort, "high");
    assert.equal(DEFAULT_STAGE_ROUTING.unblock.escalationEffort, "high");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolve-config escalates worker effort from medium to high on deterministic-failure without downgrading higher effort", () => {
  const dir = makeTempDir();
  try {
    for (const stage of ["work", "unblock"]) {
      const start = executeCommand({
        command: "resolve-config",
        workspaceDir: dir,
        stage,
      });
      assert.equal(start.outputs.effort, "medium");
      assert.equal(start.outputs["escalation-effort"], "high");
      assert.deepEqual(JSON.parse(start.outputs["escalate-on"]), [
        "deterministic-failure",
      ]);

      const escalated = executeCommand({
        command: "resolve-config",
        workspaceDir: dir,
        stage,
        payload: { failureReason: "deterministic-failure" },
      });
      assert.equal(escalated.outputs.effort, "high");

      const unmatched = executeCommand({
        command: "resolve-config",
        workspaceDir: dir,
        stage,
        payload: { failureReason: "unrelated-reason" },
      });
      assert.equal(unmatched.outputs.effort, "medium");

      const explicitFlag = executeCommand({
        command: "resolve-config",
        workspaceDir: dir,
        stage,
        payload: { escalate: true },
      });
      assert.equal(explicitFlag.outputs.effort, "high");
    }

    writeFileSync(
      path.join(dir, ".factory.json"),
      JSON.stringify({
        schemaVersion: 1,
        routing: {
          stages: {
            work: {
              model: "opus",
              effort: "max",
              escalateOn: ["deterministic-failure"],
            },
          },
        },
      }),
    );
    const maxKept = executeCommand({
      command: "resolve-config",
      workspaceDir: dir,
      stage: "work",
      payload: { failureReason: "deterministic-failure" },
    });
    assert.equal(maxKept.outputs.effort, "max");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolve-config fails closed when .factory.json configures haiku or a verifier weaker than work", () => {
  const dir = makeTempDir();
  try {
    writeFileSync(
      path.join(dir, ".factory.json"),
      JSON.stringify({
        schemaVersion: 1,
        routing: {
          stages: {
            intake: { model: "claude-haiku-4-5" },
          },
        },
      }),
    );
    assert.throws(
      () =>
        executeCommand({
          command: "resolve-config",
          workspaceDir: dir,
          stage: "intake",
        }),
      /routing-rubric\.md/u,
    );

    writeFileSync(
      path.join(dir, ".factory.json"),
      JSON.stringify({
        schemaVersion: 1,
        routing: {
          stages: {
            work: { model: "opus" },
            "code-review": { model: "sonnet" },
          },
        },
      }),
    );
    assert.throws(
      () =>
        executeCommand({
          command: "resolve-config",
          workspaceDir: dir,
          stage: "code-review",
        }),
      /verifier >= worker/u,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
