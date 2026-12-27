import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { claudeCodeDriver } from "../agent-execution/harnesses/claude-code/driver.ts";
import { createHarnessProblemMcpHandler } from "../agent-execution/harnesses/harness-problem-mcp.ts";
import { createExecutionPipeline } from "../agent-execution/pipeline.ts";
import {
  formatHarnessProblemText,
  parseHarnessProblemJsonlLine,
  sanitizeHarnessProblems,
  sanitizeTelemetryHarnessProblems,
} from "./harness-problems.ts";

test("harness-problem.v1 structured entries sanitize, format, and stay compatible with legacy strings", () => {
  const fakeBearer = ["Bearer ", "tok", "en_", "A1b2C3d4E5f6G7h8I9j0"].join("");
  const mixed = sanitizeHarnessProblems([
    "legacy plain string",
    {
      category: "silent-degradation",
      tool: "install-check-tools",
      silentFailure: true,
      summary: `Optional check tool failed with ${fakeBearer}`,
      runId: "12345",
      stage: "work-implementation",
      recordedAt: "2026-12-27T12:00:00Z",
    },
  ]);
  assert.equal(mixed?.length, 2);
  assert.equal(mixed?.[0], "legacy plain string");
  const structured = mixed?.[1];
  assert.ok(structured !== undefined && typeof structured === "object");
  const text = formatHarnessProblemText(structured);
  assert.match(text, /^\[silent-degradation\/install-check-tools:silent\]/u);
  assert.equal(text.includes("A1b2C3d4E5f6G7h8I9j0"), false);

  const telemetry = sanitizeTelemetryHarnessProblems(mixed);
  assert.equal(telemetry?.length, 2);
  assert.match(telemetry?.[1] ?? "", /^\[silent-degradation\/install-check-tools:silent\]/u);

  const parsed = parseHarnessProblemJsonlLine(
    JSON.stringify({
      category: "tool-error",
      tool: "Read",
      summary: "missing context file",
    }),
  );
  assert.ok(parsed !== null && typeof parsed === "object");
  assert.equal(formatHarnessProblemText(parsed), "[tool-error/Read] missing context file");
});

test("read-only harness-problem MCP handler records structured entries and refuses existing and dangling symlinks", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-mcp-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sinkFile = path.join(dir, "harness-problems.jsonl");
  const handle = createHarnessProblemMcpHandler({
    sinkFile,
    runId: "999",
    stage: "code-review",
  });

  const listRes = handle({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.ok(listRes?.result);
  const tools = (listRes.result as { tools: Array<{ name: string }> }).tools;
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ["report_harness_problem"],
  );

  const callRes = handle({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: {
      name: "report_harness_problem",
      arguments: {
        category: "context-missing",
        tool: "Read",
        silentFailure: false,
        summary: "pr.diff was empty",
      },
    },
  });
  assert.ok(callRes?.result);
  assert.equal((callRes.result as { isError: boolean }).isError, false);
  const lines = fs.readFileSync(sinkFile, "utf8").trim().split("\n");
  assert.equal(lines.length, 1);
  const firstLine = lines[0];
  assert.ok(firstLine !== undefined);
  const recorded = JSON.parse(firstLine) as Record<string, unknown>;
  assert.equal(recorded.category, "context-missing");
  assert.equal(recorded.stage, "code-review");
  assert.equal(recorded.runId, "999");

  const symlinkPath = path.join(dir, "link.jsonl");
  fs.symlinkSync(sinkFile, symlinkPath);
  const symlinkHandle = createHarnessProblemMcpHandler({ sinkFile: symlinkPath });
  const badRes = symlinkHandle({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "report_harness_problem", arguments: { summary: "should fail" } },
  });
  assert.ok(badRes?.result);
  assert.equal((badRes.result as { isError: boolean }).isError, true);

  const danglingTarget = path.join(dir, "never-created.jsonl");
  const danglingLink = path.join(dir, "dangling.jsonl");
  fs.symlinkSync(danglingTarget, danglingLink);
  const danglingHandle = createHarnessProblemMcpHandler({ sinkFile: danglingLink });
  const danglingRes = danglingHandle({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: { name: "report_harness_problem", arguments: { summary: "dangling fail" } },
  });
  assert.ok(danglingRes?.result);
  assert.equal((danglingRes.result as { isError: boolean }).isError, true);
  assert.equal(fs.existsSync(danglingTarget), false);
});

