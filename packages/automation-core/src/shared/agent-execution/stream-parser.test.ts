import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { type AgentInvocation, type HarnessId, SecurityGuardError } from "#shared/kernel/index.ts";

import {
  assertAllowedEffectsMatched,
  createExecutionPipeline,
  createHarnessRegistry,
  getProviderMetadata,
  type HarnessDriver,
  PROVIDER_CATALOG,
  parseAgentStream,
  parseJsonLinesStream,
  pushEvent,
  resolveToolsForHarness,
} from "./index.ts";
import { resolveToolsWithMap } from "./tool-policy.ts";

function makeInvocation(overrides?: Partial<AgentInvocation>): AgentInvocation {
  return {
    promptPath: "prompt.md",
    workingDir: process.cwd(),
    stage: "code-review",
    model: "stub-model-1",
    maxTurns: 8,
    allowedTools: ["read"],
    sandbox: {
      workspaceDir: process.cwd(),
      allowNetworkHosts: [],
      readOnlyPaths: [],
      mode: "external",
    },
    traceparent: "00-11111111111111111111111111111111-2222222222222222-01",
    credential: {
      provider: "env",
      authMode: "oauth-secret",
      envVar: "STUB_AGENT_TOKEN",
      secretName: "STUB_AGENT_TOKEN",
      value: "stub-token-1234",
    },
    ...overrides,
  };
}

test("PROVIDER_CATALOG is frozen and resolves registered providers while rejecting prototype keys", () => {
  assert.equal(Object.isFrozen(PROVIDER_CATALOG), true);
  assert.equal(getProviderMetadata("anthropic").defaultHarness, "claude-code");
  assert.equal(getProviderMetadata("claude").defaultHarness, "claude-code");
  assert.equal(getProviderMetadata("claude-code").defaultHarness, "claude-code");
  assert.equal(getProviderMetadata("openai").defaultHarness, "codex");
  assert.equal(getProviderMetadata("codex").defaultHarness, "codex");

  for (const invalid of ["toString", "constructor", "__proto__", "unknown-provider"]) {
    assert.throws(
      () => getProviderMetadata(invalid),
      (error: unknown) => error instanceof SecurityGuardError && error.code === "UNKNOWN_PROVIDER",
      invalid,
    );
  }
});

test("custom stub HarnessDriver resolves its own tools, mutating policy, and stream events via registry without editing shared modules", () => {
  assert.deepEqual(resolveToolsForHarness(["read", "edit"], "codex"), ["read", "edit"]);

  const stubHarnessId = "custom-stub" as HarnessId;
  const stubToolMap = Object.freeze({
    read: Object.freeze(["StubRead"]),
    edit: Object.freeze(["StubPatch", "StubRewrite"]),
    shell: Object.freeze(["StubExec"]),
  });

  const stubDriver: HarnessDriver = Object.freeze<HarnessDriver>({
    id: stubHarnessId,
    supportsNativeOutputSchema: true,
    defaultEnvVar: "STUB_AGENT_TOKEN",
    ownedConfigKeys: Object.freeze([]),
    mutatingTools: Object.freeze(["StubPatch", "StubRewrite"]),
    resolveTools(requestedTools: readonly string[]) {
      return resolveToolsWithMap(requestedTools, stubToolMap);
    },
    parseStream(stdout: string, stdoutCut = false) {
      return parseJsonLinesStream(stdout, stdoutCut, {
        harness: stubHarnessId,
        handleEvent(state, obj) {
          if (obj.event === "reply" && typeof obj.body === "string") {
            state.turnsUsed += 1;
            state.textChunks.push(obj.body);
            pushEvent(state, { kind: "turn.assistant", role: "assistant", text: obj.body });
          } else if (obj.event === "done") {
            state.structuredOutput = obj.payload;
            pushEvent(state, { kind: "session.result", turn: state.turnsUsed });
          }
        },
      });
    },
    prepareInvocation(input) {
      return Object.freeze({
        harness: stubHarnessId,
        command: "stub-agent",
        args: Object.freeze([]),
        stdinText: input.promptText,
        cwd: input.invocation.workingDir,
        env: Object.freeze({}),
        isolatedHomeDir: input.invocation.workingDir,
        settingsFiles: Object.freeze([]),
        supportsNativeOutputSchema: true,
        cleanup: () => {},
      });
    },
  });

  const registry = createHarnessRegistry({ "custom-stub": stubDriver });

  assert.deepEqual(
    resolveToolsForHarness(["read", "edit", "CustomTool"], "custom-stub", { registry }),
    ["StubRead", "StubPatch", "StubRewrite", "CustomTool"],
  );
  assert.deepEqual(resolveToolsForHarness(["read", "shell"], undefined, { registry }), [
    "StubRead",
    "StubExec",
  ]);
  assert.deepEqual(resolveToolsForHarness(["edit"], stubDriver), ["StubPatch", "StubRewrite"]);

  assert.throws(
    () =>
      assertAllowedEffectsMatched(
        makeInvocation({ allowedTools: ["StubRead", "StubPatch(src/**)"] }),
        ["read-only"],
        stubDriver,
      ),
    (error: unknown) =>
      error instanceof SecurityGuardError && error.code === "READ_ONLY_CAPABILITY_VIOLATION",
  );
  assertAllowedEffectsMatched(
    makeInvocation({ allowedTools: ["StubRead"] }),
    ["read-only"],
    stubDriver,
  );

  const customStdout = [
    JSON.stringify({ event: "reply", body: "stub analysis complete" }),
    JSON.stringify({ event: "done", payload: { verdict: "pass", source: "custom-stub" } }),
  ].join("\n");

  for (const parsed of [
    parseAgentStream(customStdout, false, { harness: "custom-stub", registry }),
    parseAgentStream(customStdout, false, { registry }),
    parseAgentStream(customStdout, false, { driver: stubDriver }),
  ]) {
    assert.equal(parsed.harness, stubHarnessId);
    assert.equal(parsed.turnsUsed, 1);
    assert.equal(parsed.finalText, "stub analysis complete");
    assert.deepEqual(parsed.structuredOutput, { verdict: "pass", source: "custom-stub" });
    assert.deepEqual(
      parsed.canonicalEvents.map((ev) => ev.kind),
      ["turn.assistant", "session.result"],
    );
  }
});

