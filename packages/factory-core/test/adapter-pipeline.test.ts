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

import { err, ok } from "../src/shared/result.ts";
import type {
  AgentAdapter,
  AgentInvocation,
  AgentProviderId,
} from "../src/shared/types.ts";
import {
  buildClaudeArgs,
  buildCodexArgs,
  buildGeminiArgs,
  CANONICAL_CAPABILITIES,
  canEditWorkspace,
  canUseWeb,
  capabilitiesToClaudeTools,
  capabilitiesToGeminiTools,
  createAgentPipeline,
  handoffReasonForFailureClass,
  mapDisallowedToolsToGemini,
  mapToolsToClaude,
  normalizeCapabilities,
  PROVIDER_GEN_AI_SYSTEM,
  resolveAgentAdapter,
  resolveClaudeCredentialEnvVar,
  resolveEffectiveCapabilities,
  withErrorClassifier,
  withExternalSandbox,
  withOtelTelemetry,
  withSecretScrub,
  withTraceContext,
} from "../src/slices/adapters/index.mjs";
import type {
  AgentMiddleware,
  AgentTelemetryRecord,
} from "../src/slices/adapters/pipeline.ts";
import {
  isValidTraceparent,
  readJsonlRecords,
} from "../src/slices/observability/index.mjs";

