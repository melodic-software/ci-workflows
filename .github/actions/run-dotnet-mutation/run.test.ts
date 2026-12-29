import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import temporaryDirectories from "../../scripts/temporary-directories.cjs";
import { runDotnetMutation } from "./run.ts";

const { makeTemporaryDirectory } = temporaryDirectories;

function writeReport(reportDir: string): void {
  fs.mkdirSync(path.join(reportDir, "reports"), { recursive: true });
  fs.writeFileSync(path.join(reportDir, "reports", "mutation-report.md"), "# Mutation Report\n");
}

test("runDotnetMutation installs dotnet-stryker, runs it, appends markdown summary, and handles advisory mode", () => {
  const dir = makeTemporaryDirectory("dotnet-mutation-");
  const toolDir = path.join(dir, "tools");
  const reportDir = path.join(dir, "report");
  const ghPath = path.join(dir, "gh-path");
  const summary = path.join(dir, "summary.md");
  fs.writeFileSync(ghPath, "");
  fs.writeFileSync(summary, "");

  const calls: Array<{
    command: string;
    args: readonly string[];
    cwd?: string;
  }> = [];
  const stdout: string[] = [];

  const rc = runDotnetMutation(
    {
      TOOL_DIR: toolDir,
      REPORT_DIR: reportDir,
      STRYKER_VERSION: "5.2.0",
      STRYKER_WORKING_DIRECTORY: dir,
      STRYKER_SINCE: "origin/main",
      STRYKER_SOLUTION: "App.sln",
      STRYKER_PROJECT: "App.csproj",
      FAIL_ON_THRESHOLD: "false",
      GITHUB_PATH: ghPath,
      GITHUB_STEP_SUMMARY: summary,
    },
    {
      writeStdout: (c) => stdout.push(c),
      spawn: (command, args, options) => {
        calls.push({
          command,
          args,
          ...(options.cwd ? { cwd: options.cwd } : {}),
        });
        if (command.endsWith("dotnet-stryker")) {
          writeReport(reportDir);
          return { status: 2 };
        }
        return { status: 0 };
      },
    },
  );

  assert.equal(rc, 0);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0]?.args, [
    "tool",
    "install",
    "dotnet-stryker",
    "--tool-path",
    toolDir,
    "--version",
    "5.2.0",
  ]);
  assert.deepEqual(calls[1]?.args, [
    "--output",
    reportDir,
    "--reporter",
    "markdown",
    "--reporter",
    "json",
    "--since:origin/main",
    "--solution",
    "App.sln",
    "--project",
    "App.csproj",
  ]);
  assert.equal(fs.readFileSync(ghPath, "utf8"), `${toolDir}\n`);
  assert.equal(fs.readFileSync(summary, "utf8"), "# Mutation Report\n");
  assert.match(stdout.join(""), /dotnet-stryker exited 2 in advisory mode/u);
});

test("runDotnetMutation propagates non-zero exit when fail-on-threshold is true", () => {
  const dir = makeTemporaryDirectory("dotnet-mutation-fail-");
  const toolDir = path.join(dir, "tools");
  const reportDir = path.join(dir, "report");
  fs.mkdirSync(toolDir, { recursive: true });
  fs.writeFileSync(path.join(toolDir, "dotnet-stryker"), "#!/bin/sh\n", {
    mode: 0o755,
  });

  const rc = runDotnetMutation(
    {
      TOOL_DIR: toolDir,
      REPORT_DIR: reportDir,
      FAIL_ON_THRESHOLD: "true",
    },
    {
      spawn: () => {
        writeReport(reportDir);
        return { status: 3 };
      },
      writeStdout: () => {},
    },
  );
  assert.equal(rc, 3);
});

for (const status of [1, 0, null]) {
  test(`a mutation test that exits ${String(status)} without a report fails in advisory mode`, () => {
    const dir = makeTemporaryDirectory("dotnet-mutation-no-report-");
    const stdout: string[] = [];
    const rc = runDotnetMutation(
      {
        TOOL_DIR: path.join(dir, "tools"),
        REPORT_DIR: path.join(dir, "report"),
        FAIL_ON_THRESHOLD: "false",
      },
      {
        spawn: (command) => ({ status: command === "dotnet" ? 0 : status }),
        writeStdout: (chunk) => stdout.push(chunk),
      },
    );
    assert.equal(rc, 1);
    assert.match(stdout.join(""), /^::error::dotnet-stryker .* wrote no report/mu);
  });
}

test("runDotnetMutation runs the requested version when the tool path holds another one", () => {
  const dir = makeTemporaryDirectory("dotnet-mutation-pin-");
  const toolDir = path.join(dir, "tools");
  const strykerBin = path.join(toolDir, "dotnet-stryker");
  const store = path.join(toolDir, ".store", "dotnet-stryker");
  const calls: string[] = [];
  const runVersion = (version: string) =>
    runDotnetMutation(
      {
        TOOL_DIR: toolDir,
        REPORT_DIR: path.join(dir, "report"),
        STRYKER_VERSION: version,
      },
      {
        writeStdout: () => {},
        spawn: (command, args) => {
          const verb = args[1] ?? "";
          calls.push(command === strykerBin ? fs.readFileSync(command, "utf8") : verb);
          if (verb === "uninstall") {
            fs.rmSync(strykerBin);
            fs.rmSync(store, { recursive: true });
          }
          if (verb === "install") {
            fs.mkdirSync(path.join(store, version), { recursive: true });
            fs.writeFileSync(strykerBin, version, { mode: 0o755 });
          }
          if (command === strykerBin) writeReport(path.join(dir, "report"));
          return { status: 0 };
        },
      },
    );

  assert.deepEqual(["5.2.0", "5.2.0", "5.1.0"].map(runVersion), [0, 0, 0]);
  assert.deepEqual(calls, ["install", "5.2.0", "5.2.0", "uninstall", "install", "5.1.0"]);
});

test("runDotnetMutation stops without its directories, its tool or a report", () => {
  const dir = makeTemporaryDirectory("dotnet-mutation-stop-");
  const env = { TOOL_DIR: path.join(dir, "tools"), REPORT_DIR: path.join(dir, "report") };
  const run = (over: NodeJS.ProcessEnv, statuses: (number | null)[]) => {
    const stdout: string[] = [];
    const rc = runDotnetMutation(
      { ...env, ...over },
      {
        spawn: () => ({ status: statuses.shift() ?? null }),
        writeStdout: (chunk) => stdout.push(chunk),
      },
    );
    return { rc, text: stdout.join("") };
  };
  for (const missing of [{ TOOL_DIR: "" }, { REPORT_DIR: "" }]) {
    const { rc, text } = run(missing, []);
    assert.equal(rc, 1);
    assert.match(text, /TOOL_DIR and REPORT_DIR are required/u);
  }
  assert.deepEqual(run({}, [7]), { rc: 7, text: "" });
  assert.deepEqual(run({}, [null]), { rc: 1, text: "" });
  for (const [status, rc] of [
    [0, 1],
    [3, 3],
    [null, 1],
  ] as const) {
    const result = run({}, [0, status]);
    assert.equal(result.rc, rc);
    assert.match(result.text, /^::error::dotnet-stryker exited .* wrote no report/u);
  }
});
