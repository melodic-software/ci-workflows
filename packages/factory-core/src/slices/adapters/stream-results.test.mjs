import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { parseAgentStream, resolveAgentAdapter } from "./index.mjs";

test("Stream parser counts one message ID once and prefers Claude result usage totals", () => {
  /** @param {Record<string, number>} usage */
  const assistantBlock = (usage) =>
    JSON.stringify({
      type: "assistant",
      parent_tool_use_id: null,
      message: { id: "msg_1", usage },
    });
  const blockUsage = {
    input_tokens: 100,
    output_tokens: 1,
    cache_read_input_tokens: 2000,
    cache_creation_input_tokens: 50,
  };
  const killedBeforeResult = parseAgentStream(
    [assistantBlock(blockUsage), assistantBlock(blockUsage)].join("\n"),
  );
  assert.equal(
    killedBeforeResult.usage.inputTokens,
    100,
    "two blocks of message msg_1 carry the same usage and count once",
  );
  assert.equal(killedBeforeResult.usage.cacheReadTokens, 2000);
  assert.equal(killedBeforeResult.cacheCreationTokens, 50);
  assert.equal(killedBeforeResult.turnsUsed, 1);

  const resultUsage = {
    input_tokens: 150,
    output_tokens: 420,
    cache_read_input_tokens: 2100,
    cache_creation_input_tokens: 60,
  };
  const withResult = parseAgentStream(
    [
      assistantBlock(blockUsage),
      assistantBlock(blockUsage),
      JSON.stringify({
        type: "result",
        subtype: "success",
        num_turns: 1,
        usage: resultUsage,
        structured_output: { ok: true },
      }),
    ].join("\n"),
  );
  assert.equal(withResult.usage.inputTokens, 150);
  assert.equal(
    withResult.usage.outputTokens,
    420,
    "output tokens come from the result, not the per-block placeholder",
  );
  assert.equal(withResult.usage.cacheReadTokens, 2100);
  assert.equal(withResult.cacheCreationTokens, 60);

  const errorResult = parseAgentStream(
    [
      assistantBlock(blockUsage),
      JSON.stringify({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        usage: resultUsage,
      }),
    ].join("\n"),
  );
  assert.notEqual(errorResult.streamError, null);
  assert.equal(errorResult.usage.outputTokens, 420);
  assert.equal(errorResult.cacheCreationTokens, 60);
});

test("Stream parser reports a Claude error result's errors list or subtype as the error message", () => {
  const withErrors = parseAgentStream(
    JSON.stringify({
      type: "result",
      subtype: "error_max_structured_output_retries",
      is_error: true,
      errors: ["structured output failed validation", 7],
    }),
  );
  assert.equal(
    withErrors.streamError?.message,
    "structured output failed validation",
  );

  const subtypeOnly = parseAgentStream(
    JSON.stringify({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
    }),
  );
  assert.equal(subtypeOnly.streamError?.message, "error_during_execution");

  const successSubtype = parseAgentStream(
    JSON.stringify({ type: "result", subtype: "success", is_error: true }),
  );
  assert.equal(
    successSubtype.streamError?.message,
    "agent stream reported an error",
    "an is_error result whose subtype is success must not report 'success' as its cause",
  );
});

test("An adapter given a schema fails with a non-retryable error when the run returns no structured output", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "factory-no-structured-"));
  try {
    mkdirSync(path.join(dir, ".git", "hooks"), { recursive: true });
    writeFileSync(path.join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
    const promptPath = path.join(dir, "prompt.md");
    const schemaPath = path.join(dir, "schema.json");
    writeFileSync(promptPath, "Emit verdict JSON.", "utf8");
    writeFileSync(schemaPath, JSON.stringify({ type: "object" }), "utf8");
    const refusalStdout = [
      JSON.stringify({
        type: "turn.completed",
        usage: { input_tokens: 10, output_tokens: 5 },
      }),
      JSON.stringify({
        type: "result",
        subtype: "success",
        stop_reason: "refusal",
      }),
    ].join("\n");
    const adapter = resolveAgentAdapter({
      providerId: "codex",
      runProcess: async () => ({
        exitCode: 0,
        stdout: refusalStdout,
        stderr: "",
      }),
    });
    /** @type {import("../../shared/types.js").AgentInvocation} */
    const baseRequest = {
      promptPath,
      workingDir: dir,
      model: "gpt-5.3-codex",
      maxTurns: 4,
      traceparent: `00-${"e".repeat(32)}-${"f".repeat(16)}-01`,
      allowedTools: ["Read"],
      sandbox: {
        workspaceDir: dir,
        allowNetworkHosts: ["api.openai.com"],
        readOnlyPaths: [],
        mode: "external",
      },
      credential: {
        envVar: "OPENAI_API_KEY",
        secretName: "OPENAI_API_KEY",
        value: "sk-openai-secret-123",
      },
    };

    const withSchema = await adapter.invoke({
      ...baseRequest,
      jsonSchemaPath: schemaPath,
    });
    assert.equal(withSchema.ok, false);
    if (!withSchema.ok) {
      assert.equal(withSchema.error.code, "other");
      assert.equal(withSchema.error.retryable, false);
      assert.match(
        withSchema.error.message,
        /without the requested structured output/u,
      );
      assert.match(withSchema.error.message, /stop reason: refusal/u);
    }

    const withoutSchema = await adapter.invoke(baseRequest);
    assert.equal(
      withoutSchema.ok,
      true,
      "a run that was not asked for structured output still succeeds",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