test("canonical-outcome-writer preserves deterministic diagnostics first, scrubs opaque secrets before truncation, and dedupes MCP + structured duplicates", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pipeline-problems-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workDir = path.join(dir, "work");
  const outDir = path.join(dir, "out");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });

  const opaqueSecret = ["opaque", "Cred", "Value", "XYZ987654321"].join("");
  const summaryCrossing300 = `${"a".repeat(290)}${opaqueSecret}${"b".repeat(20)}`;

  const pipeline = createExecutionPipeline({
    transport: {
      async execute(req) {
        const reqArgs = req.args ?? [];
        const mcpIdx = reqArgs.indexOf("--mcp-config");
        assert.ok(mcpIdx >= 0, "expected --mcp-config in args");
        const mcpCfg = JSON.parse(fs.readFileSync(reqArgs[mcpIdx + 1] ?? "", "utf8")) as {
          mcpServers: Record<string, { env?: Record<string, string> }>;
        };
        const sinkPath = mcpCfg.mcpServers["harness-problems"]?.env?.HARNESS_PROBLEMS_SINK_FILE;
        assert.ok(sinkPath, "expected HARNESS_PROBLEMS_SINK_FILE in MCP config");
        fs.mkdirSync(path.dirname(sinkPath), { recursive: true });
        fs.writeFileSync(
          sinkPath,
          `${[
            JSON.stringify({
              category: "context-missing",
              tool: "Read",
              summary: "context file truncated mid-diff",
              runId: opaqueSecret,
              stage: opaqueSecret,
            }),
            JSON.stringify({
              category: "tool-error",
              tool: "Read",
              summary: summaryCrossing300,
              runId: opaqueSecret,
            }),
            ...Array.from({ length: 8 }, (_, idx) =>
              JSON.stringify({
                category: "other",
                summary: `extra mcp noise ${idx}`,
              }),
            ),
          ].join("\n")}\n`,
          "utf8",
        );
        return {
          exitCode: 0,
          stderr: "",
          timedOut: false,
          stdout: `${JSON.stringify({
            type: "result",
            subtype: "success",
            num_turns: 2,
            structured_output: {
              verdict: "invalid-verdict",
              harness_problems: ["context file truncated mid-diff"],
            },
          })}\n`,
        };
      },
    },
  });

  const report = await pipeline.run({
    runId: "run-schema-fail",
    stage: "code-review",
    harness: "claude-code",
    provider: "anthropic",
    allowedEffects: ["read-only"],
    enableProblemReportingMcp: true,
    routing: {
      workType: "review",
      capabilityTier: "frontier",
      enforcement: "catalog-enforced",
    },
    judgeProvenance: {
      catalogSha: "a".repeat(40),
      resolvedModelId: "claude-opus-4-6",
      rubricHash: "b".repeat(64),
    },
    invocation: {
      promptPath: "",
      workingDir: workDir,
      model: "claude-opus-4-6",
      maxTurns: 10,
      allowedTools: ["Read"],
      sandbox: {
        workspaceDir: workDir,
        allowNetworkHosts: [],
        readOnlyPaths: [],
        mode: "external",
      },
      traceparent: `00-${"1".repeat(32)}-${"2".repeat(16)}-01`,
      credential: {
        provider: "env",
        authMode: "oauth-secret",
        envVar: "CLAUDE_CODE_OAUTH_TOKEN",
        secretName: "CLAUDE_CODE_OAUTH_TOKEN",
        value: opaqueSecret,
      },
    },
    promptText: "Review diff",
    jsonSchema: {
      type: "object",
      required: ["verdict"],
      properties: { verdict: { enum: ["pass", "changes-requested"] } },
      additionalProperties: false,
    },
    outputDir: outDir,
  });

  assert.equal(report.runResult.failureClass, "schema-invalid");
  const problems = report.runResult.harnessProblems ?? [];
  assert.ok(problems.length > 0);
  assert.equal(
    typeof problems[0] === "string" && problems[0].includes("verdict"),
    true,
    `expected deterministic schema error first, got ${JSON.stringify(problems[0])}`,
  );
  const matchingDupes = problems.filter((entry) =>
    formatHarnessProblemText(entry).includes("context file truncated mid-diff"),
  );
  assert.equal(matchingDupes.length, 1, "MCP + structured duplicate must be deduplicated");
  assert.equal(typeof matchingDupes[0], "object", "structured entry should win deduplication");

  const runResultText = fs.readFileSync(path.join(outDir, "run-result.v1.json"), "utf8");
  assert.equal(runResultText.includes(opaqueSecret), false, "opaque secret must never leak");

  const otelRaw = fs.readFileSync(path.join(outDir, "otel.jsonl"), "utf8").trim();
  const otel = JSON.parse(otelRaw) as {
    resourceSpans: Array<{
      scopeSpans: Array<{
        spans: Array<{ attributes: Array<{ key: string; value: Record<string, unknown> }> }>;
      }>;
    }>;
  };
  const attrs = otel.resourceSpans[0]?.scopeSpans[0]?.spans[0]?.attributes ?? [];
  const problemsAttr = attrs.find((a) => a.key === "automation.harness_problems");
  assert.ok(problemsAttr?.value.stringValue, "expected automation.harness_problems attribute");
  assert.match(String(problemsAttr.value.stringValue), /context file truncated mid-diff/u);
});

