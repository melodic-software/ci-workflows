import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";

import { executeCommandAsync } from "./cli.ts";
import { makeTemporaryDirectory, withEnv } from "./test-helpers.ts";

const require = createRequire(import.meta.url);
const contract = require("./handoff-contract.cjs");

const API_KEY = "sk-ant-api03-test-key-parity-123456";
const SUB_TOKEN = "sk-ant-oat01-test-sub-parity-123456";
const FALLBACK_TOKEN = "sk-ant-oat01-test-fb-parity-123456";
const ROLE_API_KEY = "sk-ant-api03-role-key-parity-654321";
const ROLE_SUB_TOKEN = "sk-ant-oat01-role-sub-parity-654321";

const CLEAR_ENV: Record<string, undefined> = {
  AGENT_CREDENTIAL: undefined,
  ANTHROPIC_API_KEY: undefined,
  CLAUDE_CODE_OAUTH_TOKEN: undefined,
  FALLBACK_CLAUDE_CODE_OAUTH_TOKEN: undefined,
  METERED_API_KEYS_ENABLED: undefined,
  UPSTREAM_APPLY_CLAUDE_API_KEY: undefined,
  UPSTREAM_APPLY_CLAUDE_CODE_OAUTH_TOKEN: undefined,
};

const apiResult = (status: number, text: string) => ({
  type: "result",
  subtype: "success",
  is_error: true,
  api_error_status: status,
  result: text,
});

const rejectedRateLimit = {
  type: "rate_limit_event",
  rate_limit_info: { status: "rejected", rateLimitType: "five_hour", resetsAt: 1767225600 },
};

const warningRateLimit = {
  type: "rate_limit_event",
  rate_limit_info: { status: "allowed_warning", rateLimitType: "five_hour", resetsAt: 1767225600 },
};

async function invokeCase(params: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly events: readonly object[];
  readonly exitCode?: number;
  readonly stage?: string;
}) {
  const tmp = makeTemporaryDirectory("adapter-parity-");
  const promptPath = path.join(tmp, "prompt.md");
  fs.writeFileSync(promptPath, "Apply upstream changelog.\n", "utf8");
  let seenEnv: Readonly<Record<string, string>> = {};
  let seenMaxBytes: number | undefined;
  let seenArgs: readonly string[] = [];
  const res = await withEnv({ ...CLEAR_ENV, ...params.env }, () =>
    executeCommandAsync({
      command: "invoke-agent-adapter",
      workspaceDir: tmp,
      stage: params.stage ?? "code-review",
      runProcess: async (_cmd, args, options) => {
        seenArgs = args;
        seenEnv = options.env;
        seenMaxBytes = options.maxOutputBytes;
        return {
          exitCode: params.exitCode ?? 1,
          stdout: params.events.map((e) => JSON.stringify(e)).join("\n"),
          stderr: "",
          timedOut: false,
        };
      },
      payload: {
        providerId: "claude",
        promptPath,
        outputDir: path.join(tmp, "out"),
        workingDir: tmp,
        ...params.payload,
      },
    }),
  );
  return { outputs: res.outputs, seenEnv, seenMaxBytes, seenArgs, tmp };
}

