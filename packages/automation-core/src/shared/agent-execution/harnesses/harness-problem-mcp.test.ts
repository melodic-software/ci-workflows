import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { buildProblemReportingMcpConfig } from "./harness-problem-mcp.ts";

test("the configured MCP server starts as a process and records a reported problem", (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-mcp-process-"));
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  const { mcpEntries, harnessProblemsSinkPath } = buildProblemReportingMcpConfig({
    enabled: true,
    isSingleShotNoTools: false,
    baseMcpEntries: [],
    rootDir,
    stage: "code-review",
    runId: "run-7",
  });
  const [server] = mcpEntries;
  assert.ok(server?.command && harnessProblemsSinkPath);

  const requests = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "report_harness_problem",
        arguments: {
          category: "tool-error",
          tool: "Read",
          subject: "GUIDE.md",
          summary: "file missing",
        },
      },
    },
  ];
  const run = spawnSync(server.command, [...(server.args ?? [])], {
    cwd: rootDir,
    env: { ...server.env },
    input: [...requests.map((request) => JSON.stringify(request)), "{", ""].join("\n"),
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.equal(run.status, 0, run.stderr);

  const [initialized, called, unreadable, ...rest] = run.stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.deepEqual(rest, []);
  assert.equal(initialized.id, 1);
  assert.equal(initialized.result.serverInfo.name, server.name);
  assert.deepEqual(initialized.result.capabilities, { tools: {} });
  assert.equal(called.id, 2);
  assert.equal(called.result.isError, false);
  assert.deepEqual([unreadable.id, unreadable.error.code], [null, -32700]);

  const lines = fs.readFileSync(harnessProblemsSinkPath, "utf8").trim().split("\n");
  assert.equal(lines.length, 1);
  const { recordedAt, ...recorded } = JSON.parse(lines[0] ?? "");
  assert.ok(Number.isFinite(Date.parse(recordedAt)));
  assert.deepEqual(recorded, {
    category: "tool-error",
    tool: "Read",
    subject: "GUIDE.md",
    summary: "file missing",
    runId: "run-7",
    stage: "code-review",
  });
});
