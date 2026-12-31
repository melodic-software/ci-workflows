import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import type { AgentInvocation } from "#shared/kernel/index.ts";

import { isolatedSandbox, makeInvocation } from "./harnesses.fixture.ts";
import { createExecutionPipeline, createProcessTransport, HARNESS_DRIVERS } from "./index.ts";
import {
  EXPLORATION_REQUEST,
  makeInvocation as makePipelineInvocation,
  withTempRoot,
} from "./pipeline.fixture.ts";
import { parseAgentStream } from "./stream-parser.ts";
import type { TransportRequest } from "./transport.ts";

const TIMEOUT_MS = 20 * 60_000;
const claude = HARNESS_DRIVERS["claude-code"];

function prepare(overrides: Partial<AgentInvocation>) {
  const prepared = claude.prepareInvocation({
    invocation: makeInvocation({ sandbox: isolatedSandbox("bwrap"), ...overrides }),
    promptText: "Go.",
    timeoutMs: TIMEOUT_MS,
  });
  prepared.cleanup();
  const args = prepared.args ?? [];
  return {
    tools: (args[args.indexOf("--tools") + 1] ?? "").split(","),
    allowed: (args[args.indexOf("--allowedTools") + 1] ?? "").split(","),
    env: prepared.env,
    prompt: prepared.stdinText,
  };
}

test("the limit loads both tools, and sets both variables from itself and the time limit", () => {
  const { tools, allowed, env, prompt } = prepare({ tools: ["Read"], maxSubagents: 5 });
  assert.deepEqual(tools, ["Read", "Agent", "Workflow"]);
  assert.equal(allowed.includes("Workflow"), false, "an allowed tool skips the auto mode check");
  assert.equal(env.CLAUDE_CODE_WORKFLOW_MAX_CONCURRENT_AGENTS, "5");
  assert.equal(env.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS, "5");
  assert.equal(env.CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS, String(TIMEOUT_MS));
  assert.match(prompt, /max_subagents=5\./u);
});

test("without the limit, and in a run without tools, nothing is loaded", () => {
  const off = prepare({ tools: ["Read"] });
  assert.deepEqual(off.tools, ["Read"]);
  assert.equal(
    Object.keys(off.env).some((name) => /SUBAGENT|WORKFLOW|BG_WAIT/u.test(name)),
    false,
  );
  assert.equal(off.prompt.includes("subagent"), false);
  assert.deepEqual(prepare({ tools: [], maxSubagents: 5 }).tools, [""]);
});

const started = (id: string, type = "local_agent") => ({
  type: "system",
  subtype: "task_started",
  task_id: id,
  task_type: type,
});
const progress = (id: string, indexes: readonly number[]) => ({
  type: "system",
  subtype: "task_progress",
  task_id: id,
  workflow_progress: [
    { type: "workflow_phase", index: 90 },
    ...indexes.map((index) => ({ type: "workflow_agent", index })),
  ],
});

test("subagents and the agents of every workflow count once, the queued ones too", () => {
  const count = claude.subagents?.createCounter();
  const events = [
    [started("shell", "local_bash"), 0],
    [started("a"), 1],
    [started("w", "local_workflow"), 1],
    [progress("w", [1, 2, 3]), 4],
    [progress("w", [2]), 4],
    [progress("x", [1]), 5],
    [started("b"), 6],
    [{ type: "user", message: { content: '"subtype":"task_started"' } }, 6],
  ] as const;
  for (const [event, expected] of events) {
    assert.equal(count?.(JSON.stringify(event)), expected, JSON.stringify(event));
  }
});

const RESULT = { type: "result", subtype: "success", result: "done", num_turns: 1 };
const FAKE_CLI = `
const fs = require("node:fs");
const dir = process.env.HOME + "/.claude/projects/p/s/subagents/workflows/wf_1";
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(dir + "/agent-a1.jsonl", [
  { type: "api-request", agentId: "a1" },
  { type: "assistant", agentId: "a1", message: { id: "m9", content: [{ type: "text", text: "from the workflow, with TOKEN" }] } },
].map((line) => JSON.stringify(line)).join("\\n").replace("TOKEN", process.env.CLAUDE_CODE_OAUTH_TOKEN));
fs.writeFileSync(dir + "/outside", JSON.stringify({ type: "user", agentId: "linked" }));
fs.symlinkSync(dir + "/outside", dir + "/agent-a2.jsonl");
fs.symlinkSync(dir + "/nothing", dir + "/agent-a3.jsonl");
const other = process.env.HOME + "/.claude/projects/p/s2/subagents";
fs.mkdirSync(other, { recursive: true });
fs.symlinkSync(dir + "/..", other + "/workflows");
process.on("SIGTERM", () => { console.log(JSON.stringify({ type: "log", text: "ended" })); process.exit(143); });
for (const line of JSON.parse(process.env.EVENTS)) console.log(JSON.stringify(line));
if (process.env.HANG) setInterval(() => {}, 1000);
`;

