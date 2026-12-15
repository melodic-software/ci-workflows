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

import { parseCommandArray } from "./commands/adapter-payload.ts";
import {
  buildStepContext,
  finalizeBatchResult,
  readBatchSteps,
} from "./commands/batch.ts";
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
      outputs: { "result-json": "{}", "resolved-prompt-file": "/p.md" },
      summaryMarkdown: "",
    },
  ]);
  assert.equal(finalized.outputs.model, "claude-opus");
  assert.equal(finalized.outputs["resolved-prompt-file"], "/p.md");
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
    const otelDir = path.join(tmp, "otel");
    mkdirSync(outDir, { recursive: true });
    mkdirSync(path.join(otelDir, "automation-otel-code-review-p01-primary-2"), {
      recursive: true,
    });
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
    writeFileSync(
      path.join(
        otelDir,
        "automation-otel-code-review-p01-primary-2",
        "telemetry.jsonl",
      ),
      `${JSON.stringify({ failureClass: "rate_limit" })}\n`,
    );

    const loaded = loadPrVerdictArtifacts({
      partitions: [{ id: "01", partitionId: "p01" }],
      outputsDir: outDir,
      otelDir,
      runAttempt: "2",
    });
    assert.equal(loaded.codeVerdictsByPartition.p01?.leg, "fallback");
    assert.deepEqual(loaded.codeVerdictsByPartition.p01?.data, {
      verdict: "pass",
      winner: "fallback",
    });
    assert.equal(loaded.codePartitionFailureClasses.p01, "rate_limit");
    assert.deepEqual(loaded.specArtifactData, {
      verdict: "pass",
      criteria_checked: [],
    });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("loadPrVerdictArtifacts keeps a schema-invalid leg over a later leg's limit stop in the same attempt", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "verdict-classes-"));
  try {
    const classOf = (name: string, legs: Readonly<Record<string, string>>) => {
      const otelDir = path.join(tmp, name);
      for (const [leg, failureClass] of Object.entries(legs)) {
        const dir = path.join(
          otelDir,
          `automation-otel-code-review-p01-${leg}`,
        );
        mkdirSync(dir, { recursive: true });
        writeFileSync(
          path.join(dir, "telemetry.jsonl"),
          `${JSON.stringify({ failureClass })}\n`,
        );
      }
      return loadPrVerdictArtifacts({
        partitions: [{ id: "01", partitionId: "p01" }],
        outputsDir: "",
        otelDir,
        runAttempt: "2",
      }).codePartitionFailureClasses.p01;
    };
    assert.equal(
      classOf("refused", {
        "primary-2": "schema-invalid",
        "fallback-2": "rate-limit",
      }),
      "schema-invalid",
    );
    assert.equal(
      classOf("older", {
        "primary-1": "schema-invalid",
        "fallback-2": "rate-limit",
      }),
      "rate-limit",
    );
    assert.equal(
      classOf("limits", {
        "primary-2": "credit-stop",
        "fallback-2": "rate-limit",
      }),
      "rate-limit",
    );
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