function readPidIfExists(pidFile: string): number | null {
  if (!existsSync(pidFile)) return null;
  const parsed = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function makeTempWorkspace(): {
  readonly dir: string;
  readonly promptPath: string;
  cleanup: () => void;
} {
  const dir = mkdtempSync(path.join(os.tmpdir(), "factory-u2-pipeline-"));
  mkdirSync(path.join(dir, ".git", "hooks"), { recursive: true });
  writeFileSync(path.join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
  const promptPath = path.join(dir, "prompt.md");
  writeFileSync(promptPath, "Audit changes and return JSON.", "utf8");
  return {
    dir,
    promptPath,
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeInvocation(
  dir: string,
  promptPath: string,
  overrides: Partial<AgentInvocation> = {},
): AgentInvocation {
  return {
    promptPath,
    workingDir: dir,
    model: "sonnet",
    maxTurns: 8,
    allowedTools: ["read", "search"],
    sandbox: {
      workspaceDir: dir,
      allowNetworkHosts: [],
      readOnlyPaths: [],
      mode: "external",
    },
    traceparent: `00-${"a".repeat(32)}-${"b".repeat(16)}-01`,
    credential: {
      envVar: "ANTHROPIC_API_KEY",
      secretName: "CLAUDE_API_KEY",
      value: "sk-ant-secret-pipeline-token-1234",
    },
    ...overrides,
  };
}

test("createAgentPipeline composes middlewares in strict onion order and guards duplicate next() calls", async () => {
  const events: string[] = [];
  const mw1: AgentMiddleware = async (ctx, next) => {
    events.push("mw1:enter");
    const res = await next(ctx);
    events.push("mw1:exit");
    return res;
  };
  mw1.prepareSandbox = async (policy, next) => {
    events.push("mw1:prepare");
    return next ? next(policy) : ok(undefined);
  };
  const mw2: AgentMiddleware = async (ctx, next) => {
    events.push("mw2:enter");
    const res = await next(ctx);
    events.push("mw2:exit");
    return res;
  };
  const terminal: AgentAdapter = {
    providerId: "claude",
    async prepareSandbox() {
      events.push("terminal:prepare");
      return ok(undefined);
    },
    async invoke() {
      events.push("terminal:invoke");
      return ok({
        transcriptPath: "/tmp/t.jsonl",
        usage: {
          inputTokens: 10,
          outputTokens: 5,
          cacheReadTokens: 0,
          contextWindowTokens: 15,
        },
        turnsUsed: 1,
      });
    },
  };

  const ws = makeTempWorkspace();
  try {
    const pipeline = createAgentPipeline([mw1, mw2], terminal);
    const req = makeInvocation(ws.dir, ws.promptPath);

    const prep = await pipeline.prepareSandbox(req.sandbox);
    assert.equal(prep.ok, true);
    const res = await pipeline.invoke(req);
    assert.equal(res.ok, true);
    assert.deepEqual(events, [
      "mw1:prepare",
      "terminal:prepare",
      "mw1:enter",
      "mw2:enter",
      "terminal:invoke",
      "mw2:exit",
      "mw1:exit",
    ]);

    const badMw: AgentMiddleware = async (ctx, next) => {
      await next(ctx);
      return next(ctx);
    };
    const badPipeline = createAgentPipeline([badMw], terminal);
    await assert.rejects(
      () => badPipeline.invoke(req),
      /middleware next\(\) called multiple times/u,
    );
  } finally {
    ws.cleanup();
  }
});

test("Canonical capability vocabulary decouples Codex, Gemini, and Claude from legacy tool names", () => {
  assert.deepEqual(CANONICAL_CAPABILITIES, [
    "read",
    "search",
    "edit",
    "write",
    "shell",
    "web",
  ]);
  assert.deepEqual(
    normalizeCapabilities([
      "Read",
      "Grep",
      "Glob",
      "Bash(git status)",
      "web_fetch",
      "edit",
    ]),
    ["read", "search", "shell", "web", "edit"],
  );
  assert.deepEqual(capabilitiesToClaudeTools(["read", "search", "web"]), [
    "Read",
    "Grep",
    "Glob",
    "WebFetch",
    "WebSearch",
  ]);
  assert.deepEqual(capabilitiesToGeminiTools(["shell", "edit", "write"]), [
    "run_shell_command",
    "replace",
    "write_file",
  ]);
  assert.deepEqual(mapToolsToClaude(["read", "search", "Bash(git diff)"]), [
    "Read",
    "Grep",
    "Glob",
    "Bash(git diff)",
  ]);
  assert.deepEqual(
    mapDisallowedToolsToGemini([
      "shell",
      "edit",
      "write",
      "web",
      "custom_tool",
    ]),
    [
      "run_shell_command",
      "replace",
      "write_file",
      "web_fetch",
      "google_web_search",
      "custom_tool",
    ],
  );

  const canonicalEditReq = {
    allowedTools: ["read", "search", "edit", "web"],
    disallowedTools: ["web"],
    permissionMode: "dontAsk",
  };
  assert.equal(canEditWorkspace(canonicalEditReq), true);
  assert.equal(canUseWeb(canonicalEditReq), false);
  assert.equal(
    canEditWorkspace({ ...canonicalEditReq, permissionMode: "plan" }),
    false,
  );
  assert.equal(
    resolveEffectiveCapabilities(canonicalEditReq).has("edit"),
    true,
  );

  const ws = makeTempWorkspace();
  try {
    const codexEditArgs = buildCodexArgs(
      makeInvocation(ws.dir, ws.promptPath, {
        model: "gpt-5.3-codex",
        allowedTools: ["read", "search", "edit"],
      }),
    );
    assert.equal(
      codexEditArgs[codexEditArgs.indexOf("--sandbox") + 1],
      "workspace-write",
    );

    const geminiReadOnlyArgs = buildGeminiArgs(
      makeInvocation(ws.dir, ws.promptPath, {
        model: "gemini-2.5-pro",
        allowedTools: ["read", "search", "shell"],
        disallowedTools: ["edit", "write"],
      }),
    );
    assert.equal(
      geminiReadOnlyArgs[geminiReadOnlyArgs.indexOf("--approval-mode") + 1],
      "plan",
    );

    const claudeCanonicalArgs = buildClaudeArgs(
      makeInvocation(ws.dir, ws.promptPath, {
        allowedTools: ["read", "search"],
        disallowedTools: ["shell", "web"],
      }),
    );
    assert.equal(claudeCanonicalArgs.includes("--restricted"), true);
    assert.equal(
      claudeCanonicalArgs[
        claudeCanonicalArgs.indexOf("--permission-prompts") + 1
      ],
      "none",
    );
    assert.equal(
      claudeCanonicalArgs.includes("--no-session-persistence"),
      true,
    );
    assert.equal(claudeCanonicalArgs.includes("--strict-mcp-config"), true);
    assert.equal(claudeCanonicalArgs.includes("--settings"), true);
    assert.equal(
      claudeCanonicalArgs[claudeCanonicalArgs.indexOf("--allowedTools") + 1],
      "Read,Grep,Glob",
    );
    assert.equal(
      claudeCanonicalArgs[claudeCanonicalArgs.indexOf("--disallowedTools") + 1],
      "Bash,WebFetch,WebSearch,mcp__*",
    );
    assert.equal(
      claudeCanonicalArgs.includes("--tools"),
      false,
      "no --tools flag when the request names no base tool set",
    );
    const claudeShellArgs = buildClaudeArgs(
      makeInvocation(ws.dir, ws.promptPath, { tools: ["Read", "Bash"] }),
    );
    assert.equal(
      claudeShellArgs[claudeShellArgs.indexOf("--tools") + 1],
      "Read,Bash",
      "--tools names Bash so --restricted keeps the shell",
    );

    const scopedEditReq = makeInvocation(ws.dir, ws.promptPath, {
      model: "gpt-5.3-codex",
      allowedTools: ["Read", "Edit(docs/**)", "WebFetch(domain:example.com)"],
    });
    assert.equal(canEditWorkspace(scopedEditReq), false);
    assert.equal(canUseWeb(scopedEditReq), false);
    const codexScopedArgs = buildCodexArgs(scopedEditReq);
    assert.equal(
      codexScopedArgs[codexScopedArgs.indexOf("--sandbox") + 1],
      "read-only",
    );
    const geminiScopedArgs = buildGeminiArgs(scopedEditReq);
    assert.equal(
      geminiScopedArgs[geminiScopedArgs.indexOf("--approval-mode") + 1],
      "plan",
    );
  } finally {
    ws.cleanup();
  }
});

test("ClaudeAdapter maps CLAUDE_API_KEY, CLAUDE_CODE_OAUTH_TOKEN, and FALLBACK_CLAUDE_CODE_OAUTH_TOKEN cleanly and blocks bypassPermissions", async () => {
  assert.equal(
    resolveClaudeCredentialEnvVar("CLAUDE_API_KEY"),
    "ANTHROPIC_API_KEY",
  );
  assert.equal(
    resolveClaudeCredentialEnvVar("ANTHROPIC_API_KEY"),
    "ANTHROPIC_API_KEY",
  );
  assert.equal(
    resolveClaudeCredentialEnvVar("CLAUDE_CODE_OAUTH_TOKEN"),
    "CLAUDE_CODE_OAUTH_TOKEN",
  );
  assert.equal(
    resolveClaudeCredentialEnvVar("FALLBACK_CLAUDE_CODE_OAUTH_TOKEN"),
    "CLAUDE_CODE_OAUTH_TOKEN",
  );
  assert.equal(resolveClaudeCredentialEnvVar(""), "ANTHROPIC_API_KEY");

  const ws = makeTempWorkspace();
  try {
    const capturedEnvs: Readonly<Record<string, string>>[] = [];
    const adapter = resolveAgentAdapter({
      providerId: "claude",
      runProcess: async (_cmd, _args, opts) => {
        capturedEnvs.push(opts.env);
        return {
          exitCode: 0,
          stdout: JSON.stringify({ type: "result", num_turns: 1 }),
          stderr: "",
        };
      },
    });

    const bypassRes = await adapter.invoke(
      makeInvocation(ws.dir, ws.promptPath, {
        permissionMode: "bypassPermissions",
      }),
    );
    assert.equal(bypassRes.ok, false);
    if (!bypassRes.ok) {
      assert.equal(bypassRes.error.code, "policy-denied");
    }

    for (const [inputVar, expectedVar, token] of [
      ["CLAUDE_API_KEY", "ANTHROPIC_API_KEY", "sk-ant-api-11111111"],
      [
        "CLAUDE_CODE_OAUTH_TOKEN",
        "CLAUDE_CODE_OAUTH_TOKEN",
        "sk-ant-oat-22222222",
      ],
      [
        "FALLBACK_CLAUDE_CODE_OAUTH_TOKEN",
        "CLAUDE_CODE_OAUTH_TOKEN",
        "sk-ant-oat-33333333",
      ],
    ] as const) {
      const res = await adapter.invoke(
        makeInvocation(ws.dir, ws.promptPath, {
          credential: { envVar: inputVar, secretName: inputVar, value: token },
        }),
      );
      assert.equal(res.ok, true);
      if (res.ok) {
        rmSync(path.dirname(res.value.transcriptPath), {
          recursive: true,
          force: true,
        });
      }
      const env = capturedEnvs.at(-1);
      assert.equal(env?.[expectedVar], token);
    }
  } finally {
    ws.cleanup();
  }
});

test("Uniform OTel telemetry, W3C traceparent derivation, secret scrubbing, and timeout/handoff classification work across all 4 providers", async () => {
  const ws = makeTempWorkspace();
  const otelFile = path.join(ws.dir, "adapter-otel.jsonl");
  try {
    const records: AgentTelemetryRecord[] = [];
    const providers: readonly {
      readonly id: AgentProviderId;
      readonly command?: readonly string[];
      readonly model: string;
    }[] = [
      { id: "claude", model: "sonnet" },
      { id: "codex", model: "gpt-5.3-codex" },
      { id: "gemini", model: "gemini-2.5-pro" },
      { id: "custom-command", command: ["my-agent"], model: "local-1" },
    ];

    let tick = 1_700_000_000_000;
    const now = () => {
      tick += 25;
      return tick;
    };

    for (const spec of providers) {
      const adapter = resolveAgentAdapter({
        providerId: spec.id,
        ...(spec.command !== undefined ? { command: spec.command } : {}),
        hasBwrap: () => true,
        now,
        otelOutputFile: otelFile,
        onTelemetry: (record) => records.push(record),
        runProcess: async (_cmd, _args, opts) => {
          assert.equal(isValidTraceparent(opts.env.TRACEPARENT), true);
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              type: "result",
              num_turns: 2,
              stats: { input_tokens: 150, output_tokens: 40, cached: 10 },
            }),
            stderr: "",
          };
        },
      });
      const res = await adapter.invoke(
        makeInvocation(ws.dir, ws.promptPath, {
          model: spec.model,
          traceparent: "",
        }),
      );
      assert.equal(res.ok, true);
      if (res.ok) {
        rmSync(path.dirname(res.value.transcriptPath), {
          recursive: true,
          force: true,
        });
      }
    }

    assert.equal(records.length, 4);
    assert.deepEqual(
      records.map((r) => [r.providerId, r.providerSystem]),
      [
        ["claude", PROVIDER_GEN_AI_SYSTEM.claude],
        ["codex", PROVIDER_GEN_AI_SYSTEM.codex],
        ["gemini", PROVIDER_GEN_AI_SYSTEM.gemini],
        ["custom-command", PROVIDER_GEN_AI_SYSTEM["custom-command"]],
      ],
    );
    for (const rec of records) {
      assert.equal(rec.outcome, "success");
      assert.equal(rec.failureClass, null);
      assert.equal(isValidTraceparent(rec.traceparent), true);
      assert.ok(rec.durationMs >= 25);
    }
    const persisted = readJsonlRecords(otelFile);
    assert.equal(persisted.length, 8);

    const failureRecords: AgentTelemetryRecord[] = [];
    const slowAdapter = resolveAgentAdapter({
      providerId: "codex",
      timeoutMs: 25,
      onTelemetry: (r) => failureRecords.push(r),
      runProcess: () =>
        new Promise((resolve) => {
          setTimeout(
            () => resolve({ exitCode: 0, stdout: "", stderr: "" }),
            200,
          );
        }),
    });
    const timedOut = await slowAdapter.invoke(
      makeInvocation(ws.dir, ws.promptPath, { model: "gpt-5.3-codex" }),
    );
    assert.equal(timedOut.ok, false);
    if (!timedOut.ok) {
      assert.equal(timedOut.error.code, "timeout");
      assert.equal(timedOut.error.retryable, true);
    }
    assert.equal(failureRecords[0]?.failureClass, "timeout");

    const secretValue = ["sk", "proj", "synthetic-fixture-99999999"].join("-");
    const errTelemetry: AgentTelemetryRecord[] = [];
    const composed = createAgentPipeline(
      [
        withTraceContext({ now }),
        withOtelTelemetry({ onTelemetry: (r) => errTelemetry.push(r), now }),
        withExternalSandbox({ providerId: "codex", requireExternal: true }),
        withErrorClassifier({ providerLabel: "CodexAdapter" }),
        withSecretScrub(),
      ],
      {
        providerId: "codex",
        async prepareSandbox() {
          return ok(undefined);
        },
        async invoke() {
          return err({
            code: "credit-stop",
            message: `credit balance is too low for ${secretValue}`,
            retryable: false,
          });
        },
      },
    );
    const failed = await composed.invoke(
      makeInvocation(ws.dir, ws.promptPath, {
        credential: {
          envVar: "OPENAI_API_KEY",
          secretName: "OPENAI_API_KEY",
          value: secretValue,
        },
      }),
    );
    assert.equal(failed.ok, false);
    if (!failed.ok) {
      assert.equal(failed.error.code, "credit-stop");
      assert.equal(failed.error.message.includes(secretValue), false);
      assert.match(failed.error.message, /\[REDACTED\]/u);
    }
    assert.equal(errTelemetry[0]?.handoffReason, "credit-stop");
    const incomingTraceId = "a".repeat(32);
    const incomingSpanId = "b".repeat(16);
    const incomingTraceparent = `00-${incomingTraceId}-${incomingSpanId}-01`;
    const childRecords: AgentTelemetryRecord[] = [];
    const childAdapter = resolveAgentAdapter({
      providerId: "claude",
      now,
      onTelemetry: (r) => childRecords.push(r),
      runProcess: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({ type: "result", num_turns: 1 }),
        stderr: "",
      }),
    });
    const childRes = await childAdapter.invoke(
      makeInvocation(ws.dir, ws.promptPath, {
        traceparent: incomingTraceparent,
      }),
    );
    assert.equal(childRes.ok, true);
    if (childRes.ok) {
      rmSync(path.dirname(childRes.value.transcriptPath), {
        recursive: true,
        force: true,
      });
    }
    assert.equal(childRecords[0]?.traceId, incomingTraceId);
    assert.equal(childRecords[0]?.parentSpanId, incomingSpanId);
    assert.notEqual(childRecords[0]?.spanId, incomingSpanId);

    const pidFile = path.join(ws.dir, "child.pid");
    const realTimeoutAdapter = resolveAgentAdapter({
      providerId: "custom-command",
      command: [
        process.execPath,
        "-e",
        `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`,
      ],
      timeoutMs: 80,
    });
    const realTimedOut = await realTimeoutAdapter.invoke(
      makeInvocation(ws.dir, ws.promptPath),
    );
    assert.equal(realTimedOut.ok, false);
    if (!realTimedOut.ok) {
      assert.equal(realTimedOut.error.code, "timeout");
      assert.equal(realTimedOut.error.retryable, true);
    }
    const rawPid = readPidIfExists(pidFile);
    if (rawPid !== null) {
      assert.throws(() => process.kill(rawPid, 0));
    }

    assert.equal(handoffReasonForFailureClass("rate-limit"), "limit-stop");
    assert.equal(handoffReasonForFailureClass("auth"), "auth");
    assert.equal(handoffReasonForFailureClass("other"), undefined);
  } finally {
    ws.cleanup();
  }
});
