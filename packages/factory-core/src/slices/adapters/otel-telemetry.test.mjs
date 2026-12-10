import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { createClaudeAdapter } from "./index.mjs";

test("withOtelTelemetry emits costUsd, handoff, handoffReason, legId, credential name, cacheCreation, and stopReason on adapter lane-outcome events", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "adapter-otel-schema-"));
  const promptPath = path.join(dir, "prompt.md");
  writeFileSync(promptPath, "Review the diff.\n", "utf8");

  const secretValue = ["sk", "ant", "api03", "super", "secret", "value"].join(
    "-",
  );
  /** @type {any[]} */
  const telemetryRecords = [];

  try {
    const okAdapter = createClaudeAdapter({
      lane: "code-review",
      legId: "s1-api-key",
      onTelemetry: (rec) => telemetryRecords.push(rec),
      runProcess: async () => ({
        exitCode: 0,
        stdout: [
          JSON.stringify({
            type: "assistant",
            message: {
              model: "claude-sonnet-4-6",
              stop_reason: "end_turn",
              usage: {
                input_tokens: 1200,
                output_tokens: 300,
                cache_read_input_tokens: 8000,
                cache_creation_input_tokens: 650,
              },
              content: [{ type: "text", text: "Done." }],
            },
          }),
          JSON.stringify({
            type: "result",
            subtype: "success",
            is_error: false,
            num_turns: 2,
            duration_ms: 9500,
            total_cost_usd: 0.0912,
            stop_reason: "end_turn",
            modelUsage: { "claude-sonnet-4-6": {} },
          }),
        ].join("\n"),
        stderr: "",
      }),
    });

    const okRes = await okAdapter.invoke({
      promptPath,
      workingDir: dir,
      model: "claude-sonnet-4-6",
      maxTurns: 10,
      allowedTools: ["Read"],
      sandbox: {
        workspaceDir: dir,
        allowNetworkHosts: [],
        readOnlyPaths: [],
        mode: "external",
      },
      traceparent: `00-${"a".repeat(32)}-${"b".repeat(16)}-01`,
      credential: {
        envVar: "ANTHROPIC_API_KEY",
        secretName: "REVIEWS_CLAUDE_API_KEY",
        value: secretValue,
      },
    });
    assert.equal(okRes.ok, true);
    assert.equal(telemetryRecords.length, 1);

    const okOutcome = telemetryRecords[0].laneOutcomeEvent;
    assert.equal(okOutcome.legId, "s1-api-key");
    assert.equal(okOutcome.credential, "REVIEWS_CLAUDE_API_KEY");
    assert.equal(okOutcome.costUsd, 0.0912);
    assert.equal(okOutcome.stopReason, "end_turn");
    assert.deepEqual(okOutcome.usage, {
      input: 1200,
      output: 300,
      cacheRead: 8000,
      cacheCreation: 650,
    });
    assert.equal(JSON.stringify(okOutcome).includes(secretValue), false);

    const handoffAdapter = createClaudeAdapter({
      lane: "code-review",
      legId: "s1-api-key",
      onTelemetry: (rec) => telemetryRecords.push(rec),
      runProcess: async () => ({
        exitCode: 1,
        stdout: JSON.stringify({
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          api_error_status: 400,
          total_cost_usd: 0.015,
          result: "Your credit balance is too low to access the Anthropic API.",
        }),
        stderr: "",
      }),
    });

    const failRes = await handoffAdapter.invoke({
      promptPath,
      workingDir: dir,
      model: "claude-sonnet-4-6",
      maxTurns: 10,
      allowedTools: ["Read"],
      sandbox: {
        workspaceDir: dir,
        allowNetworkHosts: [],
        readOnlyPaths: [],
        mode: "external",
      },
      traceparent: `00-${"a".repeat(32)}-${"b".repeat(16)}-01`,
      credential: {
        envVar: "ANTHROPIC_API_KEY",
        secretName: "REVIEWS_CLAUDE_API_KEY",
        value: secretValue,
      },
    });
    assert.equal(failRes.ok, false);
    assert.equal(telemetryRecords.length, 2);

    const failOutcome = telemetryRecords[1].laneOutcomeEvent;
    assert.equal(failOutcome.legId, "s1-api-key");
    assert.equal(failOutcome.credential, "REVIEWS_CLAUDE_API_KEY");
    assert.equal(failOutcome.costUsd, 0.015);
    assert.equal(failOutcome.handoff, true);
    assert.equal(failOutcome.handoffReason, "credit-stop");
    assert.equal(failOutcome.stopReason, "error_during_execution");
    assert.equal(JSON.stringify(failOutcome).includes(secretValue), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
