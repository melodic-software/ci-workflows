import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import type { AgentInvocation } from "#shared/kernel/index.ts";

import { isolatedSandbox } from "./harnesses.fixture.ts";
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

interface RunOptions {
  readonly storedEvents?: number;
  readonly liveLogWriter?: (text: string) => void;
}

async function runStage(
  overrides: Partial<AgentInvocation>,
  events: readonly unknown[],
  { storedEvents = events.length, liveLogWriter }: RunOptions = {},
) {
  let outcome = {};
  await withTempRoot("research-web-access-", async (tempRoot, outputDir) => {
    const { runResult, outcome: written } = await createExecutionPipeline({
      processExecutor: async (_command, _args, { onStdoutLine }) => {
        const lines = events.map((event) => JSON.stringify(event));
        for (const line of lines) onStdoutLine?.(line);
        return {
          exitCode: 0,
          stderr: "",
          stdout: lines.slice(0, storedEvents).join("\n"),
          outputCut: storedEvents < lines.length ? "stdout" : undefined,
        };
      },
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
      invocation: makeInvocation(tempRoot, { stage: "research", allowedTools: [], ...overrides }),
      outputDir,
      promptText: "Research.",
      jsonSchema: { type: "object", required: ["markdown"] },
      liveLog: liveLogWriter !== undefined,
      liveLogWriter,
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
    [init(), ...page("1"), ...denied("2", "Read"), end([unchecked("2")])],
  ]) {
    const run = await runStage({ toolProfile: "readonly-research" }, events);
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
    [/stopped checking/u, [init(), ...page("1"), end([unchecked("unseen")])]],
  ] as const) {
    const run = await runStage({ toolProfile: "readonly-research" }, [...events]);
    assert.equal(run.status, "error", String(reason));
    assert.equal(run.failureClass, "incomplete", String(reason));
    assert.equal(run.hasReport, false, String(reason));
    assert.match(run.problems, reason);
  }
});

test("web access is judged by the whole run, also when its stored output was cut", async () => {
  const start = [init(), ...page("1")];
  const otherMode = init({ permissionMode: "default" });
  for (const [storedEvents, events, status, problem] of [
    [
      3,
      [...start, ...denied("2", "WebSearch"), end([unchecked("2")])],
      "error",
      /stopped checking/u,
    ],
    [
      3,
      [...start, ...denied("2", "WebSearch"), ...page("3"), end([unchecked("2")])],
      "pass",
      /size cap/u,
    ],
    [1, [...start, end()], "pass", /size cap/u],
    [3, [...start, otherMode, ...page("2"), end()], "fail", /permission mode default/u],
  ] as const) {
    const run = await runStage({ toolProfile: "readonly-research" }, events, { storedEvents });
    assert.equal(run.status, status, run.problems);
    assert.equal(run.hasReport, status === "pass", run.problems);
    assert.match(run.problems, problem);
  }
});

test("a live log that fails does not hide a later change of the permission mode", async () => {
  let failed = false;
  const run = await runStage(
    { toolProfile: "readonly-inspect" },
    [init(), ...page("1"), init({ permissionMode: "default" }), end()],
    {
      storedEvents: 3,
      liveLogWriter: (text) => {
        if (!text.includes("WebFetch")) return;
        failed = true;
        throw new Error("the live log is gone");
      },
    },
  );
  assert.equal(failed, true);
  assert.equal(run.failureClass, "policy-denied", run.problems);
  assert.equal(run.hasReport, false);
});

test("a shell that reaches every host needs auto mode, one that reaches only GitHub does not", async () => {
  const shell = { tools: ["Read", "Bash"], sandbox: isolatedSandbox("bwrap") };
  const started = (permissionMode: string) => init({ permissionMode, tools: ["Read", "Bash"] });
  for (const [permissionMode, events, status] of [
    ["auto", [started("auto"), end()], "pass"],
    ["auto", [started("default"), end()], "fail"],
    ["auto", [...call("1", "Bash", "Text"), end()], "fail"],
    ["dontAsk", [started("dontAsk"), ...call("1", "Bash", "Text"), end()], "pass"],
  ] as const) {
    const run = await runStage({ ...shell, permissionMode }, [...events]);
    assert.equal(run.status, status, run.problems);
    assert.equal(run.hasReport, status === "pass");
  }
});

test("another stage may open no page, but fails when it had web tools outside auto mode", async () => {
  const noWeb = { permissionMode: "dontAsk", tools: ["Read"] };
  for (const event of [init(), init(noWeb)]) {
    const run = await runStage({ toolProfile: "readonly-inspect" }, [event, end()]);
    assert.equal(run.status, "pass", run.problems);
    assert.equal(run.hasReport, true);
  }
  for (const toolProfile of ["readonly-inspect", "readonly-research"] as const) {
    for (const [mode, events] of [
      ["default", [init({ permissionMode: "default" }), end()]],
      ["undefined", [...page("1"), end()]],
    ] as const) {
      const run = await runStage({ toolProfile }, [...events]);
      assert.equal(run.status, "fail", mode);
      assert.equal(run.failureClass, "policy-denied", mode);
      assert.equal(run.hasReport, false, mode);
      assert.ok(run.problems.includes(`not checked: it ran in permission mode ${mode}`), mode);
    }
  }
});