async function run(events: readonly object[], hang: boolean) {
  let report: Awaited<ReturnType<ReturnType<typeof createExecutionPipeline>["run"]>> | undefined;
  let transcript = "";
  await withTempRoot("subagents-", async (tempRoot, outputDir) => {
    const real = createProcessTransport();
    report = await createExecutionPipeline().run({
      ...EXPLORATION_REQUEST,
      runId: "run-1",
      invocation: makePipelineInvocation(tempRoot, { maxSubagents: 2 }),
      outputDir,
      promptText: "Go.",
      timeoutMs: 20_000,
      transport: {
        execute: (request: TransportRequest) =>
          real.execute({
            ...request,
            command: process.execPath,
            args: ["-e", FAKE_CLI],
            env: { ...request.env, EVENTS: JSON.stringify(events), ...(hang ? { HANG: "1" } : {}) },
          }),
      },
    });
    transcript = fs.readFileSync(path.join(outputDir, "transcript.jsonl"), "utf8");
  });
  assert.ok(report);
  return {
    ...report,
    transcript: transcript
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line)),
  };
}

test("a run that asks for more subagents than its limit is stopped with a clear message", async () => {
  const { runResult, outcome, transcript } = await run(
    [started("a"), started("w", "local_workflow"), progress("w", [1, 2])],
    true,
  );
  assert.equal(runResult.status, "error");
  assert.equal(runResult.stopReason, "budget-exhausted");
  assert.match(
    JSON.stringify(outcome.harnessProblems),
    /stopped because it asked for more than 2 subagents, the limit in execution\.harnessSettings\.claude-code\.maxSubagents of automation\.json/u,
  );
  assert.equal(transcript.at(-1).text, "ended", "the output after the stop is kept");
});

test("a run that also broke the policy is reported for that, so it hands over nothing", async () => {
  const init = { type: "system", subtype: "init", permissionMode: "default", tools: ["WebFetch"] };
  const { runResult } = await run([init, progress("w", [1, 2, 3])], true);
  assert.equal(runResult.stopReason, "policy-blocked");
});

test("a run at its limit ends normally, and its transcript holds the agents of a workflow", async () => {
  const { runResult, transcript } = await run([started("a"), progress("w", [1]), RESULT], false);
  assert.equal(runResult.status, "pass");
  assert.equal(transcript.at(-1).type, "result");
  const [saved, ...others] = transcript.filter((line) => line.agent_id === "a1");
  assert.deepEqual(others, []);
  assert.equal(JSON.stringify(transcript).includes("linked"), false, "a link could lead anywhere");
  assert.equal(
    transcript.indexOf(saved),
    1,
    "later it could hide a usage limit reached at the end",
  );
  assert.equal(saved.parent_tool_use_id, "wf_1");
  assert.match(saved.message.content[0].text, /^from the workflow, with (?!Bearer)/u);
  assert.equal(JSON.stringify(transcript).includes("super-secret-oauth-9876"), false);
});

test("usage covers every subagent, turns only the main agent, and a subagent's text is no answer", () => {
  const say = (id: string, text: string, parent: string | null = null) => ({
    type: "assistant",
    parent_tool_use_id: parent,
    message: { id, model: "m", content: [{ type: "text", text }] },
  });
  const result = (text: string, inputTokens: number) => ({
    ...RESULT,
    result: text,
    usage: { input_tokens: 1 },
    modelUsage: {
      big: { inputTokens, outputTokens: 5, cacheReadInputTokens: 7, contextWindow: 9 },
      small: { inputTokens: 1, outputTokens: 1, cacheCreationInputTokens: 3 },
    },
  });
  const parsed = parseAgentStream(
    [
      say("m1", "started"),
      result("started", 10),
      say("m2", '{"verdict":"pass"}', "toolu_1"),
      say("m3", "finished"),
      { ...result("finished", 100), result: "" },
      say("m4", '{"verdict":"pass"}', "wf_1"),
    ]
      .map((event) => JSON.stringify(event))
      .join("\n"),
  );
  assert.equal(parsed.turnsUsed, 2);
  assert.deepEqual(parsed.usage, {
    inputTokens: 101,
    outputTokens: 6,
    cacheReadTokens: 7,
    cacheWriteTokens: 3,
    reasoningTokens: 0,
    contextWindowTokens: null,
  });
  assert.equal(parsed.structuredOutput, undefined);
  assert.equal(parsed.finalText.includes("verdict"), false);
});

test("a worktree that a subagent leaves behind is removed, and an older one stays", async () => {
  await withTempRoot("subagent-worktrees-", async (tempRoot) => {
    const worktrees = path.join(tempRoot, ".claude", "worktrees");
    const runWith = (during: () => void) => {
      const prepared = claude.prepareInvocation({
        invocation: makePipelineInvocation(tempRoot, { maxSubagents: 2 }),
        promptText: "Go.",
      });
      const restore = prepared.prepareCheckout?.();
      during();
      restore?.();
      prepared.cleanup();
    };
    runWith(() => fs.mkdirSync(path.join(worktrees, "agent-1"), { recursive: true }));
    assert.equal(fs.existsSync(worktrees), false);
    fs.mkdirSync(worktrees);
    runWith(() => fs.mkdirSync(path.join(worktrees, "agent-2")));
    assert.equal(fs.existsSync(worktrees), true);
  });
});
