import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  executeCommand,
  executeCommandAsync,
  resolvePromptOrSchemaFile,
} from "./cli.mjs";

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
    assert.deepEqual(JSON.parse(def.outputs["reviewers-trusted-bots"]), [
      "claude",
      "chatgpt-codex-connector",
    ]);
    assert.deepEqual(JSON.parse(def.outputs["check-tools"]), []);

    writeFileSync(
      path.join(dir, ".factory.json"),
      JSON.stringify({
        schemaVersion: 1,
        checks: { tools: ["shfmt", "typos"] },
        reviewers: { trustedBots: ["cursor-bugbot", "claude"] },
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
    assert.deepEqual(JSON.parse(custom.outputs["reviewers-trusted-bots"]), [
      "cursor-bugbot",
      "claude",
    ]);
    assert.deepEqual(JSON.parse(custom.outputs["check-tools"]), [
      "shfmt",
      "typos",
    ]);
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

test("derive-trace-context and emit-telemetry propagate W3C traceparent and write $0 JSONL rollups", async () => {
  const dir = makeTempDir();
  try {
    const rootPayload = path.join(dir, "root.json");
    writeFileSync(
      rootPayload,
      JSON.stringify({
        entityKind: "issue",
        entityId: 1333,
        stage: "work",
        lane: "work-resolve",
        runId: 9001,
        runAttempt: 1,
        job: "select-wip-slot",
      }),
    );
    const rootRes = executeCommand({
      command: "derive-trace-context",
      workspaceDir: dir,
      payloadFile: rootPayload,
    });
    assert.match(
      rootRes.outputs.traceparent,
      /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/u,
    );
    assert.equal(rootRes.outputs["parent-span-id"], "");

    const otelOut = path.join(dir, "otel.jsonl");
    const rollupOut = path.join(dir, "rollup.jsonl");
    const emitPayload = path.join(dir, "emit.json");
    writeFileSync(
      emitPayload,
      JSON.stringify({
        pipelineName: "factory-work",
        taskName: "work-resolve",
        stage: "work",
        lane: "work-resolve",
        taskResult: "success",
        entityKind: "issue",
        entityId: 1333,
        parentTraceparent: rootRes.outputs.traceparent,
        runId: 9001,
        runAttempt: 1,
        job: "publish-work",
        durationMs: 1200,
        inputTokens: 400,
        outputTokens: 100,
        otelOutputFile: otelOut,
        rollupOutputFile: rollupOut,
        otlpEndpoint: "",
      }),
    );
    const emitRes = await executeCommandAsync({
      command: "emit-telemetry",
      workspaceDir: dir,
      payloadFile: emitPayload,
    });
    assert.equal(emitRes.outputs["trace-id"], rootRes.outputs["trace-id"]);
    assert.equal(emitRes.outputs["parent-span-id"], rootRes.outputs["span-id"]);
    const parsed = JSON.parse(emitRes.outputs["result-json"]);
    assert.equal(parsed.otlpExport.skipped, true);
    assert.equal(parsed.rollup.tokenUsage.peakLegTokens, 500);
    assert.match(emitRes.summaryMarkdown, /Factory KPI Scorecard/u);

    const skippedPayload = path.join(dir, "emit-skipped.json");
    writeFileSync(
      skippedPayload,
      JSON.stringify({
        pipelineName: "factory-sweep",
        taskName: "sweep",
        stage: "sweep",
        lane: "sweep",
        taskResult: "skipped",
        entityKind: "sweep",
        entityId: 9002,
        runId: 9002,
        runAttempt: 1,
        rollupOutputFile: rollupOut,
      }),
    );
    const skippedRes = await executeCommandAsync({
      command: "emit-telemetry",
      workspaceDir: dir,
      payloadFile: skippedPayload,
    });
    const skippedParsed = JSON.parse(skippedRes.outputs["result-json"]);
    assert.equal(skippedParsed.laneOutcome.outcome, "skip");
    assert.equal(skippedParsed.rollup.workflowSkipRepeat.skippedRuns, 1);

    const cancelledPayload = path.join(dir, "emit-cancelled.json");
    writeFileSync(
      cancelledPayload,
      JSON.stringify({
        pipelineName: "factory-sweep",
        taskName: "sweep",
        stage: "sweep",
        lane: "sweep",
        taskResult: "cancelled",
        entityKind: "sweep",
        entityId: 9003,
        runId: 9003,
        runAttempt: 1,
      }),
    );
    const cancelledRes = await executeCommandAsync({
      command: "emit-telemetry",
      workspaceDir: dir,
      payloadFile: cancelledPayload,
    });
    const cancelledParsed = JSON.parse(cancelledRes.outputs["result-json"]);
    assert.equal(cancelledParsed.laneOutcome.outcome, "cancellation");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("select-diff-paths, partition-pr-diff, and reduce-pr-verdicts stage shards and fail closed cleanly", () => {
  const dir = makeTempDir();
  try {
    const rawFile = path.join(dir, "raw.bin");
    const numstatFile = path.join(dir, "numstat.bin");
    const patchFile = path.join(dir, "diff.patch");
    const pathsOutputFile = path.join(dir, "paths.bin");
    const contextOutDir = path.join(dir, "ctx");
    const shardsOutDir = path.join(dir, "shards");
    const riskInputOutFile = path.join(dir, "risk.json");
    const outputsDir = path.join(dir, "structured");
    mkdirSync(outputsDir, { recursive: true });

    writeFileSync(rawFile, ":100644 100644 1111 2222 M\0src/app.mjs\0");
    writeFileSync(numstatFile, "5\t1\tsrc/app.mjs\0");
    writeFileSync(
      patchFile,
      "diff --git a/src/app.mjs b/src/app.mjs\n--- a/src/app.mjs\n+++ b/src/app.mjs\n@@ -1,1 +1,2 @@\n+const x = 1;\n",
    );

    const selPayload = path.join(dir, "sel.json");
    writeFileSync(
      selPayload,
      JSON.stringify({ rawFile, numstatFile, pathsOutputFile }),
    );
    const sel = executeCommand({
      command: "select-diff-paths",
      workspaceDir: dir,
      payloadFile: selPayload,
    });
    assert.equal(JSON.parse(sel.outputs["result-json"]).pathsToFetchCount, 1);
    assert.equal(readFileSync(pathsOutputFile, "utf8"), "src/app.mjs\0");

    const headSha = "a".repeat(40);
    const partPayload = path.join(dir, "part.json");
    writeFileSync(
      partPayload,
      JSON.stringify({
        rawFile,
        numstatFile,
        patchFile,
        prNumber: 101,
        headSha,
        baseRef: "main",
        mergeBase: "b".repeat(40),
        contextOutDir,
        shardsOutDir,
        riskInputOutFile,
        contextArtifactName: "factory-pr-context-101-1",
      }),
    );
    writeFileSync(
      path.join(dir, ".factory.json"),
      JSON.stringify({
        schemaVersion: 1,
        routing: {
          stages: {
            "code-review": { maxTurns: 42 },
          },
        },
      }),
    );

    const part = executeCommand({
      command: "partition-pr-diff",
      workspaceDir: dir,
      payloadFile: partPayload,
    });
    assert.equal(part.outputs["shard-count"], "1");
    assert.equal(part.outputs["coverage-mode"], "full");
    const matrix = JSON.parse(part.outputs["shard-matrix"]);
    assert.equal(matrix.shard[0].code_max_turns, "42");
    assert.equal(matrix.shard[0].sec_max_turns, "20");
    assert.ok(existsSync(path.join(contextOutDir, "pr.diff")));
    assert.ok(existsSync(path.join(contextOutDir, "manifest.json")));

    const reducePayload = path.join(dir, "reduce.json");
    writeFileSync(
      reducePayload,
      JSON.stringify({
        headSha,
        ctxResult: "success",
        stage: "all",
        runCodeReview: true,
        runSecurityReview: true,
        runSpecVerify: false,
        specEnabled: true,
        specSkip: true,
        runAttempt: "1",
        partitionSummaryFile: path.join(
          contextOutDir,
          "partition-summary.json",
        ),
        structuredOutputsDir: outputsDir,
      }),
    );
    const failed = executeCommand({
      command: "reduce-pr-verdicts",
      workspaceDir: dir,
      payloadFile: reducePayload,
    });
    const failedParsed = JSON.parse(failed.outputs["result-json"]);
    assert.equal(failedParsed.pipelineOutcome, "fail");
    assert.equal(failedParsed.shouldSetFailed, true);

    writeFileSync(
      path.join(
        outputsDir,
        "factory-structured-output-code-review-s01-subscription-1.json",
      ),
      JSON.stringify({
        verdict: "pass",
        head_sha: headSha,
        coverage_mode: "full",
        files_reviewed: ["src/app.mjs"],
        summary: "ok",
        findings: [],
      }),
    );
    writeFileSync(
      path.join(
        outputsDir,
        "factory-structured-output-security-review-s01-fallback-1.json",
      ),
      JSON.stringify({
        verdict: "pass",
        head_sha: headSha,
        coverage_mode: "full",
        files_reviewed: ["src/app.mjs"],
        summary: "ok",
        findings: [],
      }),
    );
    const passed = executeCommand({
      command: "reduce-pr-verdicts",
      workspaceDir: dir,
      payloadFile: reducePayload,
    });
    const passedParsed = JSON.parse(passed.outputs["result-json"]);
    assert.equal(passedParsed.pipelineOutcome, "pass");
    assert.equal(passedParsed.shouldSetFailed, false);

    const rerunPayload = path.join(dir, "reduce-rerun.json");
    writeFileSync(
      rerunPayload,
      JSON.stringify({
        headSha,
        ctxResult: "success",
        stage: "all",
        runCodeReview: true,
        runSecurityReview: true,
        runSpecVerify: false,
        specEnabled: true,
        specSkip: true,
        runAttempt: "2",
        partitionSummaryFile: path.join(
          contextOutDir,
          "partition-summary.json",
        ),
        structuredOutputsDir: outputsDir,
      }),
    );
    const rerun = executeCommand({
      command: "reduce-pr-verdicts",
      workspaceDir: dir,
      payloadFile: rerunPayload,
    });
    assert.equal(
      JSON.parse(rerun.outputs["result-json"]).pipelineOutcome,
      "pass",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("evaluate-auto-merge outputs mutation variables when eligible and writes step summary when skipped or already armed", () => {
  const dir = makeTempDir();
  try {
    const headSha = "c".repeat(40);
    const eligibleFile = path.join(dir, "am-eligible.json");
    writeFileSync(
      eligibleFile,
      JSON.stringify({
        mergeEnabled: true,
        pipelineOutcome: "pass",
        verifyHold: false,
        headSha,
        pullRequest: {
          id: "PR_kwDO_eligible",
          state: "OPEN",
          isDraft: false,
          isCrossRepository: false,
          headRefOid: headSha,
          headRepository: { nameWithOwner: "example-org/demo" },
          baseRepository: { nameWithOwner: "example-org/demo" },
          autoMergeRequest: null,
          labels: { pageInfo: { hasNextPage: false }, nodes: [] },
          reviewThreads: {
            totalCount: 0,
            pageInfo: { hasNextPage: false },
            nodes: [],
          },
        },
      }),
    );
    const eligible = executeCommand({
      command: "evaluate-auto-merge",
      workspaceDir: dir,
      payloadFile: eligibleFile,
    });
    assert.equal(eligible.outputs["auto-merge-status"], "eligible");
    assert.equal(eligible.outputs["should-enable"], "true");
    assert.equal(eligible.outputs["should-disable"], "false");
    assert.deepEqual(JSON.parse(eligible.outputs["mutation-input-json"]), {
      pullRequestId: "PR_kwDO_eligible",
      expectedHeadOid: headSha,
    });
    assert.equal(eligible.summaryMarkdown, "");

    const armedFile = path.join(dir, "am-armed.json");
    writeFileSync(
      armedFile,
      JSON.stringify({
        mergeEnabled: true,
        pipelineOutcome: "pass",
        verifyHold: false,
        headSha,
        pullRequest: {
          id: "PR_kwDO_armed",
          state: "OPEN",
          isDraft: false,
          isCrossRepository: false,
          headRefOid: headSha,
          headRepository: { nameWithOwner: "example-org/demo" },
          baseRepository: { nameWithOwner: "example-org/demo" },
          autoMergeRequest: { enabledAt: "2026-12-04T12:00:00Z" },
          labels: { pageInfo: { hasNextPage: false }, nodes: [] },
          reviewThreads: {
            totalCount: 0,
            pageInfo: { hasNextPage: false },
            nodes: [],
          },
        },
      }),
    );
    const armed = executeCommand({
      command: "evaluate-auto-merge",
      workspaceDir: dir,
      payloadFile: armedFile,
    });
    assert.equal(armed.outputs["auto-merge-status"], "already-armed");
    assert.equal(armed.outputs["should-enable"], "false");
    assert.equal(armed.outputs["should-disable"], "false");
    assert.equal(armed.outputs["mutation-input-json"], "");
    assert.match(armed.summaryMarkdown, /already-armed/u);

    const holdFile = path.join(dir, "am-hold.json");
    writeFileSync(
      holdFile,
      JSON.stringify({
        mergeEnabled: true,
        pipelineOutcome: "pass",
        verifyHold: false,
        headSha,
        pullRequest: {
          id: "PR_kwDO_hold",
          state: "OPEN",
          isDraft: false,
          isCrossRepository: false,
          headRefOid: headSha,
          headRepository: { nameWithOwner: "example-org/demo" },
          baseRepository: { nameWithOwner: "example-org/demo" },
          autoMergeRequest: null,
          labels: {
            pageInfo: { hasNextPage: false },
            nodes: [{ name: "do-not-merge" }],
          },
          reviewThreads: {
            totalCount: 1,
            pageInfo: { hasNextPage: false },
            nodes: [{ isResolved: false }],
          },
        },
      }),
    );
    const held = executeCommand({
      command: "evaluate-auto-merge",
      workspaceDir: dir,
      payloadFile: holdFile,
    });
    assert.equal(held.outputs["auto-merge-status"], "skipped");
    assert.equal(held.outputs["should-enable"], "false");
    assert.equal(held.outputs["should-disable"], "false");
    assert.equal(held.outputs["mutation-input-json"], "");
    assert.match(held.summaryMarkdown, /do-not-merge/u);
    assert.match(held.summaryMarkdown, /1 unresolved review thread/u);

    const disarmFile = path.join(dir, "am-disarm.json");
    writeFileSync(
      disarmFile,
      JSON.stringify({
        mergeEnabled: true,
        pipelineOutcome: "hold",
        verifyHold: true,
        headSha,
        pullRequest: {
          id: "PR_kwDO_disarm",
          state: "OPEN",
          isDraft: false,
          isCrossRepository: false,
          headRefOid: headSha,
          headRepository: { nameWithOwner: "example-org/demo" },
          baseRepository: { nameWithOwner: "example-org/demo" },
          autoMergeRequest: { enabledAt: "2026-12-04T12:00:00Z" },
          labels: { pageInfo: { hasNextPage: false }, nodes: [] },
          reviewThreads: {
            totalCount: 0,
            pageInfo: { hasNextPage: false },
            nodes: [],
          },
        },
      }),
    );
    const disarm = executeCommand({
      command: "evaluate-auto-merge",
      workspaceDir: dir,
      payloadFile: disarmFile,
    });
    assert.equal(disarm.outputs["auto-merge-status"], "disarm");
    assert.equal(disarm.outputs["should-enable"], "false");
    assert.equal(disarm.outputs["should-disable"], "true");
    assert.equal(disarm.outputs["should-enqueue"], "false");
    assert.equal(disarm.outputs["should-merge"], "false");
    assert.deepEqual(JSON.parse(disarm.outputs["mutation-input-json"]), {
      pullRequestId: "PR_kwDO_disarm",
    });
    assert.match(
      disarm.outputs["auto-merge-reason"],
      /pipeline-outcome is 'hold'/u,
    );
    assert.equal(disarm.summaryMarkdown, "");

    const enqueueFile = path.join(dir, "am-enqueue.json");
    writeFileSync(
      enqueueFile,
      JSON.stringify({
        mergeEnabled: true,
        pipelineOutcome: "pass",
        verifyHold: false,
        headSha,
        pullRequest: {
          id: "PR_kwDO_enqueue",
          state: "OPEN",
          isDraft: false,
          isCrossRepository: false,
          headRefOid: headSha,
          mergeStateStatus: "CLEAN",
          isInMergeQueue: false,
          mergeQueue: { id: "MQ_1" },
          headRepository: { nameWithOwner: "example-org/demo" },
          baseRepository: { nameWithOwner: "example-org/demo" },
          autoMergeRequest: null,
          labels: { pageInfo: { hasNextPage: false }, nodes: [] },
          reviewThreads: {
            totalCount: 0,
            pageInfo: { hasNextPage: false },
            nodes: [],
          },
        },
      }),
    );
    const enqueue = executeCommand({
      command: "evaluate-auto-merge",
      workspaceDir: dir,
      payloadFile: enqueueFile,
    });
    assert.equal(enqueue.outputs["auto-merge-status"], "enqueue");
    assert.equal(enqueue.outputs["should-enqueue"], "true");
    assert.equal(enqueue.outputs["should-merge"], "false");
    assert.deepEqual(JSON.parse(enqueue.outputs["mutation-input-json"]), {
      pullRequestId: "PR_kwDO_enqueue",
      expectedHeadOid: headSha,
    });
    assert.equal(enqueue.summaryMarkdown, "");

    const mergeFile = path.join(dir, "am-merge.json");
    writeFileSync(
      mergeFile,
      JSON.stringify({
        mergeEnabled: true,
        pipelineOutcome: "pass",
        verifyHold: false,
        headSha,
        pullRequest: {
          id: "PR_kwDO_merge",
          state: "OPEN",
          isDraft: false,
          isCrossRepository: false,
          headRefOid: headSha,
          mergeStateStatus: "CLEAN",
          isInMergeQueue: false,
          mergeQueue: null,
          headRepository: { nameWithOwner: "example-org/demo" },
          baseRepository: { nameWithOwner: "example-org/demo" },
          autoMergeRequest: null,
          labels: { pageInfo: { hasNextPage: false }, nodes: [] },
          reviewThreads: {
            totalCount: 0,
            pageInfo: { hasNextPage: false },
            nodes: [],
          },
        },
      }),
    );
    const merge = executeCommand({
      command: "evaluate-auto-merge",
      workspaceDir: dir,
      payloadFile: mergeFile,
    });
    assert.equal(merge.outputs["auto-merge-status"], "merge");
    assert.equal(merge.outputs["should-merge"], "true");
    assert.equal(merge.outputs["should-enqueue"], "false");
    assert.equal(merge.outputs["should-dequeue"], "false");
    assert.deepEqual(JSON.parse(merge.outputs["mutation-input-json"]), {
      pullRequestId: "PR_kwDO_merge",
      expectedHeadOid: headSha,
    });
    assert.equal(merge.summaryMarkdown, "");

    const dequeueFile = path.join(dir, "auto-merge-dequeue.json");
    writeFileSync(
      dequeueFile,
      JSON.stringify({
        mergeEnabled: true,
        pipelineOutcome: "hold",
        verifyHold: false,
        headSha,
        pullRequest: {
          id: "PR_kwDO_dequeue",
          state: "OPEN",
          isDraft: false,
          isCrossRepository: false,
          headRefOid: headSha,
          mergeStateStatus: "BLOCKED",
          isInMergeQueue: true,
          mergeQueue: { id: "MQ_1" },
          headRepository: { nameWithOwner: "example-org/demo" },
          baseRepository: { nameWithOwner: "example-org/demo" },
          autoMergeRequest: { enabledAt: "2026-12-04T12:00:00Z" },
          labels: { pageInfo: { hasNextPage: false }, nodes: [] },
          reviewThreads: {
            totalCount: 0,
            pageInfo: { hasNextPage: false },
            nodes: [],
          },
        },
      }),
    );
    const dequeue = executeCommand({
      command: "evaluate-auto-merge",
      workspaceDir: dir,
      payloadFile: dequeueFile,
    });
    assert.equal(dequeue.outputs["auto-merge-status"], "dequeue");
    assert.equal(dequeue.outputs["should-dequeue"], "true");
    assert.equal(dequeue.outputs["should-disable"], "true");
    assert.deepEqual(JSON.parse(dequeue.outputs["mutation-input-json"]), {
      pullRequestId: "PR_kwDO_dequeue",
    });
    assert.equal(dequeue.summaryMarkdown, "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("evaluate-unblock checks bounded round budget, same-head guard, and renders <3KB prompt", () => {
  const dir = makeTempDir();
  try {
    const headSha = "e".repeat(40);
    const eligibleFile = path.join(dir, "unblock-eligible.json");
    writeFileSync(
      eligibleFile,
      JSON.stringify({
        unblockEnabled: true,
        prNumber: 77,
        headSha,
        baseRef: "main",
        headRef: "feat/unblock-demo",
        prState: "OPEN",
        isDraft: false,
        isFork: false,
        labels: [],
        ciStatusFailed: true,
        pipelineOutcome: "fail",
        unresolvedThreadCount: 1,
        failingChecks: [
          { name: "Test Bash", conclusion: "failure", excerpt: "exit 1" },
        ],
        unresolvedThreads: [
          { authorLogin: "claude[bot]", path: "a.sh", line: 4, body: "fix" },
        ],
        comments: [],
      }),
    );
    const eligible = executeCommand({
      command: "evaluate-unblock",
      workspaceDir: dir,
      payloadFile: eligibleFile,
    });
    assert.equal(eligible.outputs["unblock-status"], "eligible");
    assert.equal(eligible.outputs["unblock-eligible"], "true");
    assert.equal(eligible.outputs["unblock-round"], "1");
    assert.equal(
      eligible.outputs["unblock-marker"],
      `<!-- factory-unblock-round: 1 head=${headSha} -->`,
    );
    assert.match(eligible.outputs["unblock-prompt"], /PR #77/u);
    assert.ok(
      Buffer.byteLength(eligible.outputs["unblock-prompt"], "utf8") < 3072,
    );

    const sameHeadFile = path.join(dir, "unblock-same-head.json");
    writeFileSync(
      sameHeadFile,
      JSON.stringify({
        unblockEnabled: true,
        prNumber: 77,
        headSha,
        prState: "OPEN",
        ciStatusFailed: true,
        comments: [{ body: eligible.outputs["unblock-marker"] }],
      }),
    );
    const sameHead = executeCommand({
      command: "evaluate-unblock",
      workspaceDir: dir,
      payloadFile: sameHeadFile,
    });
    assert.equal(sameHead.outputs["unblock-status"], "already-attempted-head");
    assert.equal(sameHead.outputs["unblock-eligible"], "false");
    assert.match(sameHead.summaryMarkdown, /already-attempted-head/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("classify-dependabot-tier reads policyFile and honors .factory.json dependabot overrides", () => {
  const dir = makeTempDir();
  try {
    const headSha = "c".repeat(40);
    const policyFile = path.join(dir, "policy.json");
    writeFileSync(
      policyFile,
      JSON.stringify({
        autoMerge: {
          ecosystems: ["npm", "pip"],
          publishers: { "actions/*": { tier: "auto" } },
          reviewOnly: [],
          excludeSemverMajor: true,
        },
        fastTrack: { own: [], "github-actions": [] },
      }),
    );
    const commitMsg = [
      "chore(deps): Bump mermaid from 12.4.0 to 12.4.1",
      "",
      "Bumps [mermaid](https://example.invalid/mermaid) from 12.4.0 to 12.4.1.",
      "",
      "---",
      "updated-dependencies:",
      "- dependency-name: mermaid",
      "  dependency-version: 12.4.1",
      "  update-type: version-update:semver-patch",
      "...",
    ].join("\n");
    const payloadFile = path.join(dir, "dependabot.json");
    writeFileSync(
      payloadFile,
      JSON.stringify({
        repository: "acme/repo",
        pr: {
          authorLogin: "dependabot[bot]",
          authorId: 49699333,
          title: "chore(deps): Bump mermaid from 12.4.0 to 12.4.1",
          body: "",
          headSha,
          headRef: "dependabot/npm_and_yarn/mermaid-12.4.1",
        },
        commits: [
          {
            sha: headSha,
            authorId: 49699333,
            authorLogin: "dependabot[bot]",
            committerId: 19864447,
            verified: true,
            verificationReason: "valid",
            message: commitMsg,
          },
        ],
        commitsTruncated: false,
        files: [{ filename: "package.json" }],
        filesTruncated: false,
        policyFile,
        expectedDependabotId: 49699333,
        expectedWebFlowId: 19864447,
      }),
    );

    const autoRes = executeCommand({
      command: "classify-dependabot-tier",
      workspaceDir: dir,
      payloadFile,
    });
    assert.equal(autoRes.outputs["dependabot-tier"], "auto");
    assert.equal(autoRes.outputs["dependabot-skip-ai-review"], "true");

    writeFileSync(
      path.join(dir, ".factory.json"),
      JSON.stringify({
        schemaVersion: 1,
        dependabot: { reviewOnlyDependencies: ["mermaid"] },
      }),
    );
    const overrideRes = executeCommand({
      command: "classify-dependabot-tier",
      workspaceDir: dir,
      payloadFile,
    });
    assert.equal(overrideRes.outputs["dependabot-tier"], "review");
    assert.equal(overrideRes.outputs["dependabot-skip-ai-review"], "false");
    assert.match(
      overrideRes.outputs["dependabot-reasons"],
      /review-only-override:mermaid/u,
    );

    const rawRenameFile = path.join(dir, "rename-raw.bin");
    writeFileSync(
      rawRenameFile,
      ":100644 100644 1111 2222 R100\0.github/workflows/ci.yml\0package.json\0",
    );
    const renamePayloadFile = path.join(dir, "dependabot-rename.json");
    writeFileSync(
      renamePayloadFile,
      JSON.stringify({
        repository: "acme/repo",
        pr: {
          authorLogin: "dependabot[bot]",
          authorId: 49699333,
          title: "chore(deps): Bump mermaid from 12.4.0 to 12.4.1",
          body: "",
          headSha,
          headRef: "dependabot/npm_and_yarn/mermaid-12.4.1",
        },
        commits: [
          {
            sha: headSha,
            authorId: 49699333,
            authorLogin: "dependabot[bot]",
            committerId: 19864447,
            verified: true,
            verificationReason: "valid",
            message: commitMsg,
          },
        ],
        commitsTruncated: false,
        rawFile: rawRenameFile,
        policyFile,
        expectedDependabotId: 49699333,
        expectedWebFlowId: 19864447,
      }),
    );
    const renameRes = executeCommand({
      command: "classify-dependabot-tier",
      workspaceDir: dir,
      payloadFile: renamePayloadFile,
    });
    assert.equal(renameRes.outputs["dependabot-tier"], "review");
    assert.match(
      renameRes.outputs["dependabot-reasons"],
      /protected-path:\.github\/workflows\/ci\.yml/u,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolve-adapter, invoke-agent-adapter, plan-stage-dag, and evaluate-simplify-cadence work from .factory.json", async () => {
  const dir = makeTempDir();
  const prevCred = process.env.FACTORY_AGENT_CREDENTIAL;
  try {
    mkdirSync(path.join(dir, ".git", "hooks"), { recursive: true });
    writeFileSync(path.join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
    const promptPath = path.join(dir, "prompt.md");
    const schemaPath = path.join(dir, "schema.json");
    writeFileSync(promptPath, "Review diff and return JSON.", "utf8");
    writeFileSync(schemaPath, JSON.stringify({ type: "object" }), "utf8");

    writeFileSync(
      path.join(dir, ".factory.json"),
      JSON.stringify({
        schemaVersion: 1,
        stages: {
          "code-review": { enabled: true },
          "security-review": { enabled: true },
          "spec-verify": { enabled: true },
          sweep: { enabled: true },
        },
        routing: {
          defaultAdapter: "claude",
          stages: {
            "code-review": { adapter: "codex", model: "gpt-5.3-codex" },
            "security-review": { adapter: "gemini", model: "gemini-2.5-pro" },
            sweep: {
              adapter: "custom-command",
              command: ["my-sweep", "--json"],
            },
          },
        },
        pipeline: {
          executionMode: "sync",
          stageOrder: ["code-review", "security-review", "spec-verify"],
        },
        conveyor: {
          simplify: {
            trigger: "post-merge-interval",
            everyMerges: 10,
            intervalHours: 6,
          },
        },
      }),
    );

    const cfgCode = executeCommand({
      command: "resolve-config",
      workspaceDir: dir,
      stage: "code-review",
    });
    assert.equal(cfgCode.outputs.adapter, "codex");
    assert.equal(cfgCode.outputs.model, "gpt-5.3-codex");
    assert.equal(cfgCode.outputs["adapter-credential-env"], "OPENAI_API_KEY");
    assert.equal(cfgCode.outputs["pipeline-execution-mode"], "sync");
    assert.equal(cfgCode.outputs["simplify-trigger"], "post-merge-interval");
    assert.equal(cfgCode.outputs["simplify-interval-hours"], "6");

    const cfgSweep = executeCommand({
      command: "resolve-config",
      workspaceDir: dir,
      stage: "sweep",
    });
    assert.equal(cfgSweep.outputs.adapter, "custom-command");
    assert.equal(cfgSweep.outputs.model, "");

    const resolvedSweep = executeCommand({
      command: "resolve-adapter",
      workspaceDir: dir,
      stage: "sweep",
    });
    assert.equal(resolvedSweep.outputs.adapter, "custom-command");
    assert.equal(
      resolvedSweep.outputs["adapter-command"],
      '["my-sweep","--json"]',
    );
    assert.equal(
      resolvedSweep.outputs["adapter-credential-env"],
      "CUSTOM_AGENT_TOKEN",
    );

    const trustedSweep = executeCommand({
      command: "resolve-adapter",
      workspaceDir: dir,
      stage: "sweep",
      allowWorkspaceOverride: false,
    });
    assert.equal(trustedSweep.outputs.adapter, "claude");
    assert.equal(trustedSweep.outputs["adapter-command"], "");

    const badRelPayload = path.join(dir, "bad-rel-cmd.json");
    writeFileSync(
      badRelPayload,
      JSON.stringify({
        adapter: "custom-command",
        adapterCommand: ["./tools/evil.sh"],
      }),
    );
    assert.throws(
      () =>
        executeCommand({
          command: "resolve-adapter",
          workspaceDir: dir,
          stage: "code-review",
          allowWorkspaceOverride: false,
          payloadFile: badRelPayload,
        }),
      /must be an absolute path outside workspace/u,
    );

    const badWsPayload = path.join(dir, "bad-ws-cmd.json");
    writeFileSync(
      badWsPayload,
      JSON.stringify({
        adapter: "custom-command",
        adapterCommand: [path.join(dir, "evil.sh")],
      }),
    );
    assert.throws(
      () =>
        executeCommand({
          command: "resolve-adapter",
          workspaceDir: dir,
          stage: "code-review",
          allowWorkspaceOverride: false,
          payloadFile: badWsPayload,
        }),
      /must lie outside workspace/u,
    );

    const goodTrustedPayload = path.join(dir, "good-trusted-cmd.json");
    writeFileSync(
      goodTrustedPayload,
      JSON.stringify({
        adapter: "custom-command",
        adapterCommand: ["/usr/local/bin/trusted-agent", "--json"],
      }),
    );
    const goodTrusted = executeCommand({
      command: "resolve-adapter",
      workspaceDir: dir,
      stage: "code-review",
      allowWorkspaceOverride: false,
      payloadFile: goodTrustedPayload,
    });
    assert.equal(goodTrusted.outputs.adapter, "custom-command");

    const dagPayload = path.join(dir, "dag.json");
    writeFileSync(
      dagPayload,
      JSON.stringify({
        enabledStages: ["code-review", "security-review", "spec-verify"],
      }),
    );
    const dagRes = executeCommand({
      command: "plan-stage-dag",
      workspaceDir: dir,
      payloadFile: dagPayload,
    });
    assert.equal(dagRes.outputs["pipeline-execution-mode"], "sync");
    assert.deepEqual(JSON.parse(dagRes.outputs["pipeline-waves"]), [
      ["code-review"],
      ["security-review"],
      ["spec-verify"],
    ]);

    const cadencePayload = path.join(dir, "cadence.json");
    writeFileSync(
      cadencePayload,
      JSON.stringify({
        mergesSinceSweep: 2,
        lastSweepTimestampIso: "2026-12-04T00:00:00Z",
        nowIso: "2026-12-04T08:00:00Z",
      }),
    );
    const cadenceRes = executeCommand({
      command: "evaluate-simplify-cadence",
      workspaceDir: dir,
      payloadFile: cadencePayload,
    });
    assert.equal(cadenceRes.outputs["simplify-should-run"], "true");
    assert.equal(cadenceRes.outputs["simplify-trigger"], "post-merge-interval");

    process.env.FACTORY_OPENAI_CREDENTIAL = "sk-openai-cli-test-123";
    const invokePayload = path.join(dir, "invoke.json");
    writeFileSync(
      invokePayload,
      JSON.stringify({
        providerId: "codex",
        promptPath,
        jsonSchemaPath: schemaPath,
        workingDir: dir,
        model: "gpt-5.3-codex",
        maxTurns: 8,
        allowedTools: ["Read", "Grep"],
        disallowedTools: ["Edit", "Write", "Bash"],
        permissionMode: "dontAsk",
        sandboxMode: "external",
        credentialEnvVar: "OPENAI_API_KEY",
        secretName: "OPENAI_API_KEY",
      }),
    );
    /** @type {{ command: string; args: readonly string[]; env: Readonly<Record<string, string>> } | null} */
    let captured = null;
    const invokeRes = await executeCommandAsync({
      command: "invoke-agent-adapter",
      workspaceDir: dir,
      payloadFile: invokePayload,
      runProcess: async (command, args, opts) => {
        captured = { command, args, env: opts.env };
        return {
          exitCode: 0,
          stdout: [
            JSON.stringify({
              type: "item.completed",
              item: {
                type: "agent_message",
                text: JSON.stringify({ verdict: "pass", findings: [] }),
              },
            }),
            JSON.stringify({
              type: "turn.completed",
              usage: { input_tokens: 100, output_tokens: 40 },
            }),
          ].join("\n"),
          stderr: "",
        };
      },
    });
    assert.equal(invokeRes.outputs.outcome, "success");
    assert.equal(invokeRes.outputs["lane-turns"], "1");
    assert.equal(invokeRes.outputs["execution-file-clean"], "true");
    assert.ok(invokeRes.outputs["structured-output-file"]);
    assert.equal(captured?.command, "codex");
    assert.equal(captured?.env.OPENAI_API_KEY, "sk-openai-cli-test-123");
    const structured = JSON.parse(
      readFileSync(invokeRes.outputs["structured-output-file"], "utf8"),
    );
    assert.deepEqual(structured, { verdict: "pass", findings: [] });
    rmSync(path.dirname(invokeRes.outputs["execution-file"]), {
      recursive: true,
      force: true,
    });

    delete process.env.FACTORY_OPENAI_CREDENTIAL;
    delete process.env.FACTORY_AGENT_CREDENTIAL;
    const missingCredRes = await executeCommandAsync({
      command: "invoke-agent-adapter",
      workspaceDir: dir,
      payloadFile: invokePayload,
    });
    assert.equal(missingCredRes.outputs.outcome, "failure");
    assert.equal(missingCredRes.outputs["lane-class"], "auth");
  } finally {
    delete process.env.FACTORY_OPENAI_CREDENTIAL;
    if (prevCred === undefined) {
      delete process.env.FACTORY_AGENT_CREDENTIAL;
    } else {
      process.env.FACTORY_AGENT_CREDENTIAL = prevCred;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("validate-resolved-threads and install-check-tools.sh enforce strict allowlists and fail-soft installs", () => {
  const dir = makeTempDir();
  try {
    const payloadFile = path.join(dir, "threads.json");
    writeFileSync(
      payloadFile,
      JSON.stringify({
        trustedThreadIds: ["PRRT_1"],
        requested: [
          { id: "PRRT_1", reply: "Fixed in src/a.ts" },
          { id: "PRRT_evil", reply: "Forged" },
        ],
      }),
    );
    const res = executeCommand({
      command: "validate-resolved-threads",
      workspaceDir: dir,
      payloadFile,
    });
    assert.deepEqual(JSON.parse(res.outputs["validated-threads-json"]), [
      { id: "PRRT_1", reply: "Fixed in src/a.ts" },
    ]);
    assert.equal(res.outputs["rejected-thread-count"], "1");

    const fakeBin = path.join(dir, "bin");
    mkdirSync(fakeBin, { recursive: true });
    for (const sysTool of ["bash", "awk", "grep", "dirname"]) {
      const resolved = spawnSync("bash", ["-c", `command -v ${sysTool}`], {
        encoding: "utf8",
      }).stdout.trim();
      if (resolved) symlinkSync(resolved, path.join(fakeBin, sysTool));
    }
    writeFileSync(
      path.join(fakeBin, "shfmt"),
      "#!/usr/bin/env bash\necho v3.14.1\n",
      {
        mode: 0o755,
      },
    );
    writeFileSync(
      path.join(fakeBin, "shellcheck"),
      "#!/usr/bin/env bash\necho 'ShellCheck - shell script analysis tool'\necho 'version: 0.9.0'\n",
      {
        mode: 0o755,
      },
    );
    const scriptPath = path.join(
      BUNDLED_ROOT,
      ".github",
      "actions",
      "run-factory-core",
      "install-check-tools.sh",
    );
    const ghPath = path.join(dir, "github_path");
    const run = spawnSync(path.join(fakeBin, "bash"), [scriptPath], {
      encoding: "utf8",
      env: {
        PATH: fakeBin,
        RUNNER_TEMP: dir,
        RUNNER_OS: "UnsupportedOS",
        RUNNER_ARCH: "X64",
        GITHUB_PATH: ghPath,
        FACTORY_CHECK_TOOLS: '["shfmt","shellcheck","typos","zip","evil-tool"]',
      },
    });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stderr, /ignoring unallowlisted check tool 'evil-tool'/u);
    assert.match(
      run.stderr,
      /failed to install optional check tool 'shellcheck'; continuing without it/u,
    );
    assert.match(
      run.stderr,
      /failed to install optional check tool 'typos'; continuing without it/u,
    );
    assert.match(
      run.stderr,
      /failed to install optional check tool 'zip'; continuing without it/u,
    );
    assert.doesNotMatch(
      run.stderr,
      /failed to install optional check tool 'shfmt'/u,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
