import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { PROVIDER_CATALOG, SUPPORTED_PROVIDERS } from "#factory-core";
import { executeCommand, executeCommandAsync } from "./cli.mjs";

function makeTempDir() {
  return mkdtempSync(path.join(os.tmpdir(), "run-factory-core-batch-"));
}

test("batch executes multiple sync subcommands in one process and merges outputs", () => {
  const dir = makeTempDir();
  try {
    const batchFile = path.join(dir, "batch.json");
    writeFileSync(
      batchFile,
      JSON.stringify([
        {
          id: "trace",
          command: "derive-trace-context",
          stage: "work",
          payload: {
            runId: "42",
            runAttempt: "1",
            entityKind: "issue",
            entityId: "7",
          },
        },
        {
          id: "cfg",
          command: "resolve-config",
          stage: "code-review",
        },
        {
          id: "risk",
          command: "score-merge-risk",
          payload: {
            files: [
              {
                filename: "docs/readme.md",
                additions: 3,
                deletions: 1,
                changes: 4,
              },
            ],
          },
        },
      ]),
      "utf8",
    );

    const res = executeCommand({
      command: "batch",
      workspaceDir: dir,
      payloadFile: batchFile,
    });
    assert.match(res.outputs.traceparent, /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/u);
    assert.equal(res.outputs["stage-enabled"], "true");
    assert.equal(res.outputs.model, "opus");
    assert.equal(res.outputs["merge-risk-tier"], "low");

    const parsed = JSON.parse(res.outputs["result-json"]);
    assert.deepEqual(parsed.order, ["trace", "cfg", "risk"]);
    assert.equal(
      parsed.results.trace.outputs.traceparent,
      res.outputs.traceparent,
    );
    assert.equal(parsed.results.cfg.outputs.model, "opus");
    assert.equal(parsed.results.risk.outputs["merge-risk-tier"], "low");
    assert.match(res.summaryMarkdown, /Deterministic merge risk/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("executeCommandAsync batch supports mixed sync and async commands", async () => {
  const dir = makeTempDir();
  try {
    const otelFile = path.join(dir, "otel.jsonl");
    const batchFile = path.join(dir, "async-batch.json");
    writeFileSync(
      batchFile,
      JSON.stringify({
        steps: [
          { id: "cfg", command: "resolve-config", stage: "checks" },
          {
            id: "telemetry",
            command: "emit-telemetry",
            payload: {
              pipelineName: "factory-checks",
              stage: "checks",
              lane: "checks",
              taskResult: "success",
              runId: "99",
              runAttempt: "1",
              otelOutputFile: otelFile,
            },
          },
        ],
      }),
      "utf8",
    );

    const res = await executeCommandAsync({
      command: "batch",
      workspaceDir: dir,
      payloadFile: batchFile,
    });
    const parsed = JSON.parse(res.outputs["result-json"]);
    assert.deepEqual(parsed.order, ["cfg", "telemetry"]);
    assert.match(res.outputs.traceparent, /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/u);
    assert.equal(parsed.results.cfg.command, "resolve-config");
    assert.equal(parsed.results.telemetry.command, "emit-telemetry");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("batch rejects invalid payloads, duplicate ids, and nested batches", () => {
  const dir = makeTempDir();
  try {
    assert.throws(
      () =>
        executeCommand({
          command: "batch",
          workspaceDir: dir,
          payload: [{ id: "a", command: "batch" }],
        }),
      /nested batch/u,
    );
    assert.throws(
      () =>
        executeCommand({
          command: "batch",
          workspaceDir: dir,
          payload: [
            { id: "dup", command: "resolve-config" },
            { id: "dup", command: "resolve-config" },
          ],
        }),
      /duplicate batch step id/u,
    );
    assert.throws(
      () =>
        executeCommand({
          command: "batch",
          workspaceDir: dir,
          payload: "not-an-array",
        }),
      /must be a JSON array/u,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("provider-cli-manifest.json stays in exact 1:1 SSOT parity with factory-core PROVIDER_CATALOG", () => {
  const manifestPath = path.join(
    import.meta.dirname,
    "provider-cli-manifest.json",
  );
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  assert.deepEqual(
    Object.keys(manifest.providers).sort(),
    [...SUPPORTED_PROVIDERS].sort(),
  );
  for (const providerId of SUPPORTED_PROVIDERS) {
    assert.deepEqual(
      manifest.providers[providerId],
      PROVIDER_CATALOG[providerId].cli,
      `provider-cli-manifest.json entry for ${providerId} drifted from PROVIDER_CATALOG`,
    );
  }
});

test("batch supports useDefaultPayloadFile and _agent-leg prepare-leg env resolution in one process", () => {
  const dir = makeTempDir();
  const prevAdapter = process.env.FACTORY_ADAPTER;
  const prevCmd = process.env.FACTORY_ADAPTER_COMMAND;
  try {
    mkdirSync(path.join(dir, "prompts"), { recursive: true });
    writeFileSync(path.join(dir, "prompts", "lane.md"), "Run review.\n");
    const riskFile = path.join(dir, "risk.json");
    writeFileSync(
      riskFile,
      JSON.stringify({
        files: [
          {
            filename: "docs/guide.md",
            additions: 2,
            deletions: 0,
            changes: 2,
          },
        ],
      }),
    );

    const riskTrace = executeCommand({
      command: "batch",
      workspaceDir: dir,
      stage: "pr-pipeline",
      payloadFile: riskFile,
      payload: [
        {
          id: "risk",
          command: "score-merge-risk",
          useDefaultPayloadFile: true,
        },
        {
          id: "trace",
          command: "derive-trace-context",
          stage: "pr-pipeline",
        },
      ],
    });
    assert.equal(riskTrace.outputs["merge-risk-tier"], "low");
    assert.match(
      riskTrace.outputs.traceparent,
      /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/u,
    );

    process.env.FACTORY_ADAPTER = "codex";
    delete process.env.FACTORY_ADAPTER_COMMAND;
    const prepLeg = executeCommand({
      command: "batch",
      workspaceDir: dir,
      stage: "code-review",
      promptFile: "prompts/lane.md",
      payload: [
        { id: "resolve-prompt", command: "resolve-prompt" },
        { id: "trace", command: "derive-trace-context" },
        { id: "resolve-adapter", command: "resolve-adapter" },
      ],
    });
    assert.equal(
      prepLeg.outputs["resolved-prompt-file"],
      path.join(dir, "prompts", "lane.md"),
    );
    assert.equal(prepLeg.outputs.adapter, "codex");
    assert.equal(prepLeg.outputs["adapter-credential-env"], "OPENAI_API_KEY");
    assert.match(
      prepLeg.outputs.traceparent,
      /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/u,
    );
  } finally {
    if (prevAdapter === undefined) delete process.env.FACTORY_ADAPTER;
    else process.env.FACTORY_ADAPTER = prevAdapter;
    if (prevCmd === undefined) delete process.env.FACTORY_ADAPTER_COMMAND;
    else process.env.FACTORY_ADAPTER_COMMAND = prevCmd;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("invoke-agent-adapter reads FACTORY_INVOKE_* env, captures OTLP/log/resets parity, and keeps 403 non-handoff", async () => {
  const dir = makeTempDir();
  const promptPath = path.join(dir, "prompt.md");
  writeFileSync(promptPath, "Audit changes.", "utf8");
  const envKeys = [
    "FACTORY_CLAUDE_CREDENTIAL",
    "FACTORY_INVOKE_PROVIDER_ID",
    "FACTORY_INVOKE_CREDENTIAL_KIND",
    "FACTORY_INVOKE_PROMPT_PATH",
    "FACTORY_INVOKE_LANE",
    "FACTORY_INVOKE_ROLE",
    "FACTORY_INVOKE_MODEL",
    "FACTORY_INVOKE_MAX_TURNS",
    "FACTORY_INVOKE_PERMISSION_MODE",
    "FACTORY_INVOKE_ALLOWED_TOOLS",
    "FACTORY_INVOKE_OTEL_RECEIVER",
    "FACTORY_INVOKE_FALLBACK_READY",
  ];
  const saved = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  const cleanupDirs = [];
  try {
    Object.assign(process.env, {
      FACTORY_CLAUDE_CREDENTIAL: "sk-ant-env-parity-test-9999",
      FACTORY_INVOKE_PROVIDER_ID: "claude",
      FACTORY_INVOKE_CREDENTIAL_KIND: "subscription",
      FACTORY_INVOKE_PROMPT_PATH: promptPath,
      FACTORY_INVOKE_LANE: "code-review",
      FACTORY_INVOKE_ROLE: "reviews",
      FACTORY_INVOKE_MODEL: "sonnet",
      FACTORY_INVOKE_MAX_TURNS: "10",
      FACTORY_INVOKE_PERMISSION_MODE: "dontAsk",
      FACTORY_INVOKE_ALLOWED_TOOLS: "Read\nGrep",
      FACTORY_INVOKE_OTEL_RECEIVER: "true",
      FACTORY_INVOKE_FALLBACK_READY: "next-leg",
    });

    const okRes = await executeCommandAsync({
      command: "invoke-agent-adapter",
      workspaceDir: dir,
      runProcess: async (_cmd, _args, opts) => {
        assert.equal(
          opts.env.CLAUDE_CODE_OAUTH_TOKEN,
          "sk-ant-env-parity-test-9999",
        );
        const ep = opts.env.OTEL_EXPORTER_OTLP_ENDPOINT;
        assert.ok(ep?.startsWith("http://127.0.0.1:"));
        await fetch(`${ep}/v1/traces`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            resourceSpans: [{ scopeSpans: [{ spans: [{ name: "s" }] }] }],
          }),
        });
        return {
          exitCode: 0,
          stdout: `${JSON.stringify({
            type: "result",
            subtype: "success",
            is_error: false,
            num_turns: 2,
            duration_ms: 1500,
            total_cost_usd: 0.02,
            modelUsage: { "claude-sonnet-4-6": {} },
          })}\n`,
          stderr: "",
        };
      },
    });
    assert.equal(okRes.outputs.outcome, "success");
    assert.equal(okRes.outputs.credential, "CLAUDE_CODE_OAUTH_TOKEN");
    assert.equal(okRes.outputs["lane-models"], "claude-sonnet-4-6");
    assert.equal(okRes.outputs["execution-file-clean"], "true");
    assert.ok(okRes.outputs["execution-file"]);
    assert.ok(okRes.outputs["otel-file"]);
    assert.ok(okRes.outputs["log-file"]);
    assert.equal(existsSync(okRes.outputs["otel-file"]), true);
    assert.equal(existsSync(okRes.outputs["log-file"]), true);
    assert.equal(
      Array.isArray(
        JSON.parse(readFileSync(okRes.outputs["execution-file"], "utf8")),
      ),
      true,
    );
    cleanupDirs.push(path.dirname(okRes.outputs["execution-file"]));

    process.env.FACTORY_INVOKE_OTEL_RECEIVER = "false";
    const limitRes = await executeCommandAsync({
      command: "invoke-agent-adapter",
      workspaceDir: dir,
      runProcess: async () => ({
        exitCode: 1,
        stdout: [
          JSON.stringify({
            type: "rate_limit_event",
            rate_limit_info: {
              rateLimitType: "five_hour",
              utilization: 1,
              resetsAt: "2026-12-06T09:00:00Z",
              status: "rejected",
            },
          }),
          JSON.stringify({
            type: "result",
            is_error: true,
            api_error_status: 429,
            num_turns: 1,
            result: "rate_limit_error",
          }),
        ].join("\n"),
        stderr: "",
      }),
    });
    assert.equal(limitRes.outputs.outcome, "failure");
    assert.equal(limitRes.outputs["lane-class"], "rate-limit");
    assert.equal(limitRes.outputs.handoff, "true");
    assert.equal(limitRes.outputs["handoff-reason"], "limit-stop");
    assert.equal(limitRes.outputs["lane-resets"], "2026-12-06T09:00:00Z");
    assert.ok(limitRes.outputs["log-file"]);
    cleanupDirs.push(path.dirname(limitRes.outputs["execution-file"]));

    const forbiddenRes = await executeCommandAsync({
      command: "invoke-agent-adapter",
      workspaceDir: dir,
      runProcess: async () => ({
        exitCode: 1,
        stdout: JSON.stringify({
          type: "result",
          is_error: true,
          api_error_status: 403,
          result: "permission_error",
        }),
        stderr: "",
      }),
    });
    assert.equal(forbiddenRes.outputs["lane-class"], "auth");
    assert.equal(forbiddenRes.outputs.handoff, "false");
    assert.equal(forbiddenRes.outputs["handoff-reason"], "");
    cleanupDirs.push(path.dirname(forbiddenRes.outputs["execution-file"]));
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    for (const d of cleanupDirs) {
      rmSync(d, { recursive: true, force: true });
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("invoke-agent-adapter passes the leg's FACTORY_INVOKE_TOOLS to claude as --tools", async () => {
  const dir = makeTempDir();
  const promptPath = path.join(dir, "prompt.md");
  writeFileSync(promptPath, "Fix the failing check.", "utf8");
  const envKeys = [
    "FACTORY_CLAUDE_CREDENTIAL",
    "FACTORY_INVOKE_PROVIDER_ID",
    "FACTORY_INVOKE_CREDENTIAL_KIND",
    "FACTORY_INVOKE_PROMPT_PATH",
    "FACTORY_INVOKE_MODEL",
    "FACTORY_INVOKE_TOOLS",
    "FACTORY_INVOKE_ALLOWED_TOOLS",
    "FACTORY_INVOKE_OTEL_RECEIVER",
  ];
  const saved = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  const cleanupDirs = [];
  const invokeCapturingArgs = async () => {
    let captured;
    const res = await executeCommandAsync({
      command: "invoke-agent-adapter",
      workspaceDir: dir,
      runProcess: async (_cmd, args) => {
        captured = args;
        return {
          exitCode: 0,
          stdout: `${JSON.stringify({
            type: "result",
            subtype: "success",
            is_error: false,
            num_turns: 1,
          })}\n`,
          stderr: "",
        };
      },
    });
    cleanupDirs.push(path.dirname(res.outputs["execution-file"]));
    assert.ok(Array.isArray(captured), "the claude process was spawned");
    return captured;
  };
  try {
    for (const k of envKeys) delete process.env[k];
    Object.assign(process.env, {
      FACTORY_CLAUDE_CREDENTIAL: "sk-ant-tools-parity-test-9999",
      FACTORY_INVOKE_PROVIDER_ID: "claude",
      FACTORY_INVOKE_CREDENTIAL_KIND: "subscription",
      FACTORY_INVOKE_PROMPT_PATH: promptPath,
      FACTORY_INVOKE_MODEL: "sonnet",
      FACTORY_INVOKE_TOOLS: "Read\nGrep\nBash",
      FACTORY_INVOKE_ALLOWED_TOOLS: "Read\nGrep\nBash(git status)",
    });

    const legArgs = await invokeCapturingArgs();
    assert.ok(
      legArgs.includes("--tools"),
      `a leg that sets tools passes --tools; args were ${JSON.stringify(legArgs)}`,
    );
    assert.equal(
      legArgs[legArgs.indexOf("--tools") + 1],
      "Read,Grep,Bash",
      "--tools carries the leg's base tool set, not its allowedTools rules",
    );
    assert.equal(
      legArgs[legArgs.indexOf("--allowedTools") + 1],
      "Read,Grep,Bash(git status)",
      "--allowedTools still carries the leg's allowedTools rules",
    );

    delete process.env.FACTORY_INVOKE_TOOLS;
    const noToolsArgs = await invokeCapturingArgs();
    assert.equal(
      noToolsArgs.includes("--tools"),
      false,
      "a leg that sets no tools keeps the restricted set (no --tools flag)",
    );
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    for (const d of cleanupDirs) {
      rmSync(d, { recursive: true, force: true });
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