test("per-credential-kind handoff matrix matches api-key, subscription, and fallback semantics", async () => {
  const apiKeyEnv = {
    ANTHROPIC_API_KEY: API_KEY,
    METERED_API_KEYS_ENABLED: "true",
  };
  const subEnv = { CLAUDE_CODE_OAUTH_TOKEN: SUB_TOKEN };
  const fbEnv = { FALLBACK_CLAUDE_CODE_OAUTH_TOKEN: FALLBACK_TOKEN };

  const apiKeyCases: readonly [string, readonly object[], string, string, string][] = [
    [
      "workspace spend limit",
      [apiResult(400, "You have reached your specified workspace API usage limits")],
      "credit-stop",
      "true",
      "credit-stop",
    ],
    [
      "enforced_spend_limit_reached",
      [apiResult(400, '{"error_code":"enforced_spend_limit_reached"}')],
      "credit-stop",
      "true",
      "credit-stop",
    ],
    ["HTTP 401", [apiResult(401, "Invalid API key")], "auth", "true", "auth"],
    ["HTTP 402", [apiResult(402, "Payment required")], "auth", "true", "auth"],
    ["HTTP 403", [apiResult(403, "Forbidden")], "auth", "false", ""],
    [
      "HTTP 429 rejected",
      [rejectedRateLimit, apiResult(429, "Rate limit")],
      "rate-limit",
      "false",
      "",
    ],
    ["HTTP 529 overloaded", [apiResult(529, "Overloaded")], "overloaded", "false", ""],
  ];

  for (const [label, events, expectedClass, expectedHandoff, expectedReason] of apiKeyCases) {
    const { outputs } = await invokeCase({
      env: apiKeyEnv,
      payload: { credentialKind: "api-key", fallbackReady: false },
      events,
    });
    assert.equal(outputs["failure-class"], expectedClass, `api-key ${label} class`);
    assert.equal(outputs.handoff, expectedHandoff, `api-key ${label} handoff`);
    assert.equal(outputs["handoff-reason"], expectedReason, `api-key ${label} reason`);
  }

  const subCases: readonly [string, readonly object[], string, string, string][] = [
    [
      "rejected 429 limit-stop",
      [rejectedRateLimit, apiResult(429, "Session limit")],
      "rate-limit",
      "true",
      "limit-stop",
    ],
    ["non-rejected bare 429", [apiResult(429, "Transient throttle")], "rate-limit", "false", ""],
    [
      "warning-only 429",
      [warningRateLimit, apiResult(429, "Transient throttle")],
      "rate-limit",
      "false",
      "",
    ],
    ["transient 529 overloaded", [apiResult(529, "Overloaded")], "overloaded", "false", ""],
    ["HTTP 401", [apiResult(401, "Expired token")], "auth", "true", "auth"],
    ["HTTP 402", [apiResult(402, "Payment required")], "auth", "true", "auth"],
    ["HTTP 403", [apiResult(403, "Forbidden")], "auth", "false", ""],
    [
      "credit-stop",
      [apiResult(400, "Credit balance is too low")],
      "credit-stop",
      "true",
      "credit-stop",
    ],
  ];

  for (const [label, events, expectedClass, expectedHandoff, expectedReason] of subCases) {
    const { outputs } = await invokeCase({
      env: subEnv,
      payload: { credentialKind: "subscription", fallbackReady: true },
      events,
    });
    assert.equal(outputs["failure-class"], expectedClass, `sub ${label} class`);
    assert.equal(outputs.handoff, expectedHandoff, `sub ${label} handoff`);
    assert.equal(outputs["handoff-reason"], expectedReason, `sub ${label} reason`);
  }

  for (const [label, events] of [
    ["rejected 429", [rejectedRateLimit, apiResult(429, "Limit")]],
    ["401", [apiResult(401, "Invalid")]],
    ["credit-stop", [apiResult(400, "Credit balance is too low")]],
  ] as const) {
    const { outputs } = await invokeCase({
      env: fbEnv,
      payload: { credentialKind: "fallback", fallbackReady: true },
      events,
    });
    assert.equal(outputs.handoff, "false", `fallback ${label} handoff`);
    assert.equal(outputs["handoff-reason"], "", `fallback ${label} reason`);
  }
});

