import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { executeCommandAsync } from "./cli.ts";

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("admit-work-items CLI evaluates FSM priorities, dependencies, holds, and CONWIP caps", async () => {
  const tmp = makeTempDir("cli-admit-");
  try {
    const res = await executeCommandAsync({
      command: "admit-work-items",
      workspaceDir: tmp,
      payload: {
        conwip: { enabled: true, lowWater: 1, highWater: 2, bypassTags: [] },
        openPullRequests: [{ number: 10, headRef: "automation/slot-1" }],
        candidates: [
          {
            number: 201,
            state: "open",
            priority: "high",
            workStatus: "agent-ready",
          },
          {
            number: 202,
            state: "open",
            priority: "critical",
            workStatus: "agent-ready",
            blockedByIds: ["201"],
          },
          {
            number: 203,
            state: "open",
            priority: "low",
            labels: ["needs-human"],
            workStatus: "agent-ready",
          },
        ],
      },
    });
    assert.equal(res.outputs["admitted-issue"], "201");
    assert.equal(res.outputs["slot-id"], "slot-2");
    assert.equal(res.outputs["admitted-count"], "1");
    assert.equal(res.outputs["blocked-count"], "1");
    assert.equal(res.outputs["reason-code"], "admitted-conwip-slot");
    assert.match(res.summaryMarkdown, /Admitted 1 work item/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("analyze-telemetry CLI emits validated telemetry-summary.v1.json and sticky report without LLMs", async () => {
  const tmp = makeTempDir("cli-telemetry-");
  try {
    const outFile = path.join(tmp, "telemetry-summary.v1.json");
    const res = await executeCommandAsync({
      command: "analyze-telemetry",
      workspaceDir: tmp,
      payload: {
        repository: "melodic-software/ci-workflows",
        lookbackDays: 7,
        windowEndIso: "2026-12-13T18:00:00Z",
        outputFile: outFile,
        calibrationOptions: {
          maxEffectiveFpRate: 0.05,
          minResolvedFlaggedSamples: 2,
        },
        samples: [
          {
            runId: "1",
            stageId: "implement-work-item",
            status: "fail",
            durationMs: 3000,
            failureClass: "auth",
            stopReason: "auth-failed",
          },
          {
            runId: "2",
            stageId: "merge-pull-request",
            status: "pass",
            durationMs: 400,
            mergedDeployment: true,
            leadTimeMs: 9000,
            semanticClassifier: {
              axis: "cost-risk",
              mode: "advisory",
              verdictStatus: "advisory-hold",
              resolution: "human-override",
            },
          },
          {
            runId: "3",
            stageId: "merge-risk-classifier",
            status: "pass",
            durationMs: 500,
            semanticClassifier: {
              axis: "cost-risk",
              mode: "advisory",
              verdictStatus: "advisory-hold",
              resolution: "human-changes-requested",
            },
          },
        ],
      },
    });
    assert.equal(res.outputs["runs-analyzed"], "3");
    assert.equal(res.outputs["remediations-count"], "2");
    const doc = JSON.parse(readFileSync(outFile, "utf8")) as {
      schemaVersion: number;
      remediations: readonly { remediationKind: string; id: string }[];
      semanticClassifierCalibration?: {
        effectiveFalsePositiveRate: number | null;
        blockedAxes: readonly string[];
      };
    };
    assert.equal(doc.schemaVersion, 1);
    assert.equal(doc.remediations[0]?.remediationKind, "harness-fix");
    assert.equal(doc.remediations[1]?.id, "rem-classifier-fp-cost-risk");
    assert.equal(
      doc.semanticClassifierCalibration?.effectiveFalsePositiveRate,
      0.5,
    );
    assert.deepEqual(doc.semanticClassifierCalibration?.blockedAxes, [
      "cost-risk",
    ]);
    assert.match(res.summaryMarkdown, /<!-- automation-analyze-telemetry -->/);
    assert.match(res.summaryMarkdown, /Semantic Classifier Calibration/u);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("simplify-code and tidy-code CLI subcommands plan targets, run D8 clone sensor, and validate outputs", async () => {
  const tmp = makeTempDir("cli-simplify-tidy-");
  try {
    const cfg = await executeCommandAsync({
      command: "resolve-config",
      workspaceDir: tmp,
      stage: "code-tidying",
    });
    assert.equal(cfg.outputs["stage-enabled"], "true");
    assert.match(cfg.outputs.prompt ?? "", /tidy\.md$/);

    const srcDir = path.join(tmp, "packages", "demo", "src");
    mkdirSync(srcDir, { recursive: true });
    const sharedBody = (name: string) => `
export function ${name}(limitCount, initialMs, seedArg) {
  let acc = initialMs;
  for (let idx = 0; idx < limitCount; idx += 1) {
    if (acc > 30000) {
      acc = 30000;
      break;
    }
    const delta = (seedArg + idx) % 5;
    if (delta === 0) {
      acc = acc * 2 + 125;
    } else {
      acc = acc * 2 + delta * 50;
    }
  }
  return acc;
}
`;
    writeFileSync(path.join(srcDir, "one.ts"), sharedBody("retryOne"), "utf8");
    writeFileSync(path.join(srcDir, "two.ts"), sharedBody("retryTwo"), "utf8");
    const contextFile = path.join(tmp, "tidy-context.json");

    const tidyPlan = await executeCommandAsync({
      command: "tidy-code",
      workspaceDir: tmp,
      payload: {
        mode: "plan",
        candidateAreas: ["packages/demo"],
        contextFile,
      },
    });
    assert.equal(tidyPlan.outputs["tidy-should-run"], "true");
    assert.equal(tidyPlan.outputs["tidy-mode"], "periodic-area");
    assert.equal(tidyPlan.outputs["advisory-clones-count"], "1");

    const intervalSimplify = await executeCommandAsync({
      command: "simplify-code",
      workspaceDir: tmp,
      payload: {
        mode: "plan",
        trigger: "post-merge-interval",
        hasPriorRun: false,
        hoursSinceLastRun: 0,
        changedFiles: ["packages/demo/src/one.ts"],
      },
    });
    assert.equal(intervalSimplify.outputs["simplify-should-run"], "true");
    assert.equal(
      intervalSimplify.outputs["simplify-trigger"],
      "post-merge-interval",
    );

    const cfgCadenceDir = path.join(tmp, "custom-cadence");
    mkdirSync(cfgCadenceDir, { recursive: true });
    writeFileSync(
      path.join(cfgCadenceDir, "automation.json"),
      JSON.stringify({
        schemaVersion: 1,
        simplification: { cadence: { kind: "interval-hours", threshold: 48 } },
      }),
      "utf8",
    );
    const preservedInterval = await executeCommandAsync({
      command: "simplify-code",
      workspaceDir: cfgCadenceDir,
      payload: {
        mode: "plan",
        hasPriorRun: true,
        hoursSinceLastRun: 1,
        mergesSinceLastRun: 5,
        commitsSinceLastRun: 5,
        changedFiles: ["packages/demo/src/one.ts"],
      },
    });
    assert.equal(preservedInterval.outputs["simplify-should-run"], "false");
    assert.match(
      preservedInterval.outputs["simplify-reason"] ?? "",
      /47h remaining/,
    );
    const ctx = JSON.parse(readFileSync(contextFile, "utf8")) as {
      advisory_clones: readonly { advisoryOnly: boolean }[];
    };
    assert.equal(ctx.advisory_clones.length, 1);
    assert.equal(ctx.advisory_clones[0]?.advisoryOnly, true);

    const prBodyFile = path.join(tmp, "pr-body.md");
    const stickyFile = path.join(tmp, "sticky.md");
    const evalSimplify = await executeCommandAsync({
      command: "simplify-code",
      workspaceDir: tmp,
      payload: {
        mode: "evaluate-result",
        hasPatchArtifact: true,
        headSha: "a".repeat(40),
        prBodyFile,
        stickyCommentFile: stickyFile,
        rawOutput: {
          status: "changes-proposed",
          commits_reviewed: 2,
          files_simplified: ["packages/demo/src/one.ts"],
          verification_command: "npm test",
          verification_passed: true,
          summary: "Deduplicated branch logic.",
        },
      },
    });
    assert.equal(evalSimplify.outputs["simplify-should-publish"], "true");
    assert.equal(evalSimplify.outputs["files-simplified-count"], "1");
    assert.ok(readFileSync(prBodyFile, "utf8").split("\n").length <= 40);
    assert.match(
      readFileSync(stickyFile, "utf8"),
      /<!-- automation-simplify-code -->/,
    );

    const evalTidy = await executeCommandAsync({
      command: "tidy-code",
      workspaceDir: tmp,
      payload: {
        mode: "evaluate-result",
        hasPatchArtifact: true,
        advisoryCloneCount: 1,
        rawOutput: {
          status: "changes-proposed",
          targets_reviewed: 1,
          files_tidied: ["packages/demo/src/two.ts"],
          verification_command: "npm test",
          verification_passed: false,
          summary: "Tests failed after tidying.",
        },
      },
    });
    assert.equal(evalTidy.outputs["tidy-should-publish"], "false");
    assert.equal(evalTidy.outputs.outcome, "failed");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
