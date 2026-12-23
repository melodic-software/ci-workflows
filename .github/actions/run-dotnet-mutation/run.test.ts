import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { runDotnetMutation } from "./run.ts";

test("runDotnetMutation installs dotnet-stryker, runs it, appends markdown summary, and handles advisory mode", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dotnet-mutation-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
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
          fs.mkdirSync(path.join(reportDir, "reports"), { recursive: true });
          fs.writeFileSync(
            path.join(reportDir, "reports", "mutation-report.md"),
            "# Mutation Report\n",
          );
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

test("runDotnetMutation propagates non-zero exit when fail-on-threshold is true", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dotnet-mutation-fail-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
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
      spawn: () => ({ status: 3 }),
      writeStdout: () => {},
    },
  );
  assert.equal(rc, 3);
});

test("runDotnetMutation runs the requested version when the tool path holds another one", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dotnet-mutation-pin-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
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
          calls.push(
            command === strykerBin ? fs.readFileSync(command, "utf8") : verb,
          );
          if (verb === "uninstall") {
            fs.rmSync(strykerBin);
            fs.rmSync(store, { recursive: true });
          }
          if (verb === "install") {
            fs.mkdirSync(path.join(store, version), { recursive: true });
            fs.writeFileSync(strykerBin, version, { mode: 0o755 });
          }
          return { status: 0 };
        },
      },
    );

  assert.deepEqual(["5.2.0", "5.2.0", "5.1.0"].map(runVersion), [0, 0, 0]);
  assert.deepEqual(calls, [
    "install",
    "5.2.0",
    "5.2.0",
    "uninstall",
    "install",
    "5.1.0",
  ]);
});
