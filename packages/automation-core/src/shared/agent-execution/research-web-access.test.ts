import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import { createExecutionPipeline } from "./index.ts";
import { makeInvocation, withTempRoot } from "./pipeline.fixture.ts";

const WEB = ["WebFetch", "WebSearch"];

const init = (fields = {}) => ({
  type: "system",
  subtype: "init",
  permissionMode: "auto",
  tools: ["Glob", "Grep", "Read", ...WEB],
  ...fields,
});

function call(id: string, name: string, reply: unknown, isError = false) {
  return [
    { type: "assistant", message: { content: [{ type: "tool_use", id, name, input: {} }] } },
    {
      type: "user",
      message: {
        content: [{ type: "tool_result", tool_use_id: id, content: "Text", is_error: isError }],
      },
      tool_use_result: reply,
    },
  ];
}

const page = (id: string, code = 200) => call(id, "WebFetch", { code, result: "Text" });
const search = (id: string) => call(id, "WebSearch", { results: ["Text"] });
const denied = (id: string, name: string) => call(id, name, "Error: denied", true);
const unchecked = (id: string) => ({ tool_use_id: id, auto_mode_unchecked: "no_verdict" });

const end = (denials: readonly unknown[] = []) => ({
  type: "result",
  subtype: "success",
  num_turns: 3,
  structured_output: { markdown: "A report." },
  permission_denials: denials,
});

async function runStage(toolProfile: "readonly-research" | "readonly-inspect", events: unknown[]) {
  let outcome = {};
  await withTempRoot("research-web-access-", async (tempRoot, outputDir) => {
    const { runResult, outcome: written } = await createExecutionPipeline({
      processExecutor: async () => ({
        exitCode: 0,
        stderr: "",
        stdout: events.map((event) => JSON.stringify(event)).join("\n"),
      }),
    }).run({
      runId: "run-1",
      stage: "research",
      harness: "claude-code",
      provider: "anthropic",
      routing: {
        workType: "exploration",
        capabilityTier: "balanced",
        enforcement: "catalog-enforced",
      },
      allowedEffects: ["read-only"],
      invocation: makeInvocation(tempRoot, { stage: "research", allowedTools: [], toolProfile }),
      outputDir,
      promptText: "Research.",
      jsonSchema: { type: "object", required: ["markdown"] },
    });
    outcome = {
      status: runResult.status,
      failureClass: runResult.failureClass,
      hasReport: fs.existsSync(`${outputDir}/structured-output.json`),
      problems: JSON.stringify(written.harnessProblems ?? []),
    };
  });
  return outcome as { status: string; failureClass?: string; hasReport: boolean; problems: string };
}

test("research that opened a page keeps its report, also after single failed requests", async () => {
  for (const events of [
    [init(), ...search("1"), ...page("2"), end()],
    [init(), ...denied("1", "WebFetch"), ...page("2"), end([unchecked("1")])],
    [
      init(),
      ...page("1"),
      ...page("2", 404),
      ...denied("3", "WebFetch"),
      end([{ tool_use_id: "3" }]),
    ],
  ]) {
    const run = await runStage("readonly-research", events);
    assert.equal(run.status, "pass", run.problems);
    assert.equal(run.hasReport, true);
  }
});

test("research without working web access fails, names the reason and leaves no report", async () => {
  for (const [reason, events] of [
    [/without WebFetch and WebSearch/u, [end()]],
    [/without WebFetch/u, [init({ tools: ["Read", "WebSearch"] }), ...search("1"), end()]],
    [/opened no web page/u, [init(), end()]],
    [/opened no web page/u, [init(), ...search("1"), end()]],
    [/opened no web page/u, [init(), ...page("1", 404), end()]],
    [/opened no web page/u, [init(), ...denied("1", "WebFetch"), end([unchecked("1")])]],
    [
      /stopped checking/u,
      [init(), ...page("1"), ...denied("2", "WebSearch"), end([unchecked("2")])],
    ],
  ] as const) {
    const run = await runStage("readonly-research", [...events]);
    assert.equal(run.status, "error", String(reason));
    assert.equal(run.failureClass, "incomplete", String(reason));
    assert.equal(run.hasReport, false, String(reason));
    assert.match(run.problems, reason);
  }
});

test("another stage may open no page, but fails when it had web tools outside auto mode", async () => {
  const noWeb = { permissionMode: "dontAsk", tools: ["Read"] };
  for (const event of [init(), init(noWeb)]) {
    const run = await runStage("readonly-inspect", [event, end()]);
    assert.equal(run.status, "pass", run.problems);
    assert.equal(run.hasReport, true);
  }
  for (const stage of ["readonly-inspect", "readonly-research"] as const) {
    for (const [mode, events] of [
      ["default", [init({ permissionMode: "default" }), end()]],
      ["undefined", [...page("1"), end()]],
    ] as const) {
      const run = await runStage(stage, [...events]);
      assert.equal(run.status, "fail", mode);
      assert.equal(run.failureClass, "policy-denied", mode);
      assert.equal(run.hasReport, false, mode);
      assert.ok(run.problems.includes(`not checked: it ran in permission mode ${mode}`), mode);
    }
  }
});
