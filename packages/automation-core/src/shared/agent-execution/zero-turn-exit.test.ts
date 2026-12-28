import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createExecutionPipeline } from "./index.ts";

const SECRET = "zero-turn-secret-4242";
const HEADER_SECRET = "zero-turn-header-7373";

async function runWith(response: {
  readonly exitCode: number;
  readonly stderr: string;
  readonly stdout: string;
  readonly timedOut?: boolean;
}) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "auto-zero-turn-"));
  const outputDir = path.join(tempRoot, "out");
  fs.mkdirSync(outputDir, { recursive: true });
  try {
    const pipeline = createExecutionPipeline({
      processExecutor: async () => response,
    });
    const report = await pipeline.run({
      runId: "gh-run-200",
      capability: "pull-request-review",
      stage: "spec-verify",
      harness: "claude-code",
      provider: "anthropic",
      routing: {
        workType: "review",
        capabilityTier: "balanced",
        enforcement: "catalog-enforced",
        catalogSha: "0123456789abcdef0123456789abcdef01234567",
      },
      judgeProvenance: {
        catalogSha: "0123456789abcdef0123456789abcdef01234567",
        resolvedModelId: "claude-opus-4-6",
        rubricHash: "abcdef0123456789".repeat(4),
      },
      invocation: {
        promptPath: "",
        workingDir: tempRoot,
        stage: "spec-verify",
        model: "claude-opus-4-6",
        maxTurns: 10,
        allowedTools: ["read"],
        sandbox: {
          workspaceDir: tempRoot,
          allowNetworkHosts: ["api.anthropic.com"],
          readOnlyPaths: [],
          mode: "external",
        },
        traceparent: "00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01",
        credential: {
          provider: "oidc-token-broker",
          authMode: "oauth-secret",
          envVar: "CLAUDE_CODE_OAUTH_TOKEN",
          secretName: "CLAUDE_CODE_OAUTH_TOKEN",
          value: SECRET,
          headers: { "x-session-key": HEADER_SECRET },
        },
      },
      outputDir,
      promptText: "Verify the spec.",
    });
    return report;
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

test("a non-zero exit before the first turn records the first stderr error line", async () => {
  const report = await runWith({
    exitCode: 1,
    stderr: `(node:1) Warning: 0 errors so far\nTypeError: sandbox could not start (${SECRET} ${HEADER_SECRET})\nat stack\n`,
    stdout: "",
  });
  assert.equal(report.runResult.failureClass, "shell-failed");
  assert.equal(report.outcome.turnsUsed, 0);
  const problems = report.outcome.harnessProblems ?? [];
  const line = problems.find(
    (p): p is string => typeof p === "string" && p.startsWith("harness exited"),
  );
  assert.ok(line, JSON.stringify(problems));
  assert.match(
    line,
    /^harness exited with status 1 before its first turn: TypeError: sandbox could not start \(/u,
  );
  assert.equal(line.includes(SECRET), false);
  assert.equal(line.includes(HEADER_SECRET), false);
  assert.ok(line.includes("[REDACTED]"));
});

test("the recorded stderr line is bounded so the persisted problem keeps it", async () => {
  const report = await runWith({
    exitCode: 1,
    stderr: `Error: ${"x".repeat(1000)}`,
    stdout: "",
  });
  const line = (report.runResult.harnessProblems ?? []).find(
    (p): p is string => typeof p === "string" && p.startsWith("harness exited"),
  );
  assert.ok(line);
  assert.equal(line.length < 300, true);
  assert.ok(line.endsWith("x"));
});

test("a timeout or a clean exit with no turns adds no zero-turn problem", async () => {
  for (const response of [
    { exitCode: 124, stderr: "Error: slow", stdout: "", timedOut: true },
    { exitCode: 0, stderr: "Error: odd", stdout: "", timedOut: false },
  ]) {
    const report = await runWith(response);
    assert.equal(
      (report.outcome.harnessProblems ?? []).some(
        (p) => typeof p === "string" && p.startsWith("harness exited"),
      ),
      false,
    );
  }
});

test("a non-zero exit with empty stderr says so", async () => {
  const report = await runWith({ exitCode: 2, stderr: "", stdout: "" });
  assert.ok(
    (report.outcome.harnessProblems ?? []).includes(
      "harness exited with status 2 before its first turn and wrote nothing to stderr",
    ),
  );
});

test("a non-zero exit after turns adds no zero-turn problem", async () => {
  const report = await runWith({
    exitCode: 1,
    stderr: "Error: late failure",
    stdout: JSON.stringify({
      type: "result",
      subtype: "error_during_execution",
      num_turns: 3,
    }),
  });
  assert.equal(report.outcome.turnsUsed, 3);
  assert.equal(
    (report.outcome.harnessProblems ?? []).some(
      (p) => typeof p === "string" && p.startsWith("harness exited"),
    ),
    false,
  );
});
