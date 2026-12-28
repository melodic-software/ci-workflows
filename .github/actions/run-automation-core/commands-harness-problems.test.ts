import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { executeCommandAsync } from "./cli.ts";

function setEnv(t: TestContext, name: string, value: string): void {
  const saved = process.env[name];
  process.env[name] = value;
  t.after(() => {
    if (saved === undefined) delete process.env[name];
    else process.env[name] = saved;
  });
}

async function report(
  t: TestContext,
  structured: readonly unknown[],
  fromRun: readonly unknown[],
  stage = "code-review",
) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "report-problems-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const runResultFile = path.join(dir, "run-result.v1.json");
  writeFileSync(runResultFile, JSON.stringify({ harnessProblems: fromRun }), "utf8");
  setEnv(t, "AUTOMATION_RUN_RESULT_FILE", runResultFile);
  setEnv(t, "RUNNER_TEMP", dir);
  const { outputs } = await executeCommandAsync({
    command: "report-harness-problems",
    workspaceDir: dir,
    stage,
    payload: { harness_problems: structured },
  });
  return {
    count: outputs["harness-problems"],
    problems: JSON.parse(outputs["result-json"] ?? "{}").harnessProblems as string[],
  };
}

const RUN_ENTRY = { category: "tool-error", tool: "Read", summary: "Context file missing" };

for (const [name, structured] of [
  ["a plain string", "context file  missing"],
  ["a formatted string", "[tool-error/Read] Context file missing"],
  ["an object with an unknown category", { category: "made-up", summary: "Context file missing" }],
] as const) {
  for (const stage of ["code-review", "architecture-scanning"]) {
    test(`report-harness-problems for ${stage} counts a run-result entry and ${name} once`, async (t) => {
      assert.deepEqual(await report(t, [structured], [RUN_ENTRY], stage), {
        count: "1",
        problems: ["[tool-error/Read] Context file missing"],
      });
    });
  }
}

test("report-harness-problems keeps run-result diagnostics when the agent fills the cap", async (t) => {
  const noise = Array.from({ length: 12 }, (_, index) => `noise ${index}`);
  const { count, problems } = await report(t, noise, ["the harness output was cut"]);
  assert.equal(count, "10");
  assert.equal(problems[0], "the harness output was cut");
});
