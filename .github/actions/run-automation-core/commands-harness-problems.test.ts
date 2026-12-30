import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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

test("report-harness-problems names each optional check tool that failed to install", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "failed-tools-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, "bin");
  mkdirSync(bin);
  const hostTools = ["bash", "awk", "grep", "dirname", "install", "mktemp", "rm", "mkdir", "cat"];
  const which = 'for tool; do command -v "$tool"; done';
  const found = spawnSync("bash", ["-c", which, "_", ...hostTools], { encoding: "utf8" });
  for (const file of found.stdout.trim().split("\n")) {
    symlinkSync(file, path.join(bin, path.basename(file)));
  }
  for (const installer of ["uv", "npm"]) {
    writeFileSync(path.join(bin, installer), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  }
  const script = path.join(import.meta.dirname, "install-check-tools.sh");
  const install = spawnSync(path.join(bin, "bash"), [script], {
    encoding: "utf8",
    env: { PATH: bin, RUNNER_TEMP: dir, AUTOMATION_CHECK_TOOLS: '["ruff","biome"]' },
  });
  assert.equal(install.status, 0, install.stderr);

  setEnv(t, "RUNNER_TEMP", dir);
  setEnv(t, "AUTOMATION_RUN_RESULT_FILE", "");
  const { outputs } = await executeCommandAsync({
    command: "report-harness-problems",
    workspaceDir: dir,
    stage: "code-review",
    payload: {},
  });
  assert.equal(outputs["harness-problems"], "2");
  assert.deepEqual(
    JSON.parse(outputs["result-json"] ?? "").harnessProblems,
    ["ruff", "biome"].map(
      (tool) =>
        `[silent-degradation/${tool}:silent] Optional check tool ${tool} failed to install; continuing without it.`,
    ),
  );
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
