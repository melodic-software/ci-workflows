import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { executeCommand, resolvePromptOrSchemaFile } from "./cli.mjs";

const BUNDLED_ROOT = path.resolve(import.meta.dirname, "..", "..", "..");

function makeTempDir() {
  return mkdtempSync(path.join(os.tmpdir(), "run-factory-core-"));
}

test("resolve-config returns org defaults when .factory.json is absent and applies overrides when present", () => {
  const dir = makeTempDir();
  try {
    const def = executeCommand({
      command: "resolve-config",
      workspaceDir: dir,
      stage: "code-review",
    });
    assert.equal(def.outputs["stage-enabled"], "true");
    assert.equal(def.outputs.model, "sonnet");
    assert.equal(
      def.outputs.prompt,
      "packages/factory-core/src/slices/pr-pipeline/code-review.md",
    );
    assert.equal(def.outputs["conwip-enabled"], "false");

    writeFileSync(
      path.join(dir, ".factory.json"),
      JSON.stringify({
        schemaVersion: 1,
        stages: { work: { enabled: true } },
        routing: {
          stages: {
            work: { model: "opus", maxTurns: 45, prePushSimplify: true },
          },
        },
        conveyor: { postMergeSimplifyEvery: 12 },
      }),
    );
    const custom = executeCommand({
      command: "resolve-config",
      workspaceDir: dir,
      stage: "work",
    });
    assert.equal(custom.outputs["stage-enabled"], "true");
    assert.equal(custom.outputs.model, "opus");
    assert.equal(custom.outputs["max-turns"], "45");
    assert.equal(custom.outputs["post-merge-simplify-every"], "12");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolve-prompt prefers consumer override, falls back to bundled default, and blocks traversal", () => {
  const dir = makeTempDir();
  try {
    const relPrompt =
      "packages/factory-core/src/slices/pr-pipeline/code-review.md";
    const bundled = resolvePromptOrSchemaFile(dir, BUNDLED_ROOT, relPrompt);
    assert.equal(bundled, path.join(BUNDLED_ROOT, relPrompt));

    const localDir = path.join(
      dir,
      "packages",
      "factory-core",
      "src",
      "slices",
      "pr-pipeline",
    );
    mkdirSync(localDir, { recursive: true });
    const overrideFile = path.join(localDir, "code-review.md");
    writeFileSync(overrideFile, "# Custom override\n");
    const overridden = resolvePromptOrSchemaFile(dir, BUNDLED_ROOT, relPrompt);
    assert.equal(overridden, overrideFile);

    const trustedOnly = resolvePromptOrSchemaFile(
      dir,
      BUNDLED_ROOT,
      relPrompt,
      {
        allowWorkspaceOverride: false,
      },
    );
    assert.equal(trustedOnly, path.join(BUNDLED_ROOT, relPrompt));

    const outsideDir = makeTempDir();
    try {
      const outsidePrompt = path.join(outsideDir, "evil.md");
      writeFileSync(outsidePrompt, "# Evil\n");
      symlinkSync(outsidePrompt, path.join(localDir, "symlink.md"));
      assert.throws(
        () =>
          resolvePromptOrSchemaFile(
            dir,
            BUNDLED_ROOT,
            "packages/factory-core/src/slices/pr-pipeline/symlink.md",
          ),
        /symlink path escapes root/u,
      );
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }

    assert.throws(
      () => resolvePromptOrSchemaFile(dir, BUNDLED_ROOT, "../secret.md"),
      /escapes root/u,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("policy subcommands evaluate merge-risk, wip-slots, bugbot-triage, and conwip cleanly", () => {
  const dir = makeTempDir();
  try {
    const riskFile = path.join(dir, "risk.json");
    writeFileSync(
      riskFile,
      JSON.stringify({
        files: [
          {
            filename: "docs/readme.md",
            additions: 5,
            deletions: 1,
            changes: 6,
          },
        ],
      }),
    );
    const risk = executeCommand({
      command: "score-merge-risk",
      workspaceDir: dir,
      payloadFile: riskFile,
    });
    assert.equal(risk.outputs["merge-risk-tier"], "low");
    assert.equal(risk.outputs["spec-verify-skip"], "true");

    const wipFile = path.join(dir, "wip.json");
    writeFileSync(
      wipFile,
      JSON.stringify({
        candidates: [{ number: 77, priority: "high", labels: [] }],
        activeWork: [],
        maxConcurrent: 2,
      }),
    );
    const wip = executeCommand({
      command: "allocate-wip-slots",
      workspaceDir: dir,
      payloadFile: wipFile,
    });
    assert.equal(wip.outputs["selected-issue"], "77");
    assert.equal(wip.outputs["slot-id"], "slot-1");

    const triageFile = path.join(dir, "triage.json");
    writeFileSync(
      triageFile,
      JSON.stringify({
        threads: [
          {
            id: "t1",
            authorLogin: "bugbot[bot]",
            authorType: "Bot",
            body: "nit: unused import",
            path: "src/a.mjs",
            isOutdated: true,
            resolved: false,
            severity: "nit",
          },
          {
            id: "t2",
            authorLogin: "bugbot[bot]",
            authorType: "Bot",
            body: "nit: SQL injection risk in auth handler",
            path: "src/auth.mjs",
            isOutdated: true,
            resolved: false,
            severity: "nit",
          },
        ],
      }),
    );
    const triage = executeCommand({
      command: "triage-bot-threads",
      workspaceDir: dir,
      payloadFile: triageFile,
    });
    assert.equal(triage.outputs["auto-resolve-ids"], '["t1"]');
    assert.equal(triage.outputs["escalate-human-ids"], '["t2"]');
    assert.equal(triage.outputs["invariant-protected-count"], "1");

    const conwipFile = path.join(dir, "conwip.json");
    writeFileSync(
      conwipFile,
      JSON.stringify({
        enabled: true,
        readyCount: 6,
        lowWater: 10,
        highWater: 25,
      }),
    );
    const conwip = executeCommand({
      command: "evaluate-conwip",
      workspaceDir: dir,
      payloadFile: conwipFile,
    });
    assert.equal(conwip.outputs["conwip-state"], "below-low");
    assert.equal(conwip.outputs["conwip-should-replenish"], "true");
    assert.equal(conwip.outputs["conwip-target-batch"], "19");

    const findingsFile = path.join(dir, "findings.json");
    writeFileSync(
      findingsFile,
      JSON.stringify({
        threshold: 2,
        scopeFiles: {
          ".out-of-scope/legacy.md": "ruleId: legacy-parser\n",
        },
        findings: [
          {
            id: "f1",
            ruleId: "missing-null-guard",
            category: "correctness",
            path: "src/a.mjs",
            message: "Guard null input",
          },
          {
            id: "f2",
            ruleId: "missing-null-guard",
            category: "correctness",
            path: "src/b.mjs",
            message: "Guard null input in b",
          },
          {
            id: "f3",
            ruleId: "legacy-parser",
            category: "correctness",
            path: "src/old.mjs",
            message: "Legacy parser warning",
          },
        ],
      }),
    );
    const aggregated = executeCommand({
      command: "aggregate-findings",
      workspaceDir: dir,
      payloadFile: findingsFile,
    });
    const parsedFindings = JSON.parse(aggregated.outputs["result-json"]);
    assert.equal(parsedFindings.proposals.length, 1);
    assert.equal(parsedFindings.proposals[0].ruleId, "missing-null-guard");
    assert.equal(parsedFindings.proposals[0].occurrenceCount, 2);
    assert.deepEqual(parsedFindings.suppressedOutOfScopeIds, ["f3"]);

    const disabledKbFile = path.join(dir, "findings-empty-kb.json");
    writeFileSync(
      disabledKbFile,
      JSON.stringify({
        threshold: 2,
        scopeMemoryPaths: [],
        scopeFiles: {
          ".out-of-scope/legacy.md": "ruleId: legacy-parser\n",
        },
        findings: [
          {
            id: "f3",
            ruleId: "legacy-parser",
            category: "correctness",
            path: "src/old.mjs",
            message: "Legacy parser warning",
          },
        ],
      }),
    );
    const disabledKb = executeCommand({
      command: "aggregate-findings",
      workspaceDir: dir,
      payloadFile: disabledKbFile,
    });
    assert.deepEqual(
      JSON.parse(disabledKb.outputs["result-json"]).suppressedOutOfScopeIds,
      [],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
