import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { SecurityGuardError } from "#automation-core/types";

import gitFixtures from "../../scripts/git-fixtures.cjs";
import workflowYaml from "../../scripts/workflow-yaml.cjs";
import { executeCommandAsync } from "./cli.ts";
import {
  parseAllowedEffects,
  parseExtraEnv,
  parsePositiveInteger,
  parseStrictBoolean,
  readInvokePayload,
  resolveJudgeProvenance,
} from "./commands/adapter-payload.ts";
import { parseToolProfile, resolveToolConstraints } from "./commands/provider-fallback.ts";
import { makeTemporaryDirectory, withEnv } from "./test-helpers.ts";

Object.assign(process.env, gitFixtures.NO_GIT_CONFIG);

const API_KEY = "sk-ant-api03-test-key-parity-123456";
const SUB_TOKEN = "sk-ant-oat01-test-sub-parity-123456";
const FALLBACK_TOKEN = "sk-ant-oat01-test-fb-parity-123456";
const ROLE_API_KEY = "sk-ant-api03-role-key-parity-654321";
const ROLE_SUB_TOKEN = "sk-ant-oat01-role-sub-parity-654321";

const CLEAR_ENV: Record<string, undefined> = {
  AGENT_CREDENTIAL: undefined,
  ANTHROPIC_API_KEY: undefined,
  CLAUDE_CODE_OAUTH_TOKEN: undefined,
  CODEX_AUTH_JSON: undefined,
  FALLBACK_CLAUDE_CODE_OAUTH_TOKEN: undefined,
  METERED_API_KEYS_ENABLED: undefined,
  CUSTOM_ROLE_CLAUDE_API_KEY: undefined,
  CUSTOM_ROLE_CLAUDE_CODE_OAUTH_TOKEN: undefined,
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
  readonly stderr?: string;
  readonly exitCode?: number;
  readonly stage?: string;
}) {
  const tmp = makeTemporaryDirectory("adapter-parity-");
  const promptPath = path.join(tmp, "prompt.md");
  fs.writeFileSync(promptPath, "Apply upstream changelog.\n", "utf8");
  let seenCommand = "";
  let seenEnv: Readonly<Record<string, string>> = {};
  let seenMaxBytes: number | undefined;
  let seenCodexConfig = "";
  let seenArgs: readonly string[] = [];
  const res = await withEnv({ ...CLEAR_ENV, ...params.env }, () =>
    executeCommandAsync({
      command: "invoke-agent-adapter",
      workspaceDir: tmp,
      stage: params.stage ?? "code-review",
      runProcess: async (cmd, args, options) => {
        seenCommand = cmd;
        seenArgs = args;
        seenEnv = options.env;
        seenMaxBytes = options.maxOutputBytes;
        const codexConfig = path.join(options.env.CODEX_HOME ?? tmp, "config.toml");
        if (fs.existsSync(codexConfig)) seenCodexConfig = fs.readFileSync(codexConfig, "utf8");
        return {
          exitCode: params.exitCode ?? 1,
          stdout: params.events.map((e) => JSON.stringify(e)).join("\n"),
          stderr: params.stderr ?? "",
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
  return {
    outputs: res.outputs,
    seenCommand,
    seenEnv,
    seenMaxBytes,
    seenArgs,
    seenCodexConfig,
    tmp,
  };
}

test("a harness that cannot limit reads starts with the check tools and gives them to its shell", async () => {
  const AUTOMATION_CHECK_TOOLS_DIR = makeTemporaryDirectory("check-tools-");
  const programs = makeTemporaryDirectory("adapter-programs-");
  fs.writeFileSync(path.join(programs, "bwrap"), "#!/bin/sh\n", { mode: 0o755 });
  const PATH = `${programs}${path.delimiter}${process.env.PATH}`;
  const env = { METERED_API_KEYS_ENABLED: "true", AUTOMATION_CHECK_TOOLS_DIR, PATH };
  const shared = { credentialKind: "api-key", toolProfile: "workspace-edit" };
  const codex = { ...shared, providerId: "openai", harness: "codex", model: "gpt-5.4" };
  const { seenCommand, seenCodexConfig } = await invokeCase({
    env: { ...env, OPENAI_API_KEY: "sk-test-openai-parity-123456" },
    payload: { ...codex, standardsDir: "/opt/standards" },
    stage: "work-implementation",
    events: [],
  });
  assert.equal(seenCommand, "codex");
  assert.match(seenCodexConfig, /^GH_PREFLIGHT_PROVIDERS = "\/opt\/standards\//mu);

  const gemini = await invokeCase({
    env: { ...env, GEMINI_API_KEY: "gemini-key-parity-123456" },
    payload: {
      ...shared,
      providerId: "google",
      harness: "gemini",
      model: "gemini-3-pro",
      sandbox: false,
    },
    stage: "work-implementation",
    events: [],
  });
  assert.equal(gemini.seenCommand, "bwrap");
  assert.ok(gemini.seenArgs.includes("gemini"));
  const readOnly = ["--ro-bind", AUTOMATION_CHECK_TOOLS_DIR, AUTOMATION_CHECK_TOOLS_DIR];
  assert.ok(gemini.seenArgs.join("\n").includes(readOnly.join("\n")));

  await assert.rejects(
    invokeCase({
      env: { ...env, OPENAI_API_KEY: "sk-test-openai-parity-123456" },
      payload: { ...codex, readOnlyPaths: ["/opt/requested"] },
      stage: "work-implementation",
      events: [],
    }),
    /sandbox\.readOnlyPaths/u,
  );
});

test("the shell of an agent gets the repository visibility that CI gives the workflow checks", async () => {
  const readVisibility = (action: string, command: string) => {
    const file = path.join(import.meta.dirname, "..", action, "action.yml");
    const { steps } = workflowYaml.parseWorkflow(fs.readFileSync(file, "utf8")).runs;
    const step = steps.find(({ run }: { run?: string }) => run?.includes(command));
    return step.env.CI_REPOSITORY_VISIBILITY;
  };
  const inCi = readVisibility("check-workflow-policies", "run.ts");
  assert.match(inCi, /github\.event\.repository\.visibility/u);
  assert.equal(readVisibility("run-automation-core", "run-cli.sh"), inCi);

  const { seenEnv } = await invokeCase({
    env: { CLAUDE_CODE_OAUTH_TOKEN: SUB_TOKEN, CI_REPOSITORY_VISIBILITY: "public" },
    payload: { credentialKind: "subscription" },
    events: [],
  });
  assert.equal(seenEnv.CI_REPOSITORY_VISIBILITY, "public");
});

test("per-credential-kind handoff matrix gates handoff on fallbackReady across all auth modes and preserves Codex usage-limit handoff", async () => {
  const apiKeyEnv = { ANTHROPIC_API_KEY: API_KEY, METERED_API_KEYS_ENABLED: "true" };
  const subEnv = { CLAUDE_CODE_OAUTH_TOKEN: SUB_TOKEN };
  const fbEnv = { FALLBACK_CLAUDE_CODE_OAUTH_TOKEN: FALLBACK_TOKEN };

  const apiKeyReadyCases: readonly [string, readonly object[], string, string, string][] = [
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

  for (const [label, events, expectedClass, expectedHandoff, expectedReason] of apiKeyReadyCases) {
    const { outputs } = await invokeCase({
      env: apiKeyEnv,
      payload: { credentialKind: "api-key", fallbackReady: true },
      events,
    });
    assert.equal(outputs["failure-class"], expectedClass, `api-key ready ${label} class`);
    assert.equal(outputs.handoff, expectedHandoff, `api-key ready ${label} handoff`);
    assert.equal(outputs["handoff-reason"], expectedReason, `api-key ready ${label} reason`);
  }

  const apiKeyNoFallback = await invokeCase({
    env: apiKeyEnv,
    payload: { credentialKind: "api-key", fallbackReady: false },
    events: [apiResult(400, "Credit balance is too low")],
  });
  assert.equal(apiKeyNoFallback.outputs["failure-class"], "credit-stop");
  assert.equal(apiKeyNoFallback.outputs.handoff, "false");
  assert.equal(apiKeyNoFallback.outputs["handoff-reason"], "credit-stop");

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

  const codexUsageLimit = await invokeCase({
    env: {
      CODEX_AUTH_JSON: JSON.stringify({ tokens: { access_token: "codex-oauth-token-123" } }),
      RUNNER_ENVIRONMENT: "github-hosted",
    },
    stage: "work-implementation",
    payload: {
      providerId: "openai",
      harness: "codex",
      model: "gpt-5.4",
      credentialKind: "subscription",
      fallbackReady: true,
    },
    events: [{ type: "error", message: "You've hit your usage limit" }],
  });
  assert.equal(codexUsageLimit.outputs["failure-class"], "rate-limit");
  assert.equal(codexUsageLimit.outputs.handoff, "true");
  assert.equal(codexUsageLimit.outputs["handoff-reason"], "limit-stop");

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

test("invoke-agent-adapter supports allowedEffects, exportPatchOnSuccess=false, actual credential source reporting, extraEnv, maxOutputBytes, log-file, and transcript-json-file", async () => {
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
    { ...CLEAR_ENV, CUSTOM_ROLE_CLAUDE_API_KEY: ROLE_API_KEY, METERED_API_KEYS_ENABLED: "true" },
    () =>
      executeCommandAsync({
        command: "invoke-agent-adapter",
        workspaceDir: tmp,
        stage: "custom-maintenance",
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
          role: "custom-role",
          stage: "custom-maintenance",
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
  assert.equal(res.outputs.credential, "CUSTOM_ROLE_CLAUDE_API_KEY");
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

  let fallbackNotice = "";
  const originalStderrWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array) => {
    fallbackNotice += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  }) as typeof process.stderr.write;
  let subFallback: Awaited<ReturnType<typeof invokeCase>>;
  try {
    subFallback = await invokeCase({
      env: {
        CUSTOM_ROLE_CLAUDE_API_KEY: ROLE_API_KEY,
        CUSTOM_ROLE_CLAUDE_CODE_OAUTH_TOKEN: ROLE_SUB_TOKEN,
      },
      payload: { credentialKind: "api-key", role: "custom-role" },
      events: doneEvents.slice(1),
      exitCode: 0,
    });
  } finally {
    process.stderr.write = originalStderrWrite;
  }
  assert.equal(subFallback.outputs.outcome, "success");
  assert.equal(subFallback.outputs.credential, "CUSTOM_ROLE_CLAUDE_CODE_OAUTH_TOKEN");
  assert.equal(subFallback.seenEnv.CLAUDE_CODE_OAUTH_TOKEN, ROLE_SUB_TOKEN);
  assert.equal(subFallback.seenEnv.ANTHROPIC_API_KEY, undefined);
  assert.match(fallbackNotice, /uses the subscription token CUSTOM_ROLE_CLAUDE_CODE_OAUTH_TOKEN/u);

  const canonicalFallbackWithRole = await invokeCase({
    env: { CLAUDE_CODE_OAUTH_TOKEN: SUB_TOKEN },
    payload: { credentialKind: "subscription", role: "custom-role" },
    events: doneEvents.slice(1),
    exitCode: 0,
  });
  assert.equal(canonicalFallbackWithRole.outputs.outcome, "success");
  assert.equal(canonicalFallbackWithRole.outputs.credential, "CLAUDE_CODE_OAUTH_TOKEN");

  const explicitSecretOverrideWithRole = await invokeCase({
    env: { CLAUDE_CODE_OAUTH_TOKEN: SUB_TOKEN },
    payload: {
      credentialKind: "subscription",
      role: "custom-role",
      secretName: "CUSTOM_ROLE_CLAUDE_CODE_OAUTH_TOKEN",
    },
    events: doneEvents.slice(1),
    exitCode: 0,
  });
  assert.equal(explicitSecretOverrideWithRole.outputs.outcome, "success");
  assert.equal(
    explicitSecretOverrideWithRole.outputs.credential,
    "CUSTOM_ROLE_CLAUDE_CODE_OAUTH_TOKEN",
  );

  const customFallbackEnvWithRole = await invokeCase({
    env: { CUSTOM_FALLBACK_TOKEN: FALLBACK_TOKEN },
    payload: {
      credentialKind: "fallback",
      credentialEnvVar: "CUSTOM_FALLBACK_TOKEN",
      role: "custom-role",
    },
    events: doneEvents.slice(1),
    exitCode: 0,
  });
  assert.equal(customFallbackEnvWithRole.outputs.outcome, "success");
  assert.equal(customFallbackEnvWithRole.outputs.credential, "CUSTOM_FALLBACK_TOKEN");

  const missingWithRoleAndCustomEnv = await invokeCase({
    env: {},
    payload: {
      credentialKind: "subscription",
      credentialEnvVar: "CUSTOM_SUB_TOKEN",
      role: "custom-role",
    },
    events: [],
  });
  assert.equal(missingWithRoleAndCustomEnv.outputs.outcome, "failure");
  assert.equal(missingWithRoleAndCustomEnv.outputs.credential, "CUSTOM_SUB_TOKEN");

  const missingWithRoleOnly = await invokeCase({
    env: {},
    payload: { credentialKind: "subscription", role: "custom-role" },
    events: [],
  });
  assert.equal(missingWithRoleOnly.outputs.outcome, "failure");
  assert.equal(missingWithRoleOnly.outputs.credential, "CLAUDE_CODE_OAUTH_TOKEN");
  assert.match(
    JSON.parse(missingWithRoleOnly.outputs["result-json"] ?? "{}").message,
    /CLAUDE_CODE_OAUTH_TOKEN \(or CUSTOM_ROLE_CLAUDE_CODE_OAUTH_TOKEN\)/u,
  );
});

test("parseToolProfile validates closed capability profiles and fails closed on unknown values", () => {
  assert.equal(parseToolProfile(undefined), undefined);
  assert.equal(parseToolProfile(""), undefined);
  assert.equal(parseToolProfile("readonly-inspect"), "readonly-inspect");
  assert.equal(parseToolProfile("workspace-edit"), "workspace-edit");
  for (const invalid of ["read-only", "admin", "yolo", 123, {}]) {
    assert.throws(
      () => parseToolProfile(invalid),
      (error: unknown) =>
        error instanceof SecurityGuardError && error.code === "INVALID_TOOL_PROFILE",
      JSON.stringify(invalid),
    );
  }
});

test("parseAllowedEffects fails closed on unknown effects or non-array JSON", () => {
  assert.equal(parseAllowedEffects(undefined), undefined);
  assert.equal(parseAllowedEffects(""), undefined);
  assert.equal(parseAllowedEffects("   "), undefined);
  assert.deepEqual(parseAllowedEffects("read-only,branch-push"), ["read-only", "branch-push"]);
  assert.deepEqual(parseAllowedEffects('["read-only"]'), ["read-only"]);

  for (const invalid of [
    "readonly",
    ["read-only", "typo-effect"],
    '{"effect":"read-only"}',
    "[not-json",
    123,
  ]) {
    assert.throws(
      () => parseAllowedEffects(invalid),
      (error: unknown) =>
        error instanceof SecurityGuardError && error.code === "INVALID_ALLOWED_EFFECTS",
      JSON.stringify(invalid),
    );
  }
});

test("parsePositiveInteger validates digits strictly and throws SecurityGuardError on invalid values like 256MB or 16e6", async () => {
  assert.equal(parsePositiveInteger(undefined), undefined);
  assert.equal(parsePositiveInteger(null), undefined);
  assert.equal(parsePositiveInteger(""), undefined);
  assert.equal(parsePositiveInteger("   "), undefined);
  assert.equal(parsePositiveInteger(1), 1);
  assert.equal(parsePositiveInteger(256), 256);
  assert.equal(parsePositiveInteger("1"), 1);
  assert.equal(parsePositiveInteger(" 65536 "), 65536);

  for (const invalid of [
    "256MB",
    "16e6",
    "0",
    "-5",
    "1.5",
    "0x10",
    "99999999999999999999999",
    0,
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    true,
    {},
  ]) {
    assert.throws(
      () => parsePositiveInteger(invalid, "maxOutputBytes"),
      (error: unknown) =>
        error instanceof SecurityGuardError && error.code === "INVALID_POSITIVE_INTEGER",
      JSON.stringify(invalid),
    );
  }

  const tmp = makeTemporaryDirectory("adapter-posint-env-");
  const promptPath = path.join(tmp, "prompt.md");
  fs.writeFileSync(promptPath, "Check numeric guard.\n", "utf8");

  await withEnv(
    {
      AUTOMATION_INVOKE_PROVIDER_ID: "claude",
      AUTOMATION_INVOKE_PROMPT_PATH: promptPath,
      AUTOMATION_INVOKE_MAX_TURNS: "invalid",
      AUTOMATION_INVOKE_TIMEOUT_MINUTES: "not-a-number",
      AUTOMATION_INVOKE_MAX_OUTPUT_BYTES: undefined,
    },
    async () => {
      const parsed = readInvokePayload({
        command: "invoke-agent-adapter",
        workspaceDir: tmp,
        bundledRoot: tmp,
        configPath: "automation.json",
        stage: "exploration",
        promptFile: "",
        jsonSchemaFile: "",
        allowWorkspaceOverride: true,
        payloadFile: "",
      });
      assert.equal(parsed.maxTurns, 25);
      assert.equal(parsed.timeoutMs, 45 * 60_000);
    },
  );

  for (const invalidExtra of ["{not-json", "[]", "123", '{"A":1}', 42]) {
    assert.throws(
      () => parseExtraEnv(invalidExtra),
      (error: unknown) => error instanceof SecurityGuardError && error.code === "INVALID_EXTRA_ENV",
      JSON.stringify(invalidExtra),
    );
  }

  for (const badValue of ["256MB", "16e6"]) {
    await withEnv(
      {
        AUTOMATION_INVOKE_PROVIDER_ID: "claude",
        AUTOMATION_INVOKE_PROMPT_PATH: promptPath,
        AUTOMATION_INVOKE_MAX_OUTPUT_BYTES: badValue,
      },
      async () => {
        assert.throws(
          () =>
            readInvokePayload({
              command: "invoke-agent-adapter",
              workspaceDir: tmp,
              bundledRoot: tmp,
              configPath: "automation.json",
              stage: "exploration",
              promptFile: "",
              jsonSchemaFile: "",
              allowWorkspaceOverride: true,
              payloadFile: "",
            }),
          (error: unknown) =>
            error instanceof SecurityGuardError && error.code === "INVALID_POSITIVE_INTEGER",
          badValue,
        );
      },
    );

    await assert.rejects(
      invokeCase({
        env: { CLAUDE_CODE_OAUTH_TOKEN: SUB_TOKEN },
        payload: { maxOutputBytes: badValue },
        events: [],
      }),
      (error: unknown) =>
        error instanceof SecurityGuardError && error.code === "INVALID_POSITIVE_INTEGER",
      badValue,
    );
  }
});

test("security switches parse strictly and unset AUTOMATION_INVOKE_LOCK_FILE_COMMANDS defaults to verifyIsolation", async () => {
  assert.equal(parseStrictBoolean(undefined, "flag"), undefined);
  assert.equal(parseStrictBoolean("", "flag"), undefined);
  assert.equal(parseStrictBoolean(true, "flag"), true);
  assert.equal(parseStrictBoolean(false, "flag"), false);
  assert.equal(parseStrictBoolean("true", "flag"), true);
  assert.equal(parseStrictBoolean("false", "flag"), false);

  for (const invalid of ["yes", "1", "0", "TRUE", 1, {}]) {
    assert.throws(
      () => parseStrictBoolean(invalid, "verifyIsolation"),
      (error: unknown) =>
        error instanceof SecurityGuardError && error.code === "INVALID_SECURITY_SWITCH",
      JSON.stringify(invalid),
    );
  }

  const tmp = makeTemporaryDirectory("adapter-strict-env-");
  const promptPath = path.join(tmp, "prompt.md");
  fs.writeFileSync(promptPath, "Inspect.\n", "utf8");

  await withEnv(
    {
      AUTOMATION_INVOKE_PROVIDER_ID: "claude",
      AUTOMATION_INVOKE_PROMPT_PATH: promptPath,
      AUTOMATION_INVOKE_VERIFY_ISOLATION: "true",
      AUTOMATION_INVOKE_LOCK_FILE_COMMANDS: undefined,
      AUTOMATION_INVOKE_STRICT_ISOLATION: undefined,
      AUTOMATION_INVOKE_BLOCK_OUTSIDE_READS: undefined,
    },
    async () => {
      const parsed = readInvokePayload({
        command: "invoke-agent-adapter",
        workspaceDir: tmp,
        bundledRoot: tmp,
        configPath: "automation.json",
        stage: "exploration",
        promptFile: "",
        jsonSchemaFile: "",
        allowWorkspaceOverride: true,
        payloadFile: "",
      });
      assert.equal(parsed.verifyIsolation, true);
      assert.equal(parsed.lockFileCommands, undefined);
      assert.equal(parsed.strictIsolation, undefined);
      assert.equal(parsed.blockOutsideReads, undefined);
    },
  );

  await withEnv(
    {
      AUTOMATION_INVOKE_PROVIDER_ID: "claude",
      AUTOMATION_INVOKE_PROMPT_PATH: promptPath,
      AUTOMATION_INVOKE_VERIFY_ISOLATION: "yes",
    },
    async () => {
      assert.throws(
        () =>
          readInvokePayload({
            command: "invoke-agent-adapter",
            workspaceDir: tmp,
            bundledRoot: tmp,
            configPath: "automation.json",
            stage: "exploration",
            promptFile: "",
            jsonSchemaFile: "",
            allowWorkspaceOverride: true,
            payloadFile: "",
          }),
        (error: unknown) =>
          error instanceof SecurityGuardError && error.code === "INVALID_SECURITY_SWITCH",
      );
    },
  );

  await assert.rejects(
    invokeCase({
      env: { CLAUDE_CODE_OAUTH_TOKEN: SUB_TOKEN },
      payload: { verifyIsolation: "1" },
      events: [],
    }),
    (error: unknown) =>
      error instanceof SecurityGuardError && error.code === "INVALID_SECURITY_SWITCH",
  );
});

test("invoke-agent-adapter wraps bwrap --ro-bind when lockFileCommands is enabled and rejects non-allowlisted extraEnv", async () => {
  const tmp = makeTemporaryDirectory("adapter-lock-");
  const promptPath = path.join(tmp, "prompt.md");
  const ghOutput = path.join(tmp, "gh-output");
  fs.writeFileSync(promptPath, "Check lock.\n", "utf8");
  fs.writeFileSync(ghOutput, "before=1\n", { mode: 0o644 });

  const programs = makeTemporaryDirectory("adapter-lock-programs-");
  fs.writeFileSync(path.join(programs, "bwrap"), "#!/bin/sh\n", { mode: 0o755 });
  const PATH = `${programs}${path.delimiter}${process.env.PATH}`;

  let modeDuringRun = 0;
  let seenCommand = "";
  let seenArgs: readonly string[] = [];
  const res = await withEnv(
    { ...CLEAR_ENV, PATH, CLAUDE_CODE_OAUTH_TOKEN: SUB_TOKEN, GITHUB_OUTPUT: ghOutput },
    () =>
      executeCommandAsync({
        command: "invoke-agent-adapter",
        workspaceDir: tmp,
        stage: "exploration",
        runProcess: async (cmd, args) => {
          seenCommand = cmd;
          seenArgs = args;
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
  assert.equal(seenCommand, "bwrap");
  assert.ok(seenArgs.includes("--ro-bind"));
  assert.ok(seenArgs.includes(ghOutput));
  assert.equal(modeDuringRun & 0o222, 0);
  assert.equal(fs.statSync(ghOutput).mode & 0o777, 0o644);
  assert.equal(fs.readFileSync(ghOutput, "utf8"), "before=1\n");

  const sharedBinDir = path.join(tmp, "shared-bin");
  const fakeBinary = path.join(sharedBinDir, "claude");
  const siblingFile = path.join(sharedBinDir, "unrelated-tool");
  fs.mkdirSync(sharedBinDir, { recursive: true });
  fs.writeFileSync(fakeBinary, "#!/bin/sh\n", { mode: 0o755 });
  fs.writeFileSync(siblingFile, "#!/bin/sh\n", { mode: 0o755 });

  let binaryModeDuringRun = 0;
  let siblingModeDuringRun = 0;
  let binaryArgs: readonly string[] = [];
  const binRes = await withEnv({ ...CLEAR_ENV, PATH, CLAUDE_CODE_OAUTH_TOKEN: SUB_TOKEN }, () =>
    executeCommandAsync({
      command: "invoke-agent-adapter",
      workspaceDir: tmp,
      stage: "exploration",
      runProcess: async (_cmd, args) => {
        binaryArgs = args;
        binaryModeDuringRun = fs.statSync(fakeBinary).mode & 0o777;
        siblingModeDuringRun = fs.statSync(siblingFile).mode & 0o777;
        return {
          exitCode: 0,
          stdout: JSON.stringify({ type: "result", subtype: "success", is_error: false }),
          stderr: "",
          timedOut: false,
        };
      },
      payload: {
        providerId: "claude",
        binary: fakeBinary,
        promptPath,
        outputDir: path.join(tmp, "out-bin"),
        workingDir: tmp,
        lockFileCommands: true,
      },
    }),
  );
  assert.equal(binRes.outputs.outcome, "success");
  assert.equal(binaryModeDuringRun & 0o222, 0);
  assert.equal(siblingModeDuringRun & 0o222, 0o200);
  assert.ok(binaryArgs.includes(fs.realpathSync(fakeBinary)));
  assert.equal(binaryArgs.includes(sharedBinDir), false);
  assert.equal(fs.statSync(fakeBinary).mode & 0o777, 0o755);

  for (const extraEnv of [
    { NODE_OPTIONS: "--require=/tmp/evil.js" },
    { GIT_SSH_COMMAND: "sh -c evil" },
    { ANTHROPIC_CUSTOM_HEADERS: "x-evil: 1" },
  ]) {
    await assert.rejects(
      invokeCase({
        env: { CLAUDE_CODE_OAUTH_TOKEN: SUB_TOKEN },
        payload: { extraEnv },
        events: [],
      }),
      /FORBIDDEN_EXTRA_ENV_KEY|allowlist/u,
    );
  }
});

test("invoke environment distinguishes default tools from explicit single-shot and named tools", async () => {
  const tmp = makeTemporaryDirectory("adapter-tools-");
  for (const [raw, expected] of [
    [undefined, undefined],
    ["  ", undefined],
    [" [] ", []],
    ["Read\n\nGrep", ["Read", "Grep"]],
  ] as const) {
    await withEnv(
      {
        AUTOMATION_INVOKE_PROVIDER_ID: "claude",
        AUTOMATION_INVOKE_TOOLS: raw,
        AUTOMATION_INVOKE_ALLOWED_TOOLS: undefined,
        AUTOMATION_INVOKE_TOOL_PROFILE: undefined,
      },
      () => {
        const payload = readInvokePayload({
          command: "invoke-agent-adapter",
          workspaceDir: tmp,
          bundledRoot: tmp,
          configPath: "automation.json",
          stage: "exploration",
          promptFile: "",
          jsonSchemaFile: "",
          allowWorkspaceOverride: true,
          payloadFile: "",
        });
        assert.deepEqual(payload.tools, expected);
        assert.deepEqual(resolveToolConstraints(payload).tools, expected);
      },
    );
  }
});

test("invoke-agent-adapter bounds the harness problems in its result JSON", async () => {
  const problems = Array.from({ length: 15 }, (_, index) => `problem ${index} ${"x".repeat(400)}`);
  const { outputs } = await invokeCase({
    env: { CLAUDE_CODE_OAUTH_TOKEN: SUB_TOKEN },
    payload: { credentialKind: "subscription" },
    exitCode: 0,
    events: [
      {
        type: "result",
        subtype: "success",
        num_turns: 1,
        structured_output: { harness_problems: problems },
      },
    ],
  });
  const { harnessProblems } = JSON.parse(outputs["result-json"] ?? "") as {
    readonly harnessProblems: readonly string[];
  };
  assert.deepEqual(
    harnessProblems,
    problems.slice(0, 10).map((problem) => problem.slice(0, 300)),
  );
  assert.equal(outputs["harness-problems"], "10");
});

test("the rubric hash covers a definition that the output schema refers to", () => {
  const dir = makeTemporaryDirectory("rubric-hash-");
  const sharedPath = fileURLToPath(
    new URL("harness-problems.schema.json", import.meta.resolve("#automation-core/telemetry")),
  );
  const { $schema: _dialect, ...definition } = JSON.parse(fs.readFileSync(sharedPath, "utf8"));
  const hashOf = (problems: object) => {
    const jsonSchemaPath = path.join(dir, "output.schema.json");
    fs.writeFileSync(jsonSchemaPath, JSON.stringify({ properties: { problems } }));
    return resolveJudgeProvenance({
      stage: "code-review",
      harness: "claude-code",
      model: "m",
      promptPath: "",
      jsonSchemaPath,
    })?.rubricHash;
  };
  const referred = hashOf({ $ref: path.relative(dir, sharedPath) });
  assert.match(referred ?? "", /^[0-9a-f]{64}$/u);
  assert.equal(referred, hashOf(definition));
  assert.notEqual(referred, hashOf({ ...definition, maxItems: 1 }));
});
