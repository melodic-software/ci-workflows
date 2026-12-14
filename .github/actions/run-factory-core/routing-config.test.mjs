import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { executeCommand } from "./cli.mjs";
import { DEFAULT_STAGE_ROUTING, writeOutputs } from "./commands/shared.mjs";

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

test("resolve-config uses vendor-neutral tier mapping for non-Claude adapters and rejects cross-vendor alias leaks", () => {
  const dir = makeTempDir();
  try {
    const stages = [
      "intake",
      "dossier",
      "work",
      "code-review",
      "security-review",
      "spec-verify",
      "unblock",
      "sweep",
    ];
    for (const defaultAdapter of ["codex", "gemini"]) {
      writeFileSync(
        path.join(dir, ".factory.json"),
        JSON.stringify({
          schemaVersion: 1,
          routing: { defaultAdapter },
        }),
      );
      for (const stage of stages) {
        const res = executeCommand({
          command: "resolve-config",
          workspaceDir: dir,
          stage,
          payload: { failureReason: "deterministic-failure", escalate: true },
        });
        assert.equal(res.outputs.adapter, defaultAdapter);
        assert.equal(
          res.outputs.model,
          "",
          `${defaultAdapter}/${stage} must omit model instead of leaking Claude aliases`,
        );
        assert.equal(
          res.outputs.effort,
          "",
          `${defaultAdapter}/${stage} must omit effort instead of leaking Claude effort`,
        );
        assert.equal(res.outputs["escalation-effort"], "");
      }
    }

    writeFileSync(
      path.join(dir, ".factory.json"),
      JSON.stringify({
        schemaVersion: 1,
        routing: {
          defaultAdapter: "claude",
          stages: {
            "code-review": { adapter: "codex", model: "gpt-5.3-codex" },
            "security-review": { adapter: "gemini", model: "gemini-2.5-pro" },
            sweep: {
              adapter: "custom-command",
              command: ["my-sweep", "--json"],
              model: "local-v1",
            },
          },
        },
      }),
    );
    const codexExplicit = executeCommand({
      command: "resolve-config",
      workspaceDir: dir,
      stage: "code-review",
    });
    assert.equal(codexExplicit.outputs.adapter, "codex");
    assert.equal(codexExplicit.outputs.model, "gpt-5.3-codex");
    assert.equal(codexExplicit.outputs.effort, "");

    const geminiExplicit = executeCommand({
      command: "resolve-config",
      workspaceDir: dir,
      stage: "security-review",
    });
    assert.equal(geminiExplicit.outputs.adapter, "gemini");
    assert.equal(geminiExplicit.outputs.model, "gemini-2.5-pro");
    assert.equal(geminiExplicit.outputs.effort, "");

    const customExplicit = executeCommand({
      command: "resolve-config",
      workspaceDir: dir,
      stage: "sweep",
    });
    assert.equal(customExplicit.outputs.adapter, "custom-command");
    assert.equal(customExplicit.outputs.model, "local-v1");
    assert.equal(customExplicit.outputs.effort, "");

    for (const leaked of [
      { adapter: "codex", model: "opus" },
      { adapter: "gemini", model: "best" },
      { adapter: "custom-command", command: ["my-agent"], model: "sonnet" },
    ]) {
      writeFileSync(
        path.join(dir, ".factory.json"),
        JSON.stringify({
          schemaVersion: 1,
          routing: { stages: { work: leaked } },
        }),
      );
      assert.throws(
        () =>
          executeCommand({
            command: "resolve-config",
            workspaceDir: dir,
            stage: "work",
          }),
        /Claude alias\/model/u,
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolve-config and batch auto-promote stale verifiers with warning when promoteStaleVerifiers is true", () => {
  const dir = makeTempDir();
  try {
    writeFileSync(
      path.join(dir, ".factory.json"),
      JSON.stringify({
        schemaVersion: 1,
        routing: {
          stages: {
            work: { model: "opus" },
            "code-review": { model: "sonnet" },
            "security-review": { model: "sonnet" },
          },
        },
      }),
    );

    const warnings = [];
    const batchRes = executeCommand({
      command: "batch",
      workspaceDir: dir,
      promoteStaleVerifiers: true,
      warn: (msg) => warnings.push(msg),
      payload: [
        { id: "code", command: "resolve-config", stage: "code-review" },
        { id: "sec", command: "resolve-config", stage: "security-review" },
        { id: "merge", command: "resolve-config", stage: "merge" },
      ],
    });
    const parsed = JSON.parse(batchRes.outputs["result-json"]);
    assert.equal(parsed.results.code.outputs.model, "opus");
    assert.equal(parsed.results.sec.outputs.model, "opus");
    assert.equal(warnings.length, 2);
    assert.match(warnings[0], /Auto-promoted stale base/u);
    assert.match(warnings[0], /code-review/u);
    assert.match(warnings[1], /security-review/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("writeOutputs keeps a value that contains a guessed delimiter in one output", () => {
  const dir = makeTempDir();
  try {
    const file = path.join(dir, "output");
    const value = `log\nEOF_prompt_${process.pid}\nround=1\nEOF_prompt_1`;
    writeOutputs({ prompt: value }, file);
    writeOutputs({ prompt: value }, file);
    const written = readFileSync(file, "utf8");
    const [first, second] = [...written.matchAll(/^prompt<<(.+)$/gmu)].map(
      (match) => match[1],
    );
    assert.notEqual(first, second);
    assert.equal(
      written,
      [first, second]
        .map((delimiter) => `prompt<<${delimiter}\n${value}\n${delimiter}\n`)
        .join(""),
    );
    assert.ok(!value.includes(String(first)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
