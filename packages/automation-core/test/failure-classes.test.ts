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
const read = (text: string) => [toolCall("read-1", "Read"), toolResult("read-1", text, false)];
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
const PROSE = (verdict: string) => say(`\`\`\`json\n${JSON.stringify({ verdict })}\n\`\`\``);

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
  ["status 500", [apiError("rate limit", 500)], "overloaded", "limit-stop"],
  ["status 503", [apiError("Try later", 503)], "overloaded", "limit-stop"],
  ["status 400", [apiError("Try later", 400)], "shell-failed", undefined],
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
  ["a limit event and no result", [limitEvent("rejected")], "rate-limit", "limit-stop"],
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
  ...["rate limit", "Credit balance is too low", "401 unauthorized"].flatMap((text): Case[] => [
    [`"${text}" in a file the agent read`, [...read(text), CRASHED], "shell-failed", undefined],
    [
      `"${text}" in the agent's own words`,
      [say(text), { ...apiError(text, null), errors: [] }],
      "shell-failed",
      undefined,
    ],
  ]),
  ["a limit in stderr", [], "rate-limit", "limit-stop", { stderr: "HTTP 429 Too Many Requests" }],
  [
    "a limit in stderr of a cut output",
    [],
    "shell-failed",
    undefined,
    { stderr: "HTTP 429 Too Many Requests", outputCut: "stdout" },
  ],
  [
    "a limit in a cut stderr",
    [],
    "shell-failed",
    undefined,
    { stderr: "HTTP 429 Too Many Requests", outputCut: "stderr" },
  ],
  [
    "a low credit balance in a cut output",
    [],
    "shell-failed",
    undefined,
    { stderr: "Credit balance is too low", outputCut: "stdout" },
  ],
  [
    "a low credit balance in a cut stderr",
    [],
    "shell-failed",
    undefined,
    { stderr: "Credit balance is too low", outputCut: "stderr" },
  ],
  ...(["stdout", "stderr"] as const).map(
    (outputCut): Case => [
      `an overload in stderr with a cut ${outputCut}`,
      [],
      "shell-failed",
      undefined,
      { stderr: "529 overloaded", outputCut },
    ],
  ),
  ["the turn cap", [...read("rate limit"), TURN_CAP], "max-turns", undefined],
  [
    "the turn cap after a refused document",
    [...REFUSED, PROSE("maybe"), TURN_CAP],
    "max-turns",
    undefined,
  ],
  ["a timeout after the turn cap", [TURN_CAP], "timeout", undefined, { timedOut: true }],
  [
    "the turn cap with a limit in stderr",
    [TURN_CAP],
    "max-turns",
    undefined,
    { stderr: "HTTP 429 Too Many Requests" },
  ],
  [
    "a changed workspace at the turn cap",
    [TURN_CAP],
    "policy-denied",
    undefined,
    { changesWorkspace: true },
  ],
  [
    "a limit after JSON in prose that fails the schema",
    [PROSE("maybe"), SESSION_LIMIT],
    "schema-invalid",
    "limit-stop",
  ],
  [
    "a timeout after JSON in prose that fails the schema",
    [PROSE("maybe")],
    "timeout",
    undefined,
    { timedOut: true },
  ],
  ["a status on an earlier result", [SESSION_LIMIT, CRASHED], "shell-failed", undefined],
  ["the turn cap on an earlier result", [TURN_CAP, CRASHED], "shell-failed", undefined],
  [
    "a limit event, then an API error with no status",
    [limitEvent("rejected"), apiError("Try later", null)],
    "rate-limit",
    "limit-stop",
  ],
  [
    "a limit event, then a stop signal",
    [limitEvent("rejected")],
    "rate-limit",
    "limit-stop",
    { exitCode: 143 },
  ],
  ...["rate limit", "401 unauthorized", "529 overloaded", "max_turns"].map(
    (text): Case => [
      `"${text}" in the error list`,
      [{ ...CRASHED, errors: [text] }],
      "shell-failed",
      undefined,
    ],
  ),
  ...["401 unauthorized", "max_turns"].map(
    (stderr): Case => [`"${stderr}" in stderr`, [], "shell-failed", undefined, { stderr }],
  ),
];

