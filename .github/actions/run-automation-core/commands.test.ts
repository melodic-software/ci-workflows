import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { sanitizeJudgeProvenance } from "#automation-core";
import { redactSensitiveTokens } from "#automation-core/runtime";

import { buildStepContext, finalizeBatchResult, readBatchSteps } from "./commands/batch.ts";
import { handleAwaitCodexFallback } from "./commands/codex-fallback-wait.ts";
import {
  MAX_HARNESS_PROBLEMS,
  readHarnessProblems,
  sanitizeHarnessProblemLine,
} from "./commands/harness-problems.ts";
import { loadPrVerdictArtifacts } from "./commands/pr-verdict-artifacts.ts";
import { zeroTurnErrorLines } from "./commands/zero-turn-log.ts";

test("batch helpers validate steps, build child context, and merge non-result outputs", () => {
  const steps = readBatchSteps("", [
    { id: "a", command: "resolve-config", stage: "work-triage" },
    { id: "b", command: "resolve-prompt", promptFile: "p.md" },
  ]);
  assert.equal(steps.length, 2);
  const firstStep = steps[0];
  assert.ok(firstStep);
  const child = buildStepContext(
    {
      command: "batch",
      workspaceDir: "/repo",
      bundledRoot: "/repo",
      configPath: "automation.json",
      stage: "",
      promptFile: "",
      jsonSchemaFile: "",
      allowWorkspaceOverride: true,
      payloadFile: "",
    },
    firstStep,
  );
  assert.equal(child.stage, "work-triage");
  const finalized = finalizeBatchResult([
    {
      id: "a",
      command: "resolve-config",
      outputs: { "result-json": "{}", model: "claude-opus" },
      summaryMarkdown: "### A",
    },
    {
      id: "b",
      command: "resolve-prompt",
      outputs: {
        "result-json": "{}",
        model: "claude-sonnet",
        "resolved-prompt-file": "/p.md",
      },
      summaryMarkdown: "",
    },
  ]);
  assert.equal(finalized.outputs.model, "claude-sonnet");
  assert.equal(finalized.outputs["a-model"], "claude-opus");
  assert.equal(finalized.outputs["b-model"], "claude-sonnet");
  assert.equal(finalized.outputs["resolved-prompt-file"], "/p.md");
  assert.equal(finalized.outputs["b-resolved-prompt-file"], "/p.md");
  assert.match(finalized.summaryMarkdown, /^### A\n$/);
});

test("batch steps run under their trimmed id and command", () => {
  assert.deepEqual(
    readBatchSteps("", [{ id: " a ", command: " resolve-config\n", stage: "work-triage" }]),
    [{ id: "a", command: "resolve-config", stage: "work-triage" }],
  );
});

test("a batch keeps a step's request to always write its summary", () => {
  const step = { command: "resolve-config", outputs: {}, summaryMarkdown: "x" };
  const alwaysSummarize = (flags: readonly boolean[]) =>
    finalizeBatchResult(
      flags.map((flag, index) => ({
        ...step,
        id: `step-${index}`,
        alwaysSummarize: flag,
      })),
    ).alwaysSummarize;
  assert.equal(alwaysSummarize([false, true]), true);
  assert.equal(alwaysSummarize([false, false]), false);
});

test("readHarnessProblems strips control/BiDi characters and enforces item & char limits", () => {
  const items = Array.from({ length: MAX_HARNESS_PROBLEMS + 3 }, (_, idx) =>
    idx === 0 ? `bad\u202E text ${"x".repeat(350)}` : `problem-${idx}`,
  );
  const parsed = readHarnessProblems({ harness_problems: items });
  assert.equal(parsed.length, MAX_HARNESS_PROBLEMS);
  assert.equal(parsed[0]?.length, 300);
  assert.ok(!parsed[0]?.includes("\u202E"));
});

const filler = (length: number) => "Ab1".repeat(length).slice(0, length);

test("readHarnessProblems applies the shared token rules", () => {
  const jwt = [`eyJ${filler(20)}`, filler(30), filler(20)].join(".");
  const url = `https://user:${filler(12)}@host.example/x`;
  for (const [raw, expected] of [
    [`a ${jwt} b`, "a [REDACTED] b"],
    [`a ghs_1234567_${jwt} b`, "a [REDACTED] b"],
    [`a ${["xoxb", filler(12), filler(24)].join("-")} b`, "a [REDACTED] b"],
    [`a ${["xapp", "1", filler(30)].join("-")} b`, "a [REDACTED] b"],
    [`a ${["xoxc", filler(30)].join("-")} b`, "a [REDACTED] b"],
    [`a ${["xoxd", filler(30)].join("-")} b`, "a [REDACTED] b"],
    [`a ya29.${filler(30)} b`, "a [REDACTED] b"],
    [`a ${url} b`, "a https://user:[REDACTED]@host.example/x b"],
    [`a g\u200Bhp_${filler(36)} b`, "a [REDACTED] b"],
    [`a g\uFE0Fhp_${filler(36)} b`, "a [REDACTED] b"],
    [`a Bearer\n${filler(24)} b`, "a Bearer [REDACTED] b"],
    [`a sk-${filler(8)} b`, "a [REDACTED] b"],
    [`a AIza${filler(20)} b`, "a [REDACTED] b"],
    [`a xoxb-${filler(20)}-AIza${filler(6)}_${filler(14)} b`, "a [REDACTED] b"],
    [`a Bearer\u00a0${filler(8)} b`, "a Bearer [REDACTED] b"],
    [`a Bearer ${filler(20)}/Bearer ${filler(20)} b`, "a Bearer [REDACTED]Bearer [REDACTED] b"],
    [`a Bearer ab.ghp_${filler(36)}-${filler(20)} b`, "a Bearer [REDACTED] b"],
    [`a Bearer authorization=Bearer ${filler(20)} b`, "a Bearer [REDACTED]Bearer [REDACTED] b"],
  ]) {
    assert.deepEqual(readHarnessProblems({ harness_problems: [raw] }), [expected]);
  }
  const ordinary = `checkout of ${"0123abcd".repeat(5)} from https://github.com/a/b failed; mail a@b.example`;
  assert.deepEqual(readHarnessProblems({ harness_problems: [ordinary] }), [ordinary]);
});

test("readHarnessProblems redacts a token next to or split by an invisible character", () => {
  const long = filler(36);
  const akia = `AKIA${"A1".repeat(8)}`;
  for (const mark of ["\u200B", "\u202E", "\uFEFF", "\u2060", "\u00AD", "\uFE0F"]) {
    for (const [raw, expected] of [
      ...[
        `ghp_${long}`,
        `ghs_${long}`,
        `github_pat_${long}`,
        `sk-${filler(8)}`,
        akia,
        `AIza${filler(20)}`,
      ].map((token) => [`token${mark}${token} b`, "token [REDACTED] b"]),
      [`token${mark}Bearer ${long} b`, "tokenBearer [REDACTED] b"],
      [`a ${akia}${mark}next b`, "a [REDACTED] b"],
      [`a Bearer${mark}${filler(24)} b`, "a Bearer [REDACTED] b"],
      [`a ghp_${filler(9)}${mark}${filler(27)} b`, "a [REDACTED] b"],
      [`a sk-${filler(9)}-${mark}${filler(27)} b`, "a [REDACTED] b"],
      [`a x-access-token:ab!${mark}cd!${mark}ef@host b`, "a x-access-token:[REDACTED]@host b"],
      [`a https://user:pw${mark}ghp_${long}@host b`, "a https://user:[REDACTED]@host b"],
      [`a wo${mark}rd${mark} b`, "a word b"],
    ]) {
      assert.deepEqual(
        readHarnessProblems({ harness_problems: [raw] }),
        [expected],
        JSON.stringify(raw),
      );
    }
  }
});

test("sanitizeHarnessProblemLine redacts text that the shared rules read first", () => {
  const tail = "ZZtail".repeat(4);
  const filled = filler(24);
  for (const lead of [
    `ghs_${filler(36)}.`,
    `Bearer ${filled}\\/`,
    `Bearer ${filled}%`,
    `xoxd-${filled}=`,
    `https://hooks.slack.com/services/T1/B1/${filled}+`,
    `x-access-token:${filled}\\/`,
  ]) {
    for (const space of ["\n", "\r\n", "\u0085", "\u200b", " "]) {
      const shared = redactSensitiveTokens(`${lead}Bearer${space}${tail} b`);
      assert.doesNotMatch(sanitizeHarnessProblemLine(shared), /tail/u, lead);
    }
  }
  assert.equal(redactSensitiveTokens(`a sk-ZZtail-1//0${filled} b`), "a [REDACTED] b");
  const lines = "Bearer\nAuthenticationMiddleware is registered first";
  assert.equal(redactSensitiveTokens(lines), lines);
});

test("readHarnessProblems redacts before it cuts a line", () => {
  const lead = `${"x ".repeat(140)}https://user:`;
  const [problem] = readHarnessProblems({
    harness_problems: [`${lead}${filler(40)}@host.example/x`],
  });
  assert.equal(problem, `${lead}[REDACT`);
});

test("loadPrVerdictArtifacts prioritizes attempt and partition legs cleanly", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "pr-verdict-arts-"));
  try {
    const outDir = path.join(tmp, "out");
    mkdirSync(outDir, { recursive: true });
    writeFileSync(
      path.join(outDir, "automation-structured-output-code-review-p01-primary-1.json"),
      JSON.stringify({ verdict: "pass", old: true }),
    );
    writeFileSync(
      path.join(outDir, "automation-structured-output-code-review-p01-fallback-2.json"),
      JSON.stringify({ verdict: "pass", winner: "fallback" }),
    );
    writeFileSync(
      path.join(outDir, "automation-structured-output-spec-verify-spec-verify-primary-1.json"),
      JSON.stringify({ verdict: "pass", criteria_checked: [] }),
    );

    const loaded = loadPrVerdictArtifacts({
      partitions: [{ id: "01", partitionId: "p01" }],
      outputsDir: outDir,
      otelDir: "",
      runAttempt: "2",
    });
    assert.equal(loaded.codeVerdictsByPartition.p01?.leg, "fallback");
    assert.deepEqual(loaded.codeVerdictsByPartition.p01?.data, {
      verdict: "pass",
      winner: "fallback",
    });
    assert.deepEqual(loaded.specArtifactData, {
      verdict: "pass",
      criteria_checked: [],
    });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("zeroTurnErrorLines logs harness problems only for a failed run with no turns and no handoff", () => {
  const harnessProblems = [
    "harness exited with status 1 before its first turn: Error: 100% off\r\nx",
  ];
  const base = {
    isSuccess: false,
    handoff: false,
    turnsUsed: 0,
    harnessProblems,
  };
  assert.deepEqual(zeroTurnErrorLines(base), [
    "::error::harness exited with status 1 before its first turn: Error: 100%25 off%0D%0Ax\n",
  ]);
  assert.deepEqual(zeroTurnErrorLines({ ...base, turnsUsed: 2 }), []);
  assert.deepEqual(zeroTurnErrorLines({ ...base, isSuccess: true }), []);
  assert.deepEqual(zeroTurnErrorLines({ ...base, handoff: true }), []);
});

test("handleAwaitCodexFallback emits openai-provider-disabled when provider disabled flags are set", async () => {
  const baseCtx = {
    command: "await-codex-fallback" as const,
    workspaceDir: "/repo",
    bundledRoot: "/repo",
    configPath: "automation.json",
    stage: "",
    promptFile: "",
    jsonSchemaFile: "",
    allowWorkspaceOverride: false,
    payloadFile: "",
    warn: () => {},
  };

  const legacyPayload = await handleAwaitCodexFallback({
    ...baseCtx,
    payload: { codexProviderDisabled: true },
  });
  assert.equal(legacyPayload.outputs["wait-reason"], "openai-provider-disabled");

  const canonicalPayload = await handleAwaitCodexFallback({
    ...baseCtx,
    payload: { openaiProviderDisabled: true },
  });
  assert.equal(canonicalPayload.outputs["wait-reason"], "openai-provider-disabled");
});

test("loadPrVerdictArtifacts extracts winning leg judgeProvenance from lifecycle-event.v1.jsonl and sanitizes tainted fields", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "pr-verdict-jp-"));
  try {
    const outDir = path.join(tmp, "out");
    const otelDir = path.join(tmp, "otel");
    mkdirSync(outDir, { recursive: true });
    mkdirSync(path.join(otelDir, "automation-otel-code-review-p01-primary-1"), {
      recursive: true,
    });
    mkdirSync(path.join(otelDir, "automation-otel-code-review-p01-fallback-1"), {
      recursive: true,
    });
    mkdirSync(path.join(otelDir, "automation-otel-spec-verify-spec-verify-primary-1"), {
      recursive: true,
    });

    writeFileSync(
      path.join(outDir, "automation-structured-output-code-review-p01-fallback-1.json"),
      JSON.stringify({ verdict: "pass", findings: [] }),
    );
    writeFileSync(
      path.join(outDir, "automation-structured-output-spec-verify-spec-verify-primary-1.json"),
      JSON.stringify({ verdict: "pass", criteria_checked: [] }),
    );
    writeFileSync(
      path.join(otelDir, "automation-otel-code-review-p01-primary-1", "lifecycle-event.v1.jsonl"),
      JSON.stringify({
        dispatchMetadata: {
          judgeProvenance: {
            catalogSha: "1111111",
            resolvedModelId: "primary-model",
            rubricHash: "2222222",
          },
        },
      }),
    );
    const leaked = ["ghp", "abcdefghijklmnopqrstuvwxyz0123"].join("_");
    writeFileSync(
      path.join(otelDir, "automation-otel-code-review-p01-fallback-1", "lifecycle-event.v1.jsonl"),
      JSON.stringify({
        dispatchMetadata: {
          judgeProvenance: {
            catalogSha: "A".repeat(40),
            resolvedModelId: `claude-opus-5-5 ${leaked}`,
            rubricHash: "F".repeat(64),
          },
        },
      }),
    );
    writeFileSync(
      path.join(otelDir, "automation-otel-spec-verify-spec-verify-primary-1", "telemetry.jsonl"),
      JSON.stringify({
        dispatchMetadata: {
          judgeProvenance: {
            catalogSha: "c".repeat(40),
            resolvedModelId: "claude-sonnet-5-5",
            rubricHash: "d".repeat(64),
          },
        },
      }),
    );

    const loaded = loadPrVerdictArtifacts({
      partitions: [{ id: "01", partitionId: "partition-01" }],
      outputsDir: outDir,
      otelDir,
      runAttempt: "1",
    });
    assert.deepEqual(loaded.judgeProvenanceByStage?.["code-review"], {
      catalogSha: "a".repeat(40),
      resolvedModelId: "claude-opus-5-5 [REDACTED]",
      rubricHash: "f".repeat(64),
    });
    assert.deepEqual(loaded.judgeProvenanceByStage?.["spec-verify"], {
      catalogSha: "c".repeat(40),
      resolvedModelId: "claude-sonnet-5-5",
      rubricHash: "d".repeat(64),
    });
    assert.equal(
      sanitizeJudgeProvenance({
        catalogSha: "not-hex!",
        resolvedModelId: "claude-opus-5-5",
        rubricHash: "f".repeat(64),
      }),
      undefined,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("loadPrVerdictArtifacts matches judgeProvenance to the winning artifact attempt when a retry omits readable output", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "pr-verdict-attempt-"));
  try {
    const outDir = path.join(tmp, "out");
    const otelDir = path.join(tmp, "otel");
    mkdirSync(outDir, { recursive: true });
    for (const dirName of [
      "automation-otel-code-review-p01-primary-1",
      "automation-otel-code-review-p01-primary-2",
      "automation-otel-spec-verify-spec-verify-primary-1",
      "automation-otel-spec-verify-spec-verify-primary-2",
    ]) {
      mkdirSync(path.join(otelDir, dirName), { recursive: true });
    }

    writeFileSync(
      path.join(outDir, "automation-structured-output-code-review-p01-primary-1.json"),
      JSON.stringify({ verdict: "pass", findings: [] }),
    );
    writeFileSync(
      path.join(outDir, "automation-structured-output-code-review-p01-primary-2.json"),
      "{broken-retry-output",
    );
    writeFileSync(
      path.join(outDir, "automation-structured-output-spec-verify-spec-verify-primary-1.json"),
      JSON.stringify({ verdict: "pass", criteria_checked: [] }),
    );

    const writeOtel = (dirName: string, catalogChar: string, model: string, rubricChar: string) => {
      writeFileSync(
        path.join(otelDir, dirName, "lifecycle-event.v1.jsonl"),
        JSON.stringify({
          dispatchMetadata: {
            judgeProvenance: {
              catalogSha: catalogChar.repeat(40),
              resolvedModelId: model,
              rubricHash: rubricChar.repeat(64),
            },
          },
        }),
      );
    };

    writeOtel("automation-otel-code-review-p01-primary-1", "1", "attempt-1-code-model", "2");
    writeOtel("automation-otel-code-review-p01-primary-2", "9", "attempt-2-failed-retry", "8");
    writeOtel(
      "automation-otel-spec-verify-spec-verify-primary-1",
      "3",
      "attempt-1-spec-model",
      "4",
    );
    writeOtel(
      "automation-otel-spec-verify-spec-verify-primary-2",
      "7",
      "attempt-2-spec-retry",
      "6",
    );

    const loaded = loadPrVerdictArtifacts({
      partitions: [{ id: "01", partitionId: "partition-01" }],
      outputsDir: outDir,
      otelDir,
      runAttempt: "2",
    });
    assert.deepEqual(loaded.judgeProvenanceByStage?.["code-review"], {
      catalogSha: "1".repeat(40),
      resolvedModelId: "attempt-1-code-model",
      rubricHash: "2".repeat(64),
    });
    assert.deepEqual(loaded.judgeProvenanceByStage?.["spec-verify"], {
      catalogSha: "3".repeat(40),
      resolvedModelId: "attempt-1-spec-model",
      rubricHash: "4".repeat(64),
    });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
