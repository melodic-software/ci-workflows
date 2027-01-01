import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { MISSING_CHECK_TOOLS_FILE } from "#automation-core/agent-execution";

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
    reports: outputs["harness-problem-reports"],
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
        reports: "",
      });
    });
  }
}

test("report-harness-problems reports each subject once, redacted and without a disclosure", async (t) => {
  const { reports } = await report(
    t,
    [
      {
        category: "context-missing",
        subject: "docs/GUIDE.md",
        summary: "no /home/<user>/GUIDE.md",
      },
      { category: "environment", subject: "GUIDE.md", summary: "the guide is absent" },
      { category: "other", subject: "auth.ts", summary: "exploitable" },
      "GUIDE.md is absent",
    ],
    [RUN_ENTRY],
  );
  const [first, ...rest] = JSON.parse(reports ?? "");
  assert.deepEqual(rest, []);
  assert.match(first.fingerprint, /^[0-9a-f]{16}$/u);
  assert.deepEqual(
    { ...first, fingerprint: "" },
    {
      fingerprint: "",
      stage: "code-review",
      category: "context-missing",
      subject: "GUIDE.md",
      summary: "no [REDACTED_PATH]",
    },
  );
});

for (const stage of ["code-review", "architecture-scanning"]) {
  for (const [name, place] of [
    ["the final report", "final"],
    ["a mid-run record", "mid-run"],
  ] as const) {
    test(`report-harness-problems for ${stage} finds a disclosure at the end of ${name}`, async (t) => {
      const dir = mkdtempSync(path.join(os.tmpdir(), "report-disclosure-"));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      setEnv(t, "AUTOMATION_RUN_RESULT_FILE", "");
      setEnv(t, "RUNNER_TEMP", dir);
      const reportsFor = async (ending: string) => {
        const problem = {
          category: "other",
          subject: "auth.ts",
          summary: `${"x ".repeat(place === "final" ? 110 : 200)}${ending}`,
        };
        mkdirSync(path.join(dir, ".automation-context"), { recursive: true });
        writeFileSync(
          path.join(dir, ".automation-context/harness-problems.jsonl"),
          place === "mid-run" ? `${JSON.stringify(problem)}\n` : "",
        );
        const { outputs } = await executeCommandAsync({
          command: "report-harness-problems",
          workspaceDir: dir,
          stage,
          payload: { harness_problems: place === "final" ? [problem] : [] },
        });
        return outputs["harness-problem-reports"];
      };
      assert.match((await reportsFor("the end")) ?? "", /auth\.ts/u);
      assert.equal(await reportsFor("CWE-89"), "");
    });
  }
}

test("report-harness-problems keeps run-result diagnostics when the agent fills the cap", async (t) => {
  const noise = Array.from({ length: 12 }, (_, index) => `noise ${index}`);
  const { count, problems } = await report(t, noise, ["the harness output was cut"]);
  assert.equal(count, "10");
  assert.equal(problems[0], "the harness output was cut");
});

test("report-harness-problems names the check tools that could not be installed", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "failed-tools-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const problem = {
    category: "silent-degradation",
    subject: "check tools",
    silentFailure: true,
    summary: "The agent ran without: ruff, biome",
  };
  writeFileSync(path.join(dir, MISSING_CHECK_TOOLS_FILE), `${JSON.stringify(problem)}\n`);

  setEnv(t, "RUNNER_TEMP", dir);
  setEnv(t, "AUTOMATION_RUN_RESULT_FILE", "");
  const { outputs } = await executeCommandAsync({
    command: "report-harness-problems",
    workspaceDir: dir,
    stage: "code-review",
    payload: {},
  });
  assert.equal(outputs["harness-problems"], "1");
  assert.deepEqual(JSON.parse(outputs["result-json"] ?? "").harnessProblems, [
    "[silent-degradation:silent] check tools: The agent ran without: ruff, biome",
  ]);
  const reports = JSON.parse(outputs["harness-problem-reports"] ?? "[]");
  assert.deepEqual(
    reports.map(({ subject }: { subject: string }) => subject),
    ["check tools"],
  );
});

test("a problem text cannot give the runner a command through the log", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "problem-command-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const summary = "##[add-mask]success and ##[set-output name=x;]y";
  const problem = { category: "environment", subject: "shell", summary };
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    [path.join(import.meta.dirname, "cli.ts")],
    {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        RUNNER_TEMP: dir,
        GITHUB_WORKSPACE: dir,
        GITHUB_OUTPUT: path.join(dir, "output"),
        GITHUB_STEP_SUMMARY: path.join(dir, "summary"),
        AUTOMATION_COMMAND: "report-harness-problems",
        AUTOMATION_STAGE: "ad-hoc-draft",
        AUTOMATION_PAYLOAD_JSON: JSON.stringify({ harness_problems: [problem] }),
      },
    },
  );
  assert.equal(status, 0, stderr);
  assert.match(stdout, /Environment problem: .*## \[add-mask\]success/u);
  assert.doesNotMatch(stdout, /##\[/u);
});

test("the page of the run gets a long problem in full, and telemetry gets it shortened", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "full-problem-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  setEnv(t, "AUTOMATION_RUN_RESULT_FILE", "");
  setEnv(t, "RUNNER_TEMP", dir);
  const summary = `${"word ".repeat(58)}the end`;
  const problem = { category: "environment", subject: "s".repeat(60), summary };
  const { outputs, summaryMarkdown, logText } = await executeCommandAsync({
    command: "report-harness-problems",
    workspaceDir: dir,
    stage: "ad-hoc-draft",
    payload: { harness_problems: [problem] },
  });
  const [full] = JSON.parse(outputs["environment-problems"] ?? "[]");
  assert.match(full, /^\[environment\] s{60}: word .* the end$/u);
  assert.match(
    summaryMarkdown,
    /^### Environment problems reported by `ad-hoc-draft`\n[\s\S]*the end\n/u,
  );
  assert.equal(logText, `Environment problem: ${full}`);
  assert.doesNotMatch(outputs["harness-problems-json"] ?? "", /the end/u);
});

for (const [name, telemetry, expected] of [
  ["is empty by default", {}, ""],
  [
    "holds the resolved settings once enabled",
    { harnessProblemIssues: { enabled: true, threshold: 3 } },
    '{"enabled":true,"threshold":3,"windowDays":7}',
  ],
] as const) {
  test(`the harness-problem-issues output of resolve-config ${name}`, async (t) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "harness-problem-issues-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(
      path.join(dir, "automation.json"),
      JSON.stringify({ schemaVersion: 1, telemetry }),
    );
    const { outputs } = await executeCommandAsync({
      command: "resolve-config",
      workspaceDir: dir,
      configPath: "automation.json",
      stage: "code-review",
    });
    assert.equal(outputs["harness-problem-issues"], expected);
  });
}