for (const [name, events, failureClass, handoffReason, raw] of CASES) {
  test(`${name} is classed as ${failureClass}`, async () => {
    const report = await runLeg("code-review", events, 1, raw);
    assert.equal(report.runResult.failureClass, failureClass);
    assert.equal(report.outcome.handoffReason, handoffReason);
  });
}

test("a review that changed the workspace gives no passing document", async () => {
  const { runResult, outcome } = await runLeg("code-review", [PROSE("pass")], 0, {
    changesWorkspace: true,
  });
  assert.equal(runResult.failureClass, "policy-denied");
  assert.equal(outcome.structuredOutput, undefined);
});

test("a refused document never hides a change that breaks the policy", async () => {
  const events = [...REFUSED, { type: "result", subtype: "success", num_turns: 2 }];
  const { runResult } = await runLeg("code-review", events, 0, { changesWorkspace: true });
  assert.equal(runResult.failureClass, "policy-denied");
  assert.equal(runResult.stopReason, "policy-blocked");
});

test("only the last result's problems are recorded", async () => {
  const report = await runLeg("code-review", [SESSION_LIMIT, CRASHED], 1);
  assert.deepEqual(report.outcome.harnessProblems, ["boom"]);
});

test("a document of a review that did not succeed is kept only for spec-verify or findings", async () => {
  for (const [stage, verdict, kept] of [
    ["code-review", "pass", false],
    ["code-review", "fail", true],
    ["spec-verify", "pass", true],
  ] as const) {
    const { outcome } = await runLeg(stage, [PROSE(verdict), CRASHED], 1);
    assert.equal(outcome.structuredOutput !== undefined, kept);
    assert.equal(outcome.structuredOutputPath !== undefined, kept);
    const [first] = outcome.harnessProblems ?? [];
    assert.equal(first === "the leg did not succeed, so its passing review is not used", !kept);
  }
});

test("the turn cap wins on a clean exit too", async () => {
  const report = await runLeg("code-review", [TURN_CAP], 0);
  assert.equal(report.runResult.failureClass, "max-turns");
  assert.equal(report.outcome.stopReason, "max-turns");
});

test("the turns used are the ones the result reports", () => {
  const turns = Array.from({ length: 71 }, () => say("x"));
  for (const [result, used] of [
    [TURN_CAP, 30],
    [{ ...CRASHED, num_turns: 0 }, 71],
  ] as const) {
    const stream = [...turns, result].map((event) => JSON.stringify(event));
    assert.equal(parseAgentStream(stream.join("\n")).turnsUsed, used);
  }
});

test("four parallel tool calls and an answer use two turns, as --max-turns 2 allows, though num_turns is 5", () => {
  const block = (id: string, more: object = {}) => ({
    type: "assistant",
    message: { id, model: "claude-opus-5-6", content: [] },
    ...more,
  });
  const stream = [
    ...Array.from({ length: 4 }, () => block("msg_1")),
    block("msg_sub", { parent_tool_use_id: "toolu_1" }),
    block("msg_2"),
    { type: "result", subtype: "success", num_turns: 5 },
  ].map((event) => JSON.stringify(event));
  assert.equal(parseAgentStream(stream.join("\n")).turnsUsed, 2);
});

test("JSON in the agent's prose never replaces a refused document", async () => {
  const done = { type: "result", subtype: "success", num_turns: 2 };
  const refused = await runLeg("code-review", [...REFUSED, PROSE("pass"), done], 0);
  assert.equal(refused.runResult.failureClass, "schema-invalid");
  assert.equal(refused.outcome.structuredOutput, undefined);

  const prose = await runLeg("code-review", [PROSE("pass"), done], 0);
  assert.equal(prose.runResult.status, "pass");
  assert.deepEqual(prose.outcome.structuredOutput, { verdict: "pass" });
});

