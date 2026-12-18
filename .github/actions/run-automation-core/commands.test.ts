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
import { sanitizeJudgeProvenance } from "#automation-core";
import { parseCommandArray } from "./commands/adapter-payload.ts";
import {
  buildStepContext,
  finalizeBatchResult,
  readBatchSteps,
} from "./commands/batch.ts";
import { handleAwaitCodexFallback } from "./commands/codex-fallback-wait.ts";
import {
  MAX_HARNESS_PROBLEMS,
  readHarnessProblems,
} from "./commands/harness-problems.ts";
import { loadPrVerdictArtifacts } from "./commands/pr-verdict-artifacts.ts";
import { zeroTurnErrorLines } from "./commands/zero-turn-log.ts";
import { resolveProviderCliInstall } from "./resolve-provider-cli.ts";

const MANIFEST_PATH = path.resolve(
  import.meta.dirname,
  "provider-cli-manifest.json",
);

test("resolveProviderCliInstall handles claude, codex, gemini, and AGENT_CREDENTIAL", () => {
  const manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8"));
  assert.equal(
    resolveProviderCliInstall(manifest, "custom-command", {}).action,
    "noop",
  );
  assert.equal(
    resolveProviderCliInstall(manifest, "claude", {
      HAS_CLAUDE_CREDENTIAL: "false",
    }).action,
    "skip",
  );
  const claudeByo = resolveProviderCliInstall(manifest, "claude", {
    HAS_AGENT_CREDENTIAL: "true",
    CLAUDE_CLI_VERSION: "1.2.3",
  });
  assert.equal(claudeByo.action, "install");
  assert.match(claudeByo.line, /@anthropic-ai\/claude-code\tclaude\t1\.2\.3/);
  const geminiDefault = resolveProviderCliInstall(manifest, "gemini", {
    HAS_GEMINI_KEY: "true",
    METERED_API_KEYS_ENABLED: "true",
  });
  assert.equal(geminiDefault.action, "install");
  assert.match(geminiDefault.line, /@google\/gemini-cli\tgemini\t0\.72\.0/);
  assert.throws(
    () =>
      resolveProviderCliInstall(manifest, "claude", {
        HAS_CLAUDE_CREDENTIAL: "true",
        CLAUDE_CLI_VERSION: "not-semver",
      }),
    /Invalid cli-version for claude/,
  );
});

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
      promoteStaleVerifiers: false,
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

test("readHarnessProblems strips control/BiDi characters and enforces item & char limits", () => {
  const items = Array.from({ length: MAX_HARNESS_PROBLEMS + 3 }, (_, idx) =>
    idx === 0 ? `bad\u202E text ${"x".repeat(350)}` : `problem-${idx}`,
  );
  const parsed = readHarnessProblems({ harness_problems: items });
  assert.equal(parsed.length, MAX_HARNESS_PROBLEMS);
  assert.equal(parsed[0]?.length, 300);
  assert.ok(!parsed[0]?.includes("\u202E"));
});

test("parseCommandArray rejects empty strings or invalid arrays", () => {
  assert.deepEqual(parseCommandArray('["/usr/local/bin/agent","--run"]'), [
    "/usr/local/bin/agent",
    "--run",
  ]);
  assert.throws(() => parseCommandArray('["/usr/bin/a", ""]'));
});

test("loadPrVerdictArtifacts prioritizes attempt and partition legs cleanly", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "pr-verdict-arts-"));
  try {
    const outDir = path.join(tmp, "out");
    mkdirSync(outDir, { recursive: true });
    writeFileSync(
      path.join(
        outDir,
        "automation-structured-output-code-review-p01-primary-1.json",
      ),
      JSON.stringify({ verdict: "pass", old: true }),
    );
    writeFileSync(
      path.join(
        outDir,
        "automation-structured-output-code-review-p01-fallback-2.json",
      ),
      JSON.stringify({ verdict: "pass", winner: "fallback" }),
    );
    writeFileSync(
      path.join(
        outDir,
        "automation-structured-output-spec-verify-spec-verify-primary-1.json",
      ),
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
    promoteStaleVerifiers: false,
    payloadFile: "",
    warn: () => {},
  };

  const legacyPayload = await handleAwaitCodexFallback({
    ...baseCtx,
    payload: { codexProviderDisabled: true },
  });
  assert.equal(
    legacyPayload.outputs["wait-reason"],
    "openai-provider-disabled",
  );

  const canonicalPayload = await handleAwaitCodexFallback({
    ...baseCtx,
    payload: { openaiProviderDisabled: true },
  });
  assert.equal(
    canonicalPayload.outputs["wait-reason"],
    "openai-provider-disabled",
  );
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
    mkdirSync(
      path.join(otelDir, "automation-otel-code-review-p01-fallback-1"),
      { recursive: true },
    );
    mkdirSync(
      path.join(otelDir, "automation-otel-spec-verify-spec-verify-primary-1"),
      { recursive: true },
    );

    writeFileSync(
      path.join(
        outDir,
        "automation-structured-output-code-review-p01-fallback-1.json",
      ),
      JSON.stringify({ verdict: "pass", findings: [] }),
    );
    writeFileSync(
      path.join(
        outDir,
        "automation-structured-output-spec-verify-spec-verify-primary-1.json",
      ),
      JSON.stringify({ verdict: "pass", criteria_checked: [] }),
    );
    writeFileSync(
      path.join(
        otelDir,
        "automation-otel-code-review-p01-primary-1",
        "lifecycle-event.v1.jsonl",
      ),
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
      path.join(
        otelDir,
        "automation-otel-code-review-p01-fallback-1",
        "lifecycle-event.v1.jsonl",
      ),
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
      path.join(
        otelDir,
        "automation-otel-spec-verify-spec-verify-primary-1",
        "telemetry.jsonl",
      ),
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
      path.join(
        outDir,
        "automation-structured-output-code-review-p01-primary-1.json",
      ),
      JSON.stringify({ verdict: "pass", findings: [] }),
    );
    writeFileSync(
      path.join(
        outDir,
        "automation-structured-output-code-review-p01-primary-2.json",
      ),
      "{broken-retry-output",
    );
    writeFileSync(
      path.join(
        outDir,
        "automation-structured-output-spec-verify-spec-verify-primary-1.json",
      ),
      JSON.stringify({ verdict: "pass", criteria_checked: [] }),
    );

    const writeOtel = (
      dirName: string,
      catalogChar: string,
      model: string,
      rubricChar: string,
    ) => {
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

    writeOtel(
      "automation-otel-code-review-p01-primary-1",
      "1",
      "attempt-1-code-model",
      "2",
    );
    writeOtel(
      "automation-otel-code-review-p01-primary-2",
      "9",
      "attempt-2-failed-retry",
      "8",
    );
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