test("invoke-agent-adapter supports allowedEffects, exportPatchOnSuccess=false, role-derived secretName, extraEnv, maxOutputBytes, log-file, and transcript-json-file", async () => {
  const tmp = makeTemporaryDirectory("adapter-custom-stage-");
  const promptPath = path.join(tmp, "prompt.md");
  fs.writeFileSync(promptPath, "Apply changelog.\n", "utf8");
  execFileSync("git", ["init", "--quiet"], { cwd: tmp });
  execFileSync(
    "git",
    [
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.com",
      "commit",
      "--quiet",
      "--allow-empty",
      "-m",
      "init",
    ],
    { cwd: tmp },
  );

  let capturedEnv: Readonly<Record<string, string>> = {};
  let capturedMaxBytes: number | undefined;

  const doneEvents = [
    {
      type: "assistant",
      message: {
        model: "claude-opus-4-6",
        content: [{ type: "text", text: "Applied changelog cleanly." }],
      },
    },
    {
      type: "result",
      subtype: "success",
      is_error: false,
      num_turns: 1,
      result: "Done",
      usage: { input_tokens: 15, output_tokens: 8 },
    },
  ];

  const res = await withEnv(
    {
      ...CLEAR_ENV,
      UPSTREAM_APPLY_CLAUDE_API_KEY: ROLE_API_KEY,
      METERED_API_KEYS_ENABLED: "true",
    },
    () =>
      executeCommandAsync({
        command: "invoke-agent-adapter",
        workspaceDir: tmp,
        stage: "upstream-apply-changelog",
        runProcess: async (_cmd, _args, options) => {
          capturedEnv = options.env;
          capturedMaxBytes = options.maxOutputBytes;
          fs.mkdirSync(path.join(tmp, ".work"), { recursive: true });
          fs.writeFileSync(path.join(tmp, ".work", "probe.json"), '{"ok":true}\n');
          return {
            exitCode: 0,
            stdout: doneEvents.map((e) => JSON.stringify(e)).join("\n"),
            stderr: "",
            timedOut: false,
          };
        },
        payload: {
          providerId: "claude",
          credentialKind: "api-key",
          role: "upstream-apply",
          stage: "upstream-apply-changelog",
          allowedEffects: ["branch-push"],
          exportPatchOnSuccess: false,
          tools: ["Read", "Edit", "Write", "Bash"],
          allowedTools: ["Read", "Edit", "Write", "Bash"],
          extraEnv: {
            CAPTURE_PROBE_EXTRA_NAMES: "beta",
            CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
          },
          maxOutputBytes: 256 * 1024 * 1024,
          writeLogFile: true,
          writeTranscriptJson: true,
          promptPath,
          outputDir: path.join(tmp, "out"),
          workingDir: tmp,
        },
      }),
  );

  assert.equal(res.outputs.outcome, "success");
  assert.equal(res.outputs.credential, "UPSTREAM_APPLY_CLAUDE_API_KEY");
  assert.equal(capturedEnv.ANTHROPIC_API_KEY, ROLE_API_KEY);
  assert.equal(capturedEnv.CAPTURE_PROBE_EXTRA_NAMES, "beta");
  assert.equal(capturedEnv.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS, "1");
  assert.equal(capturedMaxBytes, 256 * 1024 * 1024);

  assert.equal(fs.existsSync(path.join(tmp, "out", "changes.patch")), false);
  const gitStatus = execFileSync("git", ["status", "--porcelain"], { cwd: tmp, encoding: "utf8" });
  assert.match(gitStatus, /^\?\? \.work\/$/mu);

  assert.ok(res.outputs["log-file"] && fs.existsSync(res.outputs["log-file"]));
  assert.match(
    fs.readFileSync(res.outputs["log-file"], "utf8"),
    /\[turn 1\] Applied changelog cleanly\./u,
  );
  assert.ok(
    res.outputs["transcript-json-file"] && fs.existsSync(res.outputs["transcript-json-file"]),
  );
  assert.equal(res.outputs["execution-file"], res.outputs["transcript-json-file"]);
  const transcriptJson = JSON.parse(
    fs.readFileSync(res.outputs["transcript-json-file"], "utf8"),
  ) as unknown[];
  assert.equal(Array.isArray(transcriptJson), true);
  assert.equal(transcriptJson.length, 2);

  const subFallback = await invokeCase({
    env: {
      UPSTREAM_APPLY_CLAUDE_API_KEY: ROLE_API_KEY,
      UPSTREAM_APPLY_CLAUDE_CODE_OAUTH_TOKEN: ROLE_SUB_TOKEN,
    },
    payload: {
      credentialKind: "api-key",
      role: "upstream-apply",
    },
    events: doneEvents.slice(1),
    exitCode: 0,
  });
  assert.equal(subFallback.outputs.outcome, "success");
  assert.equal(subFallback.outputs.credential, "UPSTREAM_APPLY_CLAUDE_CODE_OAUTH_TOKEN");
  assert.equal(subFallback.seenEnv.CLAUDE_CODE_OAUTH_TOKEN, ROLE_SUB_TOKEN);
  assert.equal(subFallback.seenEnv.ANTHROPIC_API_KEY, undefined);
});