for (const verdict of ["pass", "maybe"]) {
  test(`a refused document keeps its handoff after "${verdict}" in prose`, async () => {
    const report = await runLeg("code-review", [...REFUSED, PROSE(verdict), SESSION_LIMIT], 1);
    assert.equal(report.runResult.failureClass, "schema-invalid");
    assert.equal(report.outcome.handoffReason, "limit-stop");
    assert.equal(report.outcome.structuredOutput, undefined);
  });
}

test("a cut stdout gives a document only when the harness submitted one", async () => {
  const prose = await runLeg("work-implementation", [PROSE("pass")], 0, { outputCut: "stdout" });
  assert.equal(prose.runResult.failureClass, "schema-invalid");
  assert.equal(prose.outcome.structuredOutput, undefined);

  const submitted = {
    type: "result",
    subtype: "success",
    num_turns: 2,
    structured_output: { verdict: "pass" },
  };
  const kept = await runLeg("code-review", [submitted], 0, { outputCut: "stdout" });
  assert.equal(kept.runResult.status, "pass");
  assert.deepEqual(kept.outcome.structuredOutput, { verdict: "pass" });

  const intact = await runLeg("code-review", [PROSE("pass")], 0, { outputCut: "stderr" });
  assert.equal(intact.runResult.status, "pass");
  assert.deepEqual(intact.outcome.structuredOutput, { verdict: "pass" });
});

test("a cut output is recorded on the outcome", async () => {
  for (const [outputCut, recorded] of [
    ["stdout", true],
    ["stderr", true],
    [undefined, false],
  ] as const) {
    const report = await runLeg("code-review", [CRASHED], 1, { outputCut });
    const [first] = report.outcome.harnessProblems ?? [];
    assert.equal(first === "the harness output passed the size cap and was cut", recorded);
  }
});

test("the process transport reports output past the size cap", async () => {
  for (const [stream, bytes, cut] of [
    ["stdout", DEFAULT_OUTPUT_MAX_BYTES + 1024 * 1024, "stdout"],
    ["stderr", DEFAULT_OUTPUT_MAX_BYTES + 1024 * 1024, "stderr"],
    ["stdout", 1024, undefined],
  ] as const) {
    const response = await createProcessTransport().execute({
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

const IGNORES_TERM = 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);';
const LIFE_OF_THE_LEFT_PROGRAM_MS = 10_000;
const LEAVES_A_PROGRAM = `
  require("node:child_process")
    .spawn(process.execPath, ["-e", "setTimeout(() => {}, ${LIFE_OF_THE_LEFT_PROGRAM_MS})"], {
      detached: true,
      stdio: ["ignore", "inherit", "inherit"],
    })
    .unref();
`;

for (const [name, script, timedOut, exitCode] of [
  ["a program that ignores the request to stop ends at the time limit", IGNORES_TERM, true, 124],
  ["a finished program does not wait for one that it left running", LEAVES_A_PROGRAM, false, 0],
] as const) {
  test(name, { timeout: 30_000 }, async () => {
    const startedAt = performance.now();
    const response = await createProcessTransport(undefined, 200).execute({
      command: process.execPath,
      args: ["-e", `process.stdout.write("kept\\n");${script}`],
      cwd: import.meta.dirname,
      env: {},
      stdinText: "",
      timeoutMs: 2000,
    });
    assert.equal(response.timedOut, timedOut);
    assert.equal(response.exitCode, exitCode);
    assert.equal(response.stdout, "kept\n");
    assert.ok(performance.now() - startedAt < LIFE_OF_THE_LEFT_PROGRAM_MS);
  });
}
