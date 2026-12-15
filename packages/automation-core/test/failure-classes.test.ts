import assert from "node:assert/strict";
import test from "node:test";
import {
  createProcessTransport,
  DEFAULT_OUTPUT_MAX_BYTES,
  parseAgentStream,
} from "../src/shared/agent-execution/index.ts";
import { apiError, runLeg, toolCall, toolResult } from "./run-leg.ts";

const say = (text: string) => ({
  type: "assistant",
  message: { content: [{ type: "text", text }] },
});
const read = (text: string) => [
  toolCall("read-1", "Read"),
  toolResult("read-1", text, false),
];
const limitEvent = (status: string, more: object = {}) => ({
  type: "rate_limit_event",
  rate_limit_info: { status, rateLimitType: "five_hour", ...more },
});
const CRASHED = {
  type: "result",
  subtype: "error_during_execution",
  is_error: true,
  num_turns: 1,
  errors: ["boom"],
};
const TURN_CAP = {
  type: "result",
  subtype: "error_max_turns",
  is_error: true,
  num_turns: 30,
  errors: ["Reached maximum number of turns (30)"],
};
const SESSION_LIMIT = apiError("You've hit your session limit", 429);
const REFUSED = [
  toolCall("doc-1", "StructuredOutput"),
  toolResult("doc-1", "Output does not match required schema", true),
];
const PROSE = (verdict: string) =>
  say(`\`\`\`json\n${JSON.stringify({ verdict })}\n\`\`\``);

type Case = readonly [
  name: string,
  events: readonly object[],
  failureClass: string,
  handoffReason: string | undefined,
  raw?: Parameters<typeof runLeg>[3],
];

const CASES: readonly Case[] = [
  ["a session limit", [SESSION_LIMIT], "rate-limit", "limit-stop"],
  ["status 429", [apiError("Try later", 429)], "rate-limit", "limit-stop"],
  ["status 529", [apiError("Try later", 529)], "overloaded", "limit-stop"],
  ["status 401", [apiError("Try later", 401)], "auth", "auth"],
  ["status 500", [apiError("rate limit", 500)], "shell-failed", undefined],
  [
    "a status on a successful result",
    [{ ...apiError("Done", 429), is_error: false }],
    "shell-failed",
    undefined,
  ],
  [
    "a low credit balance",
    [apiError("Credit balance is too low", 429)],
    "credit-stop",
    "credit-stop",
  ],
  [
    "a sign-in message with no status",
    [apiError("Invalid API key", null)],
    "shell-failed",
    undefined,
  ],
  [
    "a limit event and no result",
    [limitEvent("rejected")],
    "rate-limit",
    "limit-stop",
  ],
  [
    "a limit event while on overage",
    [limitEvent("rejected", { isUsingOverage: true })],
    "shell-failed",
    undefined,
  ],
  [
    "a limit event that cleared",
    [limitEvent("rejected"), limitEvent("allowed")],
    "shell-failed",
    undefined,
  ],
  [
    "a limit event, then another failure",
    [limitEvent("rejected"), CRASHED],
    "shell-failed",
    undefined,
  ],
  ...["rate limit", "Credit balance is too low", "401 unauthorized"].flatMap(
    (text): Case[] => [
      [
        `"${text}" in a file the agent read`,
        [...read(text), CRASHED],
        "shell-failed",
        undefined,
      ],
      [
        `"${text}" in the agent's own words`,
        [say(text), { ...apiError(text, null), errors: [] }],
        "shell-failed",
        undefined,
      ],
    ],
  ),
  [
    "a limit in stderr",
    [],
    "rate-limit",
    "limit-stop",
    { stderr: "HTTP 429 Too Many Requests" },
  ],
  [
    "a limit in stderr of a cut output",
    [],
    "shell-failed",
    undefined,
    { stderr: "HTTP 429 Too Many Requests", outputCut: true },
  ],
  [
    "a low credit balance in a cut output",
    [],
    "shell-failed",
    undefined,
    { stderr: "Credit balance is too low", outputCut: true },
  ],
  [
    "the turn cap",
    [...read("rate limit"), TURN_CAP],
    "max-turns",
    "limit-stop",
  ],
  [
    "the turn cap after a refused document",
    [...REFUSED, PROSE("maybe"), TURN_CAP],
    "max-turns",
    "limit-stop",
  ],
  [
    "a timeout after the turn cap",
    [TURN_CAP],
    "timeout",
    undefined,
    { timedOut: true },
  ],
  [
    "a failed Codex turn",
    [
      {
        type: "turn.failed",
        error: { message: "You've hit your usage limit." },
      },
    ],
    "rate-limit",
    "limit-stop",
    { harness: "codex-cli" },
  ],
  [
    "Codex command output",
    [
      {
        type: "item.completed",
        item: { type: "command_execution", output: "rate limit" },
      },
    ],
    "shell-failed",
    undefined,
    { harness: "codex-cli" },
  ],
  [
    "a failed Gemini result",
    [
      {
        type: "result",
        status: "error",
        error: { type: "Error", message: "429 Too Many Requests" },
      },
    ],
    "rate-limit",
    "limit-stop",
    { harness: "gemini-cli" },
  ],
];

