import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import type { AgentInvocation } from "#shared/kernel/index.ts";

import { HOSTED_ENV, makeCodexInvocation } from "./harnesses/codex/codex.fixture.ts";
import { createExecutionPipeline, createProcessTransport } from "./index.ts";
import { EXPLORATION_REQUEST, makeInvocation, withTempRoot } from "./pipeline.fixture.ts";
import type { TransportRequest } from "./transport.ts";

const MAX_OUTPUT_BYTES = 512;
const OVER_RESULT_BOUND = 5 * 1024 * 1024;
const SECRET = "super-secret-oauth-9876";
const CUT = "the harness output passed the size cap and was cut";
const SCHEMA = {
  type: "object",
  properties: { verdict: { enum: ["pass", "fail"] } },
  required: ["verdict"],
};

const filler = (bytes = 2 * MAX_OUTPUT_BYTES) => ({ type: "log", text: "x".repeat(bytes) });
const claudeResult = (fields: object) => ({
  type: "result",
  subtype: "success",
  is_error: false,
  num_turns: 1,
  ...fields,
});
const codexMessage = (text: string) => ({
  type: "item.completed",
  item: { id: "item_1", type: "agent_message", text },
});
const TURN_COMPLETED = { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } };

const FAKE_CLI = `
const fs = require("node:fs");
process.stdout.write(fs.readFileSync(process.env.EVENTS_FILE));
`;

async function run(harness: "claude-code" | "codex", events: readonly object[]) {
  let report: Awaited<ReturnType<ReturnType<typeof createExecutionPipeline>["run"]>> | undefined;
  let transcript = "";
  await withTempRoot("result-line-", async (tempRoot, outputDir) => {
    const eventsFile = path.join(tempRoot, "events.jsonl");
    fs.writeFileSync(eventsFile, events.map((event) => `${JSON.stringify(event)}\n`).join(""));
    const invocation: AgentInvocation =
      harness === "codex"
        ? makeCodexInvocation({ workingDir: tempRoot })
        : makeInvocation(tempRoot, { harnessSettings: {} });
    const real = createProcessTransport();
    report = await createExecutionPipeline().run({
      ...EXPLORATION_REQUEST,
      ...(harness === "codex"
        ? { stage: "work-implementation", harness, provider: "openai", baseEnv: HOSTED_ENV }
        : {}),
      runId: "run-1",
      invocation,
      outputDir,
      promptText: "Go.",
      jsonSchema: SCHEMA,
      maxOutputBytes: MAX_OUTPUT_BYTES,
      transport: {
        execute: (request: TransportRequest) =>
          real.execute({
            ...request,
            command: process.execPath,
            args: ["-e", FAKE_CLI],
            env: { ...request.env, EVENTS_FILE: eventsFile },
          }),
      },
    });
    transcript = fs.readFileSync(path.join(outputDir, "transcript.jsonl"), "utf8");
  });
  assert.ok(report);
  return { ...report, transcript };
}

test("a result after the size limit is used, and a cut output without one stays schema-invalid", async () => {
  const pass = { structured_output: { verdict: "pass" } };
  const fail = { structured_output: { verdict: "fail" } };
  for (const [name, harness, events, verdict] of [
    ["claude", "claude-code", [filler(), claudeResult(pass)], "pass"],
    ["last claude", "claude-code", [filler(), claudeResult(fail), claudeResult(pass)], "pass"],
    ["claude, more after it", "claude-code", [filler(), claudeResult(pass), filler()], "pass"],
    [
      "last claude, equal to an earlier one",
      "claude-code",
      [claudeResult(pass), claudeResult(fail), filler(), claudeResult(pass)],
      "pass",
    ],
    ["no claude result", "claude-code", [filler(), filler()], undefined],
    [
      "claude prose",
      "claude-code",
      [filler(), claudeResult({ result: '{"verdict":"pass"}' })],
      undefined,
    ],
    ["codex", "codex", [filler(), codexMessage('{"verdict":"pass"}'), TURN_COMPLETED], "pass"],
    [
      "last codex",
      "codex",
      [codexMessage('{"verdict":"fail"}'), filler(), codexMessage('{"verdict":"pass"}')],
      "pass",
    ],
    ["stored codex", "codex", [codexMessage('{"verdict":"pass"}'), filler()], "pass"],
    ["no codex message", "codex", [filler(), TURN_COMPLETED], undefined],
  ] as const) {
    const { runResult, outcome } = await run(harness, events);
    assert.equal(runResult.status, verdict === undefined ? "error" : "pass", name);
    assert.equal(
      runResult.failureClass,
      verdict === undefined ? "schema-invalid" : undefined,
      name,
    );
    assert.deepEqual(outcome.structuredOutput, verdict && { verdict }, name);
    assert.ok(outcome.harnessProblems?.includes(CUT), name);
  }
});

test("a stored result is not written to the transcript twice", async () => {
  const stored = claudeResult({ structured_output: { verdict: "pass" } });
  const { transcript } = await run("claude-code", [stored, filler()]);
  assert.equal(transcript.split('"type":"result"').length, 2);
  const kept = await run("claude-code", [filler(), stored]);
  assert.equal(kept.transcript.split('"type":"result"').length, 2);
});

test("a secret in a result after the size limit is removed", async () => {
  const { outcome, transcript } = await run("claude-code", [
    filler(),
    claudeResult({ result: `used ${SECRET}`, structured_output: { verdict: "pass", SECRET } }),
  ]);
  assert.match(transcript, /"result":"used \[REDACTED\]"/u);
  assert.equal(transcript.includes(SECRET), false);
  assert.equal(JSON.stringify(outcome).includes(SECRET), false);
});

test("a line over its own bound is never kept, and an older result does not stand in for it", async () => {
  const pass = { structured_output: { verdict: "pass" } };
  const before = await run("claude-code", [filler(OVER_RESULT_BOUND), claudeResult(pass)]);
  assert.deepEqual(before.outcome.structuredOutput, { verdict: "pass" });
  assert.ok(before.transcript.length < 2 * MAX_OUTPUT_BYTES);

  const oversized = claudeResult({ ...pass, result: "x".repeat(OVER_RESULT_BOUND) });
  const message = codexMessage('{"verdict":"pass"}');
  for (const [harness, events] of [
    ["claude-code", [filler(), claudeResult(pass), oversized]],
    ["claude-code", [claudeResult(pass), filler(), oversized]],
    ["codex", [message, filler(), codexMessage("x".repeat(OVER_RESULT_BOUND))]],
  ] as const) {
    const last = await run(harness, events);
    assert.equal(last.runResult.failureClass, "schema-invalid");
    assert.equal(last.outcome.structuredOutput, undefined);
    assert.equal(last.transcript.length, MAX_OUTPUT_BYTES);
  }
});