test("assertAllowedEffectsMatched fails closed via default harness mutatingTools when 3rd arg is omitted", () => {
  for (const tool of ["MultiEdit", "NotebookEdit", "Edit(src/**)"]) {
    assert.throws(
      () => assertAllowedEffectsMatched(makeInvocation({ allowedTools: [tool] }), ["read-only"]),
      (error: unknown) =>
        error instanceof SecurityGuardError && error.code === "READ_ONLY_CAPABILITY_VIOLATION",
      tool,
    );
  }
});

test("createExecutionPipeline enforces driver.mutatingTools before calling prepareInvocation", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pipeline-mutating-guard-"));
  let prepareCalls = 0;
  const guardStubDriver: HarnessDriver = Object.freeze<HarnessDriver>({
    id: "claude-code",
    supportsNativeOutputSchema: false,
    defaultEnvVar: "STUB_AGENT_TOKEN",
    ownedConfigKeys: Object.freeze([]),
    mutatingTools: Object.freeze(["CustomMutate"]),
    resolveTools: (requested) => resolveToolsWithMap(requested),
    parseStream: (stdout, stdoutCut = false) =>
      parseJsonLinesStream(stdout, stdoutCut, {
        harness: "claude-code",
        handleEvent: () => {},
      }),
    prepareInvocation(input) {
      prepareCalls += 1;
      return Object.freeze({
        harness: "claude-code",
        command: "stub-agent",
        args: Object.freeze([]),
        stdinText: input.promptText,
        cwd: input.invocation.workingDir,
        env: Object.freeze({}),
        isolatedHomeDir: tmpDir,
        settingsFiles: Object.freeze([]),
        supportsNativeOutputSchema: false,
        cleanup: () => {},
      });
    },
  });

  try {
    const pipeline = createExecutionPipeline({
      harnessRegistry: createHarnessRegistry({ "claude-code": guardStubDriver }),
      transport: {
        async execute() {
          throw new Error("transport must not run when read-only guard fails");
        },
      },
    });

    await assert.rejects(
      () =>
        pipeline.run({
          runId: "guard-test-1",
          stage: "code-review",
          harness: "claude-code",
          provider: "anthropic",
          allowedEffects: ["read-only"],
          routing: {
            workType: "review",
            capabilityTier: "balanced",
            enforcement: "catalog-enforced",
          },
          invocation: makeInvocation({ allowedTools: ["Read", "CustomMutate"] }),
          outputDir: tmpDir,
          promptText: "Review only.",
        }),
      (error: unknown) =>
        error instanceof SecurityGuardError && error.code === "READ_ONLY_CAPABILITY_VIOLATION",
    );
    assert.equal(prepareCalls, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