for (const [name, events, failureClass, handoffReason, raw] of CASES) {
  test(`${name} is classed as ${failureClass}`, async () => {
    const report = await runLeg("code-review", events, 1, raw);
    assert.equal(report.runResult.failureClass, failureClass);
    assert.equal(report.outcome.handoffReason, handoffReason);
  });
}

test("the turn cap wins on a clean exit too", async () => {
  const report = await runLeg("code-review", [TURN_CAP], 0);
  assert.equal(report.runResult.failureClass, "max-turns");
  assert.equal(report.outcome.stopReason, "max-turns");
});

test("the turns used are the ones the result reports", () => {
  const events = [...Array.from({ length: 71 }, () => say("x")), TURN_CAP];
  const stream = events.map((event) => JSON.stringify(event)).join("\n");
  assert.equal(parseAgentStream(stream).turnsUsed, 30);
});

test("JSON in the agent's prose never replaces a refused document", async () => {
  const done = { type: "result", subtype: "success", num_turns: 2 };
  const refused = await runLeg(
    "code-review",
    [...REFUSED, PROSE("pass"), done],
    0,
  );
  assert.equal(refused.runResult.failureClass, "schema-invalid");
  assert.equal(refused.outcome.structuredOutput, undefined);

  const prose = await runLeg("code-review", [PROSE("pass"), done], 0);
  assert.equal(prose.runResult.status, "pass");
  assert.deepEqual(prose.outcome.structuredOutput, { verdict: "pass" });
});

for (const verdict of ["pass", "maybe"]) {
  test(`a refused document keeps its handoff after "${verdict}" in prose`, async () => {
    const report = await runLeg(
      "code-review",
      [...REFUSED, PROSE(verdict), SESSION_LIMIT],
      1,
    );
    assert.equal(report.runResult.failureClass, "schema-invalid");
    assert.equal(report.outcome.handoffReason, "limit-stop");
    assert.equal(report.outcome.structuredOutput, undefined);
  });
}

test("a cut output is recorded on the outcome", async () => {
  for (const [outputCut, recorded] of [
    [true, true],
    [false, false],
  ] as const) {
    const report = await runLeg("code-review", [CRASHED], 1, { outputCut });
    const problems = report.outcome.harnessProblems ?? [];
    assert.equal(
      problems.includes("the harness output passed the size cap and was cut"),
      recorded,
    );
  }
});

test("the process transport reports output past the size cap", async () => {
  for (const [stream, bytes, cut] of [
    ["stdout", DEFAULT_OUTPUT_MAX_BYTES + 1024 * 1024, true],
    ["stderr", DEFAULT_OUTPUT_MAX_BYTES + 1024 * 1024, true],
    ["stdout", 1024, undefined],
  ] as const) {
    const response = await createProcessTransport().execute({
      kind: "process",
      command: process.execPath,
      args: ["-e", `process.${stream}.write(Buffer.alloc(${bytes}, 120))`],
      cwd: import.meta.dirname,
      env: {},
      stdinText: "",
    });
    assert.equal(response.exitCode, 0);
    assert.equal(response.outputCut, cut);
  }
});
