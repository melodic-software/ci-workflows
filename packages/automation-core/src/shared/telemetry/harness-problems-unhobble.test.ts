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
  readHarnessProblemsJsonlFile,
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

for (const stage of ["code-review", "architecture-scanning"] as const) {
  test(`${stage} scrubs credentials before truncation and deduplicates structured and MCP problems`, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pipeline-problems-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const workDir = path.join(dir, "work");
    const outDir = path.join(dir, "out");
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(outDir, { recursive: true });

    const opaqueSecret = ["opaque", "Cred", "Value", "XYZ987654321"].join("");
    const summaryCrossing300 = `${"a".repeat(285)}${opaqueSecret}${"b".repeat(20)}`;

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
          const handle = createHarnessProblemMcpHandler({
            sinkFile: sinkPath,
            runId: opaqueSecret,
            stage: opaqueSecret,
          });
          const record = (args: Record<string, unknown>) => {
            const response = handle({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: { name: "report_harness_problem", arguments: args },
            });
            assert.ok(response?.result);
            return (response.result as { isError: boolean }).isError;
          };
          assert.equal(record({ summary: "x".repeat(2049) }), true);
          assert.equal(record({ summary: "too long", tool: "y".repeat(257) }), true);
          assert.equal(
            record({
              category: "context-missing",
              tool: "Read",
              summary: "context file truncated mid-diff",
            }),
            false,
          );
          assert.equal(
            record({
              category: "tool-error",
              tool: "T".repeat(65) + opaqueSecret,
              summary: summaryCrossing300,
            }),
            false,
          );
          const rawSink = fs.readFileSync(sinkPath, "utf8");
          assert.ok(rawSink.includes(summaryCrossing300));
          assert.ok(rawSink.includes("T".repeat(65) + opaqueSecret));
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
                harness_problems: [
                  "context file truncated mid-diff",
                  {
                    summary: "malformed metadata",
                    tool: null,
                    runId: 123,
                    stage: 42,
                    recordedAt: false,
                  },
                  ...Array.from({ length: 10 }, (_, index) => `noise ${index}`),
                ],
              },
            })}\n`,
          };
        },
      },
    });

    const report = await pipeline.run({
      runId: "run-schema-fail",
      stage,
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

    const boundary = problems.find(
      (entry) => typeof entry !== "string" && entry.summary.startsWith("a".repeat(285)),
    );
    assert.ok(boundary && typeof boundary !== "string");
    assert.equal(boundary.summary, `${"a".repeat(285)}[REDACTED]bbbbb`);
    assert.equal(boundary.tool, `${"T".repeat(65)}[REDACTED]`);
    const malformed = problems.find(
      (entry) => typeof entry !== "string" && entry.summary === "malformed metadata",
    );
    assert.ok(malformed && typeof malformed !== "string");
    assert.equal(malformed.tool, undefined);
    assert.equal(malformed.runId, "run-schema-fail");
    assert.equal(malformed.recordedAt, undefined);
    const runResultText = fs.readFileSync(path.join(outDir, "run-result.v1.json"), "utf8");
    assert.equal(runResultText.includes(opaqueSecret), false, "opaque secret must never leak");

    const otelRaw = fs.readFileSync(path.join(outDir, "otel.jsonl"), "utf8").trim();
    for (const text of [runResultText, otelRaw]) {
      assert.ok(!text.includes(opaqueSecret.slice(0, 5)), "opaque credential prefix survived");
    }
    const otel = JSON.parse(otelRaw) as {
      resourceSpans: Array<{
        scopeSpans: Array<{
          spans: Array<{ attributes: Array<{ key: string; value: Record<string, unknown> }> }>;
        }>;
      }>;
    };
    const attrs = otel.resourceSpans[0]?.scopeSpans[0]?.spans[0]?.attributes ?? [];
    const problemsAttr = attrs.find((a) => a.key === "automation.harness_problems");
    if (stage === "architecture-scanning") {
      assert.equal(problemsAttr, undefined);
      assert.doesNotMatch(otelRaw, /context file truncated mid-diff/u);
      assert.ok(attrs.some((a) => a.key === "automation.harness_problems_count"));
      return;
    }
    assert.ok(problemsAttr?.value.stringValue, "expected automation.harness_problems attribute");
    assert.match(String(problemsAttr.value.stringValue), /context file truncated mid-diff/u);
  });
}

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

test("the sink scrubs multiline plaintext and decoded JSON, and discards a cut JSON record", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sink-scrub-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = "problems.jsonl";
  const secret = 'opaque"\ncredential';
  const scrub = (s: string) => s.replaceAll(secret, "[REDACTED]");
  const complete = [secret, JSON.stringify({ summary: secret })].join("\n");
  const partial = JSON.stringify({ summary: `${secret} tail ${"x".repeat(64 * 1024)}` });
  fs.writeFileSync(path.join(root, file), [complete, partial].join("\n"));
  const problems = readHarnessProblemsJsonlFile(root, file, undefined, scrub);
  assert.equal(problems.length, 2);
  assert.equal(problems[0], "[REDACTED]");
  assert.ok(typeof problems[1] === "object");
  assert.equal(problems[1].summary, "[REDACTED]");
});
