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
import { test } from "node:test";

import { CODEX_BOT_USER_ID } from "../../../packages/factory-core/src/index.mjs";
import { executeCommand } from "./cli.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..", "..");
const SHA_A = "a".repeat(40);
const CODEX_BOT_ID = CODEX_BOT_USER_ID;

function makeTempDir() {
  return mkdtempSync(path.join(os.tmpdir(), "run-factory-core-codex-"));
}

test("partition-pr-diff + score-merge-risk enforces fail-closed docs-only-low-risk skip including executable bits", () => {
  const dir = makeTempDir();
  try {
    const rawDoc = path.join(dir, "raw-doc.bin");
    const numstatDoc = path.join(dir, "numstat-doc.bin");
    const patchDoc = path.join(dir, "doc.patch");
    const riskDoc = path.join(dir, "risk-doc.json");
    writeFileSync(rawDoc, ":100644 100644 1111 2222 M\0docs/guide.md\0");
    writeFileSync(numstatDoc, "4\t1\tdocs/guide.md\0");
    writeFileSync(
      patchDoc,
      "diff --git a/docs/guide.md b/docs/guide.md\n--- a/docs/guide.md\n+++ b/docs/guide.md\n@@ -1,1 +1,2 @@\n+hello\n",
    );
    const partPayload = path.join(dir, "part-doc.json");
    writeFileSync(
      partPayload,
      JSON.stringify({
        rawFile: rawDoc,
        numstatFile: numstatDoc,
        patchFile: patchDoc,
        prNumber: 201,
        headSha: SHA_A,
        riskInputOutFile: riskDoc,
      }),
    );
    executeCommand({
      command: "partition-pr-diff",
      workspaceDir: dir,
      payloadFile: partPayload,
    });
    const docScore = executeCommand({
      command: "score-merge-risk",
      workspaceDir: dir,
      payloadFile: riskDoc,
    });
    assert.equal(docScore.outputs["merge-risk-tier"], "low");
    assert.equal(docScore.outputs["security-review-skip"], "true");
    assert.equal(
      docScore.outputs["security-review-skip-reason"],
      "docs-only-low-risk",
    );

    const rawExec = path.join(dir, "raw-exec.bin");
    const riskExec = path.join(dir, "risk-exec.json");
    writeFileSync(rawExec, ":100644 100755 1111 2222 M\0docs/guide.md\0");
    const partExecPayload = path.join(dir, "part-exec.json");
    writeFileSync(
      partExecPayload,
      JSON.stringify({
        rawFile: rawExec,
        numstatFile: numstatDoc,
        patchFile: patchDoc,
        prNumber: 202,
        headSha: SHA_A,
        riskInputOutFile: riskExec,
      }),
    );
    executeCommand({
      command: "partition-pr-diff",
      workspaceDir: dir,
      payloadFile: partExecPayload,
    });
    const execScore = executeCommand({
      command: "score-merge-risk",
      workspaceDir: dir,
      payloadFile: riskExec,
    });
    assert.equal(execScore.outputs["security-review-skip"], "false");
    assert.equal(execScore.outputs["security-review-skip-reason"], "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reduce-pr-verdicts reads commentsFile and otelOutputsDir to apply fail-closed Codex fallback", () => {
  const dir = makeTempDir();
  try {
    const summaryFile = path.join(dir, "partition-summary.json");
    const outputsDir = path.join(dir, "structured");
    const otelDir = path.join(dir, "otel");
    const commentsFile = path.join(dir, "comments.json");
    mkdirSync(outputsDir, { recursive: true });
    mkdirSync(path.join(otelDir, "factory-otel-code-review-s01-fallback-1"), {
      recursive: true,
    });
    mkdirSync(path.join(otelDir, "factory-otel-code-review-s02-fallback-1"), {
      recursive: true,
    });
    writeFileSync(
      summaryFile,
      JSON.stringify({
        coverage_mode: "sharded",
        shards: [
          {
            id: "01",
            shardId: "shard-01",
            requiredFilesReviewed: ["src/a.mjs"],
          },
          {
            id: "02",
            shardId: "shard-02",
            requiredFilesReviewed: ["src/b.mjs"],
          },
        ],
      }),
    );
    writeFileSync(
      path.join(
        otelDir,
        "factory-otel-code-review-s01-fallback-1",
        "telemetry.jsonl",
      ),
      `${JSON.stringify({ outcome: "failure", failureClass: "rate-limit" })}\n`,
    );
    writeFileSync(
      path.join(
        otelDir,
        "factory-otel-code-review-s02-fallback-1",
        "telemetry.jsonl",
      ),
      `${JSON.stringify({ outcome: "failure", failureClass: "credit-stop" })}\n`,
    );
    writeFileSync(
      commentsFile,
      JSON.stringify([
        {
          id: 501,
          user: {
            id: CODEX_BOT_ID,
            login: "chatgpt-codex-connector[bot]",
            type: "Bot",
          },
          body: `<!-- codex-review-state:v1 {"code_review":{"commit_sha":"${SHA_A}","has_any_findings":false,"has_unresolved_findings":false,"status":"completed"},"security_review":{"commit_sha":null,"has_any_findings":null,"has_unresolved_findings":null,"status":null}} -->`,
        },
      ]),
    );

    const payloadFile = path.join(dir, "reduce.json");
    writeFileSync(
      payloadFile,
      JSON.stringify({
        headSha: SHA_A,
        ctxResult: "success",
        stage: "all",
        runCodeReview: true,
        runSecurityReview: false,
        runSpecVerify: false,
        specEnabled: false,
        specSkip: true,
        securitySkipReason: "docs-only-low-risk",
        runAttempt: "1",
        partitionSummaryFile: summaryFile,
        structuredOutputsDir: outputsDir,
        otelOutputsDir: otelDir,
        commentsFile,
        expectedCodexBotId: CODEX_BOT_ID,
        expectedCodexBotLogin: "chatgpt-codex-connector[bot]",
      }),
    );

    const passed = executeCommand({
      command: "reduce-pr-verdicts",
      workspaceDir: dir,
      payloadFile,
    });
    const parsedPass = JSON.parse(passed.outputs["result-json"]);
    assert.equal(parsedPass.pipelineOutcome, "pass");
    assert.equal(parsedPass.codeVerdict, "pass");
    assert.equal(parsedPass.codeProvenance, "codex-fallback");
    assert.equal(parsedPass.securityVerdict, "skip");
    assert.equal(parsedPass.securitySkipReason, "docs-only-low-risk");

    writeFileSync(
      path.join(
        otelDir,
        "factory-otel-code-review-s02-fallback-1",
        "telemetry.jsonl",
      ),
      `${JSON.stringify({ outcome: "failure", failureClass: "timeout" })}\n`,
    );
    const failed = executeCommand({
      command: "reduce-pr-verdicts",
      workspaceDir: dir,
      payloadFile,
    });
    const parsedFail = JSON.parse(failed.outputs["result-json"]);
    assert.equal(parsedFail.pipelineOutcome, "fail");
    assert.equal(parsedFail.codeVerdict, "fail");
    assert.equal(parsedFail.codeProvenance, "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("factory-pr-pipeline.yml and pr-require-checks.yml wire docs-only security skip, CLAUDE_LANES_DISABLED, and Codex fallback provenance", () => {
  const wf = readFileSync(
    path.join(REPO_ROOT, ".github", "workflows", "factory-pr-pipeline.yml"),
    "utf8",
  );
  const prRequireChecks = readFileSync(
    path.join(REPO_ROOT, ".github", "workflows", "pr-require-checks.yml"),
    "utf8",
  );
  assert.match(wf, /security-review-skip:/u);
  assert.match(wf, /security-review-skip-reason:/u);
  assert.match(wf, /CLAUDE_LANES_DISABLED/u);
  assert.match(wf, /code-claude-disabled != 'true'/u);
  assert.match(wf, /sec-claude-disabled != 'true'/u);
  assert.match(wf, /spec-claude-disabled != 'true'/u);
  const prVerdictsCmd = readFileSync(
    path.join(
      REPO_ROOT,
      ".github",
      "actions",
      "run-factory-core",
      "commands",
      "pr-verdicts.mjs",
    ),
    "utf8",
  );
  assert.doesNotMatch(wf, /199175422|49699333|19864447/u);
  assert.match(prVerdictsCmd, /CODEX_BOT_USER_ID/u);
  assert.match(prVerdictsCmd, /CODEX_BOT_USER_LOGIN/u);
  assert.match(wf, /factory-otel-\*-review-\*/u);
  assert.match(wf, /codeProvenance/u);
  assert.match(wf, /securitySkipReason/u);
  assert.doesNotMatch(
    prRequireChecks,
    /CLAUDE_LANES_DISABLED|CLAUDE_LANES_REPO_DISABLED/u,
  );
});