test("claude-code driver attaches MCP config + allowed tool for read-only runs and skips for tools: []", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-driver-tools-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const baseCred = {
    provider: "env" as const,
    authMode: "oauth-secret" as const,
    envVar: "CLAUDE_CODE_OAUTH_TOKEN",
    secretName: "CLAUDE_CODE_OAUTH_TOKEN",
    value: "dummy-token",
  };

  const withMcp = claudeCodeDriver.prepareInvocation({
    invocation: {
      promptPath: "",
      workingDir: dir,
      stage: "code-review",
      model: "claude-sonnet-4-6",
      maxTurns: 10,
      allowedTools: ["Read"],
      sandbox: { workspaceDir: dir, allowNetworkHosts: [], readOnlyPaths: [], mode: "external" },
      traceparent: `00-${"1".repeat(32)}-${"2".repeat(16)}-01`,
      credential: baseCred,
    },
    promptText: "Review",
    allowedEffects: ["read-only"],
    enableProblemReportingMcp: true,
    timeoutMs: 300_000,
    startedAtMs: 1_700_000_000_000,
  });
  t.after(() => withMcp.cleanup());
  assert.ok(withMcp.harnessProblemsSinkPath);
  const withMcpArgs = withMcp.args ?? [];
  assert.ok(withMcpArgs.includes("--mcp-config"));
  const allowedIdx = withMcpArgs.indexOf("--allowedTools");
  assert.ok(allowedIdx >= 0);
  assert.match(withMcpArgs[allowedIdx + 1] ?? "", /mcp__harness-problems__report_harness_problem/u);

  const singleShot = claudeCodeDriver.prepareInvocation({
    invocation: {
      promptPath: "",
      workingDir: dir,
      stage: "eval-review-pipeline",
      model: "claude-sonnet-4-6",
      maxTurns: 5,
      tools: [],
      allowedTools: [],
      sandbox: { workspaceDir: dir, allowNetworkHosts: [], readOnlyPaths: [], mode: "external" },
      traceparent: `00-${"1".repeat(32)}-${"2".repeat(16)}-01`,
      credential: baseCred,
    },
    promptText: "Judge",
    allowedEffects: ["read-only"],
    enableProblemReportingMcp: true,
    timeoutMs: 300_000,
    startedAtMs: 1_700_000_000_000,
  });
  t.after(() => singleShot.cleanup());
  const args = singleShot.args ?? [];
  assert.equal(args[args.indexOf("--tools") + 1], "");
  assert.equal(singleShot.harnessProblemsSinkPath, undefined);
  assert.equal(singleShot.env.AUTOMATION_MAX_TURNS, "5");
  assert.equal(singleShot.env.AUTOMATION_DEADLINE_EPOCH_MS, String(1_700_000_300_000));
});
