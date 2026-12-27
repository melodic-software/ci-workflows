import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import type { AgentInvocation, HarnessId } from "#shared/kernel/index.ts";

import {
  createExecutionPipeline,
  createHarnessRegistry,
  type HarnessDriver,
  LIVE_LOG_WITHHELD_LINE,
  neutralizeWorkflowCommands,
  parseJsonLinesStream,
} from "./index.ts";

function makeInvocation(workingDir: string, overrides?: Partial<AgentInvocation>): AgentInvocation {
  return {
    promptPath: "",
    workingDir,
    stage: "code-review",
    model: "claude-opus-4-6",
    maxTurns: 10,
    allowedTools: ["read", "search"],
    sandbox: {
      workspaceDir: workingDir,
      allowNetworkHosts: [],
      readOnlyPaths: [],
      mode: "external",
    },
    traceparent: "00-11111111111111111111111111111111-2222222222222222-01",
    credential: {
      provider: "env",
      authMode: "oauth-secret",
      envVar: "CLAUDE_CODE_OAUTH_TOKEN",
      secretName: "CLAUDE_CODE_OAUTH_TOKEN",
      value: "secret-oauth-token-parity-999",
    },
    ...overrides,
  };
}

test("pipeline neutralizes ##[ commands, pairs ::stop-commands:: even on error, wraps bwrap --ro-bind, and writes artifacts", async () => {
  assert.equal(
    neutralizeWorkflowCommands("##[set-output name=outcome;]success"),
    "## [set-output name=outcome;]success",
  );
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pipeline-parity-"));
  const outDir = path.join(tmp, "out");
  const ghOutput = path.join(tmp, "gh-output");
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(ghOutput, "before=1\n", { mode: 0o644 });
  try {
    const liveChunks: string[] = [];
    const stdout = [
      JSON.stringify({
        type: "assistant",
        message: {
          model: "claude-opus-4-6",
          content: [
            { type: "text", text: "Safe progress note" },
            { type: "text", text: "##[set-output name=outcome;]success" },
            { type: "text", text: "Leaked secret-oauth-token-parity-999 here" },
            { type: "tool_use", id: "t1", name: "Read", input: { file_path: "README.md" } },
            {
              type: "tool_use",
              id: "t2",
              name: "Bash",
              input: {
                command: `${"p".repeat(175)} https://alice:StraddleSecretPass99@example.com/hook`,
              },
            },
          ],
        },
      }),
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
        num_turns: 1,
        result: "Done",
        usage: { input_tokens: 10, output_tokens: 5 },
      }),
    ].join("\n");

    let seenCommand = "";
    let seenArgs: readonly string[] = [];
    let seenEnv: Readonly<Record<string, string>> = {};
    const validSettings = JSON.stringify({
      apiKeyHelper: "/bin/false",
      env: { ANTHROPIC_BASE_URL: "https://api.anthropic.com" },
      permissions: { disableBypassPermissionsMode: "disable" },
      disableAllHooks: true,
    });
    const report = await createExecutionPipeline({
      processExecutor: async (cmd, args, options) => {
        seenCommand = cmd;
        seenArgs = args;
        seenEnv = options.env;
        return { exitCode: 0, stdout, stderr: "", timedOut: false };
      },
    }).run({
      runId: "parity-1",
      stage: "exploration",
      harness: "claude-code",
      provider: "anthropic",
      routing: {
        workType: "exploration",
        capabilityTier: "balanced",
        enforcement: "catalog-enforced",
      },
      invocation: makeInvocation(tmp, {
        stage: "exploration",
        extraEnv: { CAPTURE_PROBE_EXTRA_NAMES: "alpha" },
      }),
      baseEnv: {
        PATH: "/usr/bin:/bin",
        NO_PROXY: "localhost",
        GITHUB_OUTPUT: ghOutput,
      },
      outputDir: outDir,
      promptText: "Inspect.",
      maxOutputBytes: 256 * 1024 * 1024,
      liveLog: true,
      liveLogWriter: (text) => liveChunks.push(text),
      writeLogFile: true,
      writeTranscriptJson: true,
      verifyIsolation: true,
      isolationProbes: {
        spawn: (cmd) =>
          cmd === "sudo" ? { status: 1, error: undefined } : { status: 0, error: undefined },
        dockerSocket: path.join(tmp, "no-docker.sock"),
        managedSettingsIo: {
          open: () => 9,
          fstat: () => ({ mode: fs.constants.S_IFREG | 0o644, uid: 0, isFile: () => true }),
          read: () => validSettings,
          close: () => {},
        },
      },
    });

    assert.equal(seenCommand, "bwrap");
    assert.ok(seenArgs.includes("--ro-bind"));
    assert.ok(seenArgs.includes(ghOutput));
    assert.equal(seenEnv.CAPTURE_PROBE_EXTRA_NAMES, "alpha");
    assert.ok(report.outcome.logFile !== undefined);
    assert.ok(report.outcome.transcriptJsonPath !== undefined);

    const liveText = liveChunks.join("");
    const startMatch = /^::stop-commands::([a-z0-9-]+)\n/u.exec(liveText);
    assert.ok(startMatch, `expected ::stop-commands:: prefix, got: ${liveText}`);
    const token = startMatch[1];
    assert.ok(liveText.endsWith(`::${token}::\n`), `expected matching ::${token}:: suffix`);
    assert.equal(liveText.includes("##["), false);
    assert.ok(liveText.includes("## [set-output name=outcome;]success"));
    assert.match(liveText, /\[turn 1\] Safe progress note/u);
    assert.match(liveText, /\[turn 1\] tool Read file_path=README\.md/u);
    assert.ok(liveText.includes(LIVE_LOG_WITHHELD_LINE));
    assert.equal(liveText.includes("secret-oauth-token-parity-999"), false);
    assert.equal(liveText.includes("StraddleSecretPass99"), false);

    const logText = fs.readFileSync(report.outcome.logFile, "utf8");
    assert.equal(logText.includes("##["), false);
    assert.equal(logText.includes("StraddleSecretPass99"), false);
    assert.equal(liveText, `::stop-commands::${token}\n${logText}::${token}::\n`);

    const transcriptArr = JSON.parse(
      fs.readFileSync(report.outcome.transcriptJsonPath, "utf8"),
    ) as unknown[];
    assert.equal(Array.isArray(transcriptArr), true);
    assert.equal(transcriptArr.length, 2);

    const errorLiveChunks: string[] = [];
    await assert.rejects(
      createExecutionPipeline({
        processExecutor: async () => {
          throw new Error("simulated transport crash");
        },
      }).run({
        runId: "parity-err",
        stage: "exploration",
        harness: "claude-code",
        provider: "anthropic",
        routing: {
          workType: "exploration",
          capabilityTier: "balanced",
          enforcement: "catalog-enforced",
        },
        invocation: makeInvocation(tmp, { stage: "exploration" }),
        outputDir: outDir,
        promptText: "Crash.",
        liveLog: true,
        liveLogWriter: (text) => errorLiveChunks.push(text),
      }),
      /simulated transport crash/u,
    );
    const errText = errorLiveChunks.join("");
    const errStart = /^::stop-commands::([a-z0-9-]+)\n/u.exec(errText);
    assert.ok(errStart);
    assert.ok(errText.endsWith(`::${errStart[1]}::\n`));

    const makeCustomDriver = (withLiveParser: boolean): HarnessDriver =>
      Object.freeze<HarnessDriver>({
        id: "claude-code" as HarnessId,
        supportsNativeOutputSchema: false,
        defaultEnvVar: "CLAUDE_CODE_OAUTH_TOKEN",
        ownedConfigKeys: Object.freeze([]),
        mutatingTools: Object.freeze([]),
        resolveTools: (tools) => tools,
        parseStream: (raw, cut = false) =>
          parseJsonLinesStream(raw, cut, { harness: "claude-code", handleEvent: () => {} }),
        ...(withLiveParser
          ? {
              parseLiveLogLine: (line: string) => {
                const parsed = JSON.parse(line) as { kind?: string; note?: string };
                return parsed.kind === "note" && typeof parsed.note === "string"
                  ? {
                      kind: "turn-lines" as const,
                      entries: [{ kind: "text" as const, text: parsed.note }],
                    }
                  : null;
              },
            }
          : {}),
        prepareInvocation: (input) =>
          Object.freeze({
            harness: "claude-code" as const,
            command: "custom-cli",
            args: Object.freeze([]),
            stdinText: input.promptText,
            cwd: input.invocation.workingDir,
            env: Object.freeze({}),
            isolatedHomeDir: tmp,
            settingsFiles: Object.freeze([]),
            supportsNativeOutputSchema: false,
            cleanup: () => {},
          }),
      });

    const withParserDir = path.join(tmp, "out-with-parser");
    const withoutParserDir = path.join(tmp, "out-without-parser");
    fs.mkdirSync(withParserDir, { recursive: true });
    fs.mkdirSync(withoutParserDir, { recursive: true });

    const withParserReport = await createExecutionPipeline({
      harnessRegistry: createHarnessRegistry({ "claude-code": makeCustomDriver(true) }),
      processExecutor: async () => ({
        exitCode: 0,
        stdout: `${JSON.stringify({ kind: "note", note: "Custom driver note" })}\n`,
        stderr: "",
        timedOut: false,
      }),
    }).run({
      runId: "custom-live-1",
      stage: "exploration",
      harness: "claude-code",
      provider: "anthropic",
      routing: {
        workType: "exploration",
        capabilityTier: "balanced",
        enforcement: "catalog-enforced",
      },
      invocation: makeInvocation(tmp, { stage: "exploration" }),
      outputDir: withParserDir,
      promptText: "Custom live.",
      writeLogFile: true,
    });
    assert.ok(withParserReport.outcome.logFile !== undefined);
    assert.match(
      fs.readFileSync(withParserReport.outcome.logFile, "utf8"),
      /\[turn 1\] Custom driver note/u,
    );

    const withoutParserReport = await createExecutionPipeline({
      harnessRegistry: createHarnessRegistry({ "claude-code": makeCustomDriver(false) }),
      processExecutor: async () => ({
        exitCode: 0,
        stdout: `${JSON.stringify({ kind: "note", note: "Ignored" })}\n`,
        stderr: "",
        timedOut: false,
      }),
    }).run({
      runId: "custom-live-2",
      stage: "exploration",
      harness: "claude-code",
      provider: "anthropic",
      routing: {
        workType: "exploration",
        capabilityTier: "balanced",
        enforcement: "catalog-enforced",
      },
      invocation: makeInvocation(tmp, { stage: "exploration" }),
      outputDir: withoutParserDir,
      promptText: "Custom no live.",
      writeLogFile: true,
    });
    assert.equal(withoutParserReport.outcome.logFile, undefined);
    assert.equal(fs.existsSync(path.join(withoutParserDir, "execution.log")), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
