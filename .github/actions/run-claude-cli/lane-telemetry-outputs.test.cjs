"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { PassThrough } = require("node:stream");
const test = require("node:test");

const { runLeg } = require("./lane-leg.cjs");

function fakeSpawn(lines, exitCode = 0) {
  return () => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {};
    process.nextTick(() => {
      for (const line of lines) {
        child.stdout.write(`${JSON.stringify(line)}\n`);
      }
      child.stdout.end();
      child.stderr.end();
      child.emit("close", exitCode, null);
    });
    return child;
  };
}

test("run-claude-cli action.yml and runLeg expose cache-creation-tokens, stop-reason, and fallback-reason outputs", async (t) => {
  const actionYml = fs.readFileSync(path.join(__dirname, "action.yml"), "utf8");
  for (const name of [
    "cache-creation-tokens",
    "stop-reason",
    "fallback-reason",
  ]) {
    assert.match(
      actionYml,
      new RegExp(`^\\s{2}${name}:`, "mu"),
      `run-claude-cli/action.yml must declare output ${name}`,
    );
  }

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "run-claude-otel-"));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const promptFile = path.join(workDir, "prompt.md");
  fs.writeFileSync(promptFile, "Check changes.\n", "utf8");

  const baseConfig = {
    lane: "code-review",
    role: "reviews",
    runId: "99001",
    promptFile,
    preamble: "",
    model: "claude-sonnet-4-6",
    effort: "",
    maxTurns: "10",
    permissionMode: "dontAsk",
    allowedTools: [],
    disallowedTools: [],
    disallowMcp: true,
    tools: [],
    sandbox: false,
    blockOutsideReads: false,
    liveLog: false,
    otelReceiver: false,
    pluginDirs: [],
    addDirs: [],
    jsonSchema: "",
    cliVersion: "2.1.302",
    cliPath: "claude",
    watchdogMaxWaitMs: "1800000",
    legTimeoutMs: 60_000,
    fallbackReady: false,
    handoffOnly: false,
    workDir,
    resultsDir: workDir,
    leg: {
      leg: "api-key",
      name: "REVIEWS_CLAUDE_API_KEY",
      value: ["sk", "ant", "test", "key"].join("-"),
    },
  };

  const okOutcome = await runLeg(baseConfig, {
    baseEnv: {},
    spawn: fakeSpawn([
      {
        type: "assistant",
        message: {
          stop_reason: "end_turn",
          content: [{ type: "text", text: "Looks good." }],
        },
      },
      {
        type: "result",
        subtype: "success",
        is_error: false,
        num_turns: 2,
        duration_ms: 4200,
        total_cost_usd: 0.08,
        stop_reason: "end_turn",
        usage: {
          input_tokens: 1000,
          output_tokens: 200,
          cache_read_input_tokens: 5000,
          cache_creation_input_tokens: 775,
        },
      },
    ]),
  });

  assert.equal(okOutcome.outputs["cache-creation-tokens"], "775");
  assert.equal(okOutcome.outputs["stop-reason"], "end_turn");
  assert.equal(okOutcome.outputs["fallback-reason"] ?? "", "");
  assert.equal(
    "effort" in okOutcome.records[0],
    false,
    "a leg with no requested effort records no effort field",
  );

  const handoffOutcome = await runLeg(baseConfig, {
    baseEnv: {},
    spawn: fakeSpawn(
      [
        {
          type: "assistant",
          error: "billing_error",
          api_error_status: 400,
          message: { content: [] },
        },
        {
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          api_error_status: 400,
          result: "Your credit balance is too low to access the Anthropic API.",
          usage: {
            input_tokens: 0,
            output_tokens: 0,
            cache_creation_input_tokens: 0,
          },
        },
      ],
      1,
    ),
  });

  assert.equal(handoffOutcome.outputs["cache-creation-tokens"], "0");
  assert.equal(handoffOutcome.outputs["stop-reason"], "error_during_execution");
  assert.equal(handoffOutcome.outputs["handoff-reason"], "credit-stop");
  assert.equal(handoffOutcome.outputs["fallback-reason"], "credit-stop");
});