test("invoke-agent-adapter locks and restores GITHUB_OUTPUT when lockFileCommands is enabled and rejects dangerous extraEnv", async () => {
  const tmp = makeTemporaryDirectory("adapter-lock-");
  const promptPath = path.join(tmp, "prompt.md");
  const ghOutput = path.join(tmp, "gh-output");
  fs.writeFileSync(promptPath, "Check lock.\n", "utf8");
  fs.writeFileSync(ghOutput, "before=1\n", { mode: 0o644 });

  let modeDuringRun = 0;
  const res = await withEnv(
    { ...CLEAR_ENV, CLAUDE_CODE_OAUTH_TOKEN: SUB_TOKEN, GITHUB_OUTPUT: ghOutput },
    () =>
      executeCommandAsync({
        command: "invoke-agent-adapter",
        workspaceDir: tmp,
        stage: "exploration",
        runProcess: async () => {
          modeDuringRun = fs.statSync(ghOutput).mode & 0o777;
          return {
            exitCode: 0,
            stdout: JSON.stringify({ type: "result", subtype: "success", is_error: false }),
            stderr: "",
            timedOut: false,
          };
        },
        payload: {
          providerId: "claude",
          promptPath,
          outputDir: path.join(tmp, "out"),
          workingDir: tmp,
          lockFileCommands: true,
        },
      }),
  );
  assert.equal(res.outputs.outcome, "success");
  assert.equal(modeDuringRun & 0o222, 0);
  assert.equal(fs.statSync(ghOutput).mode & 0o777, 0o644);
  assert.equal(fs.readFileSync(ghOutput, "utf8"), "before=1\n");

  await assert.rejects(
    invokeCase({
      env: { CLAUDE_CODE_OAUTH_TOKEN: SUB_TOKEN },
      payload: { extraEnv: { NODE_OPTIONS: "--require=/tmp/evil.js" } },
      events: [],
    }),
    /FORBIDDEN_EXTRA_ENV_KEY|forbidden/u,
  );
});

test("standalone handoff-contract.cjs exposes full contract API without legacy dependencies", () => {
  assert.deepEqual(
    Object.keys(contract).sort((a, b) => a.localeCompare(b)),
    [
      "HANDOFF_REASONS",
      "handoffReason",
      "isCreditStop",
      "judgeLeg",
      "leg",
      "linesToMessages",
      "next",
      "start",
    ],
  );
  assert.deepEqual(contract.HANDOFF_REASONS, {
    key: ["credit-stop", "auth"],
    subscription: ["limit-stop", "credit-stop", "auth"],
    fallback: [],
  });
  assert.deepEqual(contract.start({ skipKey: true }), {
    "next-leg": "subscription",
    "next-reason": "credit-stop",
  });
  assert.equal(contract.handoffReason({ leg: "api-key" }, "auth", 402), "auth");
  assert.equal(contract.handoffReason({ leg: "api-key" }, "auth", 403), "");
  assert.equal(
    contract.isCreditStop(
      [
        { type: "assistant", error: "billing_error", message: { content: [] } },
        {
          type: "result",
          is_error: true,
          api_error_status: 400,
          usage: { output_tokens: 0 },
          result: "You have reached your specified workspace API usage limits",
        },
      ],
      { exitCode: 1 },
    ),
    true,
  );
});
