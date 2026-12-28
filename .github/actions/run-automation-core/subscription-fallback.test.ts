import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { executeCommandAsync } from "./cli.ts";
import { captureStderr, makeTemporaryDirectory, withEnv } from "./test-helpers.ts";

const API_KEY = "made-up-api-key-value";
const TOKEN = "made-up-subscription-value";
const OTHER_TOKEN = "made-up-other-value";
const CREDENTIALS = [
  "AGENT_CREDENTIAL",
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CUSTOM_AGENT_TOKEN",
  "FALLBACK_CLAUDE_CODE_OAUTH_TOKEN",
  "GEMINI_API_KEY",
  "METERED_API_KEYS_ENABLED",
  "OPENAI_API_KEY",
];
const stopped = (status: number, text: string) => ({
  type: "result",
  subtype: "success",
  is_error: true,
  api_error_status: status,
  result: text,
});
const DONE = { type: "result", subtype: "success", num_turns: 1, result: "ok" };

interface Setup {
  readonly credentialKind: string;
  readonly env: Readonly<Record<string, string>>;
  readonly payload?: Readonly<Record<string, string | boolean>>;
  readonly result?: object | readonly object[];
}

async function signIn(setup: Setup) {
  const cleared = Object.fromEntries(CREDENTIALS.map((name) => [name, undefined]));
  const { result, log } = await withEnv({ ...cleared, ...setup.env }, () =>
    captureStderr(() => invoke(setup)),
  );
  return { ...result, notices: log.match(/^::notice::.*$/gmu) ?? [], log };
}

async function invoke(setup: Setup) {
  const tmp = makeTemporaryDirectory("subscription-fallback-");
  const promptPath = path.join(tmp, "prompt.md");
  writeFileSync(promptPath, "Review.");
  const runs: Readonly<Record<string, string | undefined>>[] = [];
  const { outputs } = await executeCommandAsync({
    command: "invoke-agent-adapter",
    workspaceDir: tmp,
    stage: "code-review",
    runProcess: async (_command, _args, options) => {
      runs.push(options.env);
      const events = Array.isArray(setup.result) ? setup.result : [setup.result ?? DONE];
      return {
        exitCode: setup.result === undefined || setup.result === DONE ? 0 : 1,
        stdout: events.map((event) => JSON.stringify(event)).join("\n"),
        stderr: "",
        timedOut: false,
      };
    },
    payload: {
      providerId: "claude",
      credentialKind: setup.credentialKind,
      promptPath,
      outputDir: path.join(tmp, "out"),
      workingDir: tmp,
      ...setup.payload,
    },
  });
  return { outputs, runs };
}

for (const [name, env] of [
  ["no API key", {}],
  ["a blank API key", { ANTHROPIC_API_KEY: " " }],
  ["its API key switched off", { ANTHROPIC_API_KEY: API_KEY }],
] as const) {
  test(`an api-key run with ${name} uses the subscription token`, async () => {
    const { outputs, runs, notices, log } = await signIn({
      credentialKind: "api-key",
      env: { ...env, CLAUDE_CODE_OAUTH_TOKEN: TOKEN },
    });
    assert.equal(outputs.outcome, "success");
    assert.equal(outputs.credential, "CLAUDE_CODE_OAUTH_TOKEN");
    assert.equal(runs.length, 1);
    assert.equal(runs[0]?.CLAUDE_CODE_OAUTH_TOKEN, TOKEN);
    assert.equal(runs[0]?.ANTHROPIC_API_KEY, undefined);
    assert.equal(notices.length, 1);
    assert.match(notices[0] ?? "", /CLAUDE_API_KEY was not passed/u);
    assert.equal(log.includes(TOKEN), false);
  });
}

for (const [name, result, failureClass, handoffReason] of [
  ["that works", DONE, "", ""],
  ["that is rejected", stopped(401, "401 unauthorized"), "auth", "auth"],
  [
    "that is out of credit",
    stopped(400, "Credit balance is too low"),
    "credit-stop",
    "credit-stop",
  ],
] as const) {
  test(`an api-key run with an API key ${name} uses only that key`, async () => {
    const { outputs, runs, notices } = await signIn({
      credentialKind: "api-key",
      env: {
        ANTHROPIC_API_KEY: API_KEY,
        CLAUDE_CODE_OAUTH_TOKEN: TOKEN,
        METERED_API_KEYS_ENABLED: "true",
      },
      payload: { fallbackReady: true },
      result,
    });
    assert.equal(outputs["failure-class"] ?? "", failureClass);
    assert.equal(outputs["handoff-reason"] ?? "", handoffReason);
    assert.equal(String(outputs.handoff), String(handoffReason !== ""));
    assert.equal(outputs.credential, "ANTHROPIC_API_KEY");
    assert.equal(runs.length, 1);
    assert.equal(runs[0]?.ANTHROPIC_API_KEY, API_KEY);
    assert.equal(runs[0]?.CLAUDE_CODE_OAUTH_TOKEN, undefined);
    assert.deepEqual(notices, []);
  });
}

test("an api-key run on the subscription token hands off at a limit", async () => {
  const { outputs, runs } = await signIn({
    credentialKind: "api-key",
    env: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN },
    payload: { fallbackReady: true, harness: "claude-code" },
    result: [
      {
        type: "rate_limit_event",
        rate_limit_info: { status: "rejected", rateLimitType: "five_hour", resetsAt: 1767225600 },
      },
      stopped(429, "429 too many requests"),
    ],
  });
  assert.equal(runs.length, 1);
  assert.equal(outputs.credential, "CLAUDE_CODE_OAUTH_TOKEN");
  assert.equal(String(outputs.handoff), "true");
  assert.equal(outputs["handoff-reason"], "limit-stop");
});

test("an api-key run uses a credential of the caller's own first", async () => {
  const { runs, notices } = await signIn({
    credentialKind: "api-key",
    env: { AGENT_CREDENTIAL: OTHER_TOKEN, CLAUDE_CODE_OAUTH_TOKEN: TOKEN },
  });
  assert.equal(runs[0]?.ANTHROPIC_API_KEY, OTHER_TOKEN);
  assert.deepEqual(notices, []);
});

test("a subscription run never gets the API key", async () => {
  const { outputs, runs, notices } = await signIn({
    credentialKind: "subscription",
    env: { ANTHROPIC_API_KEY: API_KEY, CLAUDE_CODE_OAUTH_TOKEN: TOKEN },
  });
  assert.equal(outputs.outcome, "success");
  assert.equal(Object.values(runs[0] ?? {}).includes(API_KEY), false);
  assert.deepEqual(notices, []);
});

const REFUSED: readonly [string, Setup][] = [
  ["an api-key run with no credential", { credentialKind: "api-key", env: {} }],
  [
    "an api-key run with a blank subscription token",
    { credentialKind: "api-key", env: { CLAUDE_CODE_OAUTH_TOKEN: " " } },
  ],
  [
    "a subscription run with only an API key",
    { credentialKind: "subscription", env: { ANTHROPIC_API_KEY: API_KEY } },
  ],
  [
    "a fallback run with only the first subscription token",
    { credentialKind: "fallback", env: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN } },
  ],
  [
    "an api-key run with only the fallback token",
    {
      credentialKind: "api-key",
      env: { FALLBACK_CLAUDE_CODE_OAUTH_TOKEN: OTHER_TOKEN },
    },
  ],
  [
    "an api-key run that names its own secret",
    {
      credentialKind: "api-key",
      env: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN },
      payload: { secretName: "MY_KEY" },
    },
  ],
  [
    "an api-key run that names its own variable",
    {
      credentialKind: "api-key",
      env: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN },
      payload: { credentialEnvVar: "MY_KEY" },
    },
  ],
];

for (const [name, setup] of REFUSED) {
  test(`${name} fails at sign-in`, async () => {
    const { outputs, runs, notices } = await signIn(setup);
    assert.equal(outputs.outcome, "failure");
    assert.equal(outputs["failure-class"], "auth");
    assert.equal(outputs["harness-problems"], "");
    assert.equal(runs.length, 0);
    assert.deepEqual(notices, []);
  });
}

for (const [providerId, harness, model, availabilityVar] of [
  ["openai", "codex", "gpt-5.4", "HAS_CODEX_CREDENTIAL"],
  ["google", "gemini", "gemini-2.5-pro", "HAS_GEMINI_CREDENTIAL"],
] as const) {
  test(`fail-soft provider fallback switches ${providerId}/${harness} to claude-code when secret is unset and Claude subscription is present`, async () => {
    const tmp = makeTemporaryDirectory(`provider-fallback-${harness}-`);
    writeFileSync(
      path.join(tmp, "automation.json"),
      JSON.stringify({
        schemaVersion: 1,
        execution: {
          harnesses: ["claude-code", harness],
          stages: {
            "ad-hoc": { harness, model },
          },
        },
      }),
      "utf8",
    );

    const { result: adapterRes, log: adapterLog } = await withEnv(
      {
        [availabilityVar]: "false",
        HAS_CLAUDE_FALLBACK_CREDENTIAL: "true",
      },
      async () =>
        captureStderr(async () =>
          executeCommandAsync({
            command: "resolve-adapter",
            workspaceDir: tmp,
            stage: "ad-hoc",
          }),
        ),
    );
    assert.equal(adapterRes.outputs.provider, "anthropic");
    assert.equal(adapterRes.outputs.harness, "claude-code");
    assert.equal(adapterRes.outputs["provider-fallback-applied"], "true");
    assert.equal(adapterRes.outputs["fallback-from-provider"], providerId);
    assert.match(adapterRes.outputs.model ?? "", /^(?:haiku|sonnet|opus|claude-)/u);
    assert.match(adapterLog, new RegExp(`::notice::.*${providerId}.*claude-code`, "u"));

    const { outputs, runs, notices } = await signIn({
      credentialKind: "api-key",
      env: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN },
      payload: { providerId, harness, model },
    });
    assert.equal(outputs.outcome, "success");
    assert.equal(outputs.credential, "CLAUDE_CODE_OAUTH_TOKEN");
    assert.equal(runs.length, 1);
    assert.equal(runs[0]?.CLAUDE_CODE_OAUTH_TOKEN, TOKEN);
    assert.equal(notices.length, 1);
    assert.match(notices[0] ?? "", new RegExp(`${providerId}.*claude-code`, "u"));

    const noCreds = await signIn({
      credentialKind: "api-key",
      env: {},
      payload: { providerId, harness, model },
    });
    assert.equal(noCreds.outputs.outcome, "failure");
    assert.equal(noCreds.outputs["failure-class"], "auth");
    assert.equal(noCreds.runs.length, 0);

    const breakerDisabled = await signIn({
      credentialKind: "api-key",
      env: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN, ANTHROPIC_PROVIDER_DISABLED: "true" },
      payload: { providerId, harness, model },
    });
    assert.equal(breakerDisabled.outputs.outcome, "failure");
    assert.equal(breakerDisabled.outputs["failure-class"], "auth");
    assert.equal(breakerDisabled.runs.length, 0);
  });
}

test("provider fallback enforces execution.harnesses allowlist, refuses ANTHROPIC_PROVIDER_DISABLED, never leaks AGENT_CREDENTIAL to Anthropic, and gates metered-only google", async () => {
  const codexOnlyDir = makeTemporaryDirectory("provider-fallback-codex-only-");
  writeFileSync(
    path.join(codexOnlyDir, "automation.json"),
    JSON.stringify({
      schemaVersion: 1,
      execution: {
        defaultHarness: "codex",
        harnesses: ["codex"],
        stages: { "ad-hoc": { harness: "codex", model: "gpt-5.4" } },
      },
    }),
    "utf8",
  );
  const promptPath = path.join(codexOnlyDir, "prompt.md");
  writeFileSync(promptPath, "Inspect.");
  const disallowedInvoke = await withEnv(
    {
      CLAUDE_CODE_OAUTH_TOKEN: TOKEN,
      OPENAI_API_KEY: undefined,
      CODEX_AUTH_JSON: undefined,
      AGENT_CREDENTIAL: undefined,
      METERED_API_KEYS_ENABLED: undefined,
    },
    () =>
      executeCommandAsync({
        command: "invoke-agent-adapter",
        workspaceDir: codexOnlyDir,
        stage: "ad-hoc",
        runProcess: async () => {
          throw new Error("must not launch disallowed claude-code");
        },
        payload: {
          providerId: "openai",
          harness: "codex",
          model: "gpt-5.4",
          credentialKind: "api-key",
          promptPath,
          outputDir: path.join(codexOnlyDir, "out"),
          workingDir: codexOnlyDir,
        },
      }),
  );
  assert.equal(disallowedInvoke.outputs.outcome, "failure");
  assert.equal(disallowedInvoke.outputs["failure-class"], "auth");

  const googleOnlyDir = makeTemporaryDirectory("provider-fallback-google-only-");
  writeFileSync(
    path.join(googleOnlyDir, "automation.json"),
    JSON.stringify({
      schemaVersion: 1,
      execution: {
        defaultHarness: "gemini",
        harnesses: ["gemini"],
      },
    }),
    "utf8",
  );
  const googlePrompt = path.join(googleOnlyDir, "prompt.md");
  writeFileSync(googlePrompt, "Inspect.");
  const googleByoGateOff = await withEnv(
    {
      AGENT_CREDENTIAL: "AIzaSyByoKeyShouldBeBlockedWhenMeteredOff",
      GEMINI_API_KEY: undefined,
      CLAUDE_CODE_OAUTH_TOKEN: undefined,
      METERED_API_KEYS_ENABLED: "false",
    },
    () =>
      executeCommandAsync({
        command: "invoke-agent-adapter",
        workspaceDir: googleOnlyDir,
        stage: "ad-hoc",
        runProcess: async () => {
          throw new Error(
            "must not bill google AGENT_CREDENTIAL when METERED_API_KEYS_ENABLED != true",
          );
        },
        payload: {
          providerId: "google",
          harness: "gemini",
          model: "gemini-2.5-pro",
          credentialKind: "subscription",
          promptPath: googlePrompt,
          outputDir: path.join(googleOnlyDir, "out"),
          workingDir: googleOnlyDir,
        },
      }),
  );
  assert.equal(googleByoGateOff.outputs.outcome, "failure");
  assert.equal(googleByoGateOff.outputs["failure-class"], "auth");

  const byoNotSentToClaude = await signIn({
    credentialKind: "subscription",
    env: { AGENT_CREDENTIAL: "AIzaSyOtherVendorSecret", METERED_API_KEYS_ENABLED: "false" },
    payload: { providerId: "google", harness: "gemini", model: "gemini-2.5-pro" },
  });
  assert.equal(byoNotSentToClaude.outputs.outcome, "failure");
  assert.equal(byoNotSentToClaude.outputs["failure-class"], "auth");
  assert.equal(byoNotSentToClaude.runs.length, 0);

  const fallbackLegDir = makeTemporaryDirectory("ad-hoc-fallback-leg-");
  const fallbackPrompt = path.join(fallbackLegDir, "prompt.md");
  writeFileSync(fallbackPrompt, "Inspect.");
  let seenSettings: Record<string, unknown> = {};
  let seenArgs: readonly string[] = [];
  for (const nonClaudeModel of ["gpt-5.4", "o3"]) {
    const fallbackLeg = await withEnv(
      { FALLBACK_CLAUDE_CODE_OAUTH_TOKEN: OTHER_TOKEN, CLAUDE_CODE_OAUTH_TOKEN: undefined },
      () =>
        executeCommandAsync({
          command: "invoke-agent-adapter",
          workspaceDir: fallbackLegDir,
          stage: "ad-hoc",
          runProcess: async (_cmd, args) => {
            seenArgs = args;
            const idx = args.indexOf("--settings");
            if (idx >= 0) {
              const { readFileSync } = await import("node:fs");
              seenSettings = JSON.parse(readFileSync(args[idx + 1] ?? "", "utf8")) as Record<
                string,
                unknown
              >;
            }
            return {
              exitCode: 0,
              stdout: `${JSON.stringify(DONE)}\n`,
              stderr: "",
              timedOut: false,
            };
          },
          payload: {
            providerId: "claude",
            credentialKind: "fallback",
            model: nonClaudeModel,
            blockOutsideReads: false,
            promptPath: fallbackPrompt,
            outputDir: path.join(fallbackLegDir, `out-${nonClaudeModel}`),
            workingDir: fallbackLegDir,
          },
        }),
    );
    assert.equal(fallbackLeg.outputs.outcome, "success");
    assert.equal(
      (seenSettings.permissions as { blockReadsOutsideWorkingDirectories?: boolean } | undefined)
        ?.blockReadsOutsideWorkingDirectories,
      true,
    );
    assert.equal(seenArgs[seenArgs.indexOf("--model") + 1], "sonnet");
  }

  const trustedDir = makeTemporaryDirectory("resolve-adapter-trusted-");
  for (const [provider, harness, availVar] of [
    ["openai", "codex", "HAS_CODEX_CREDENTIAL"],
    ["google", "gemini", "HAS_GEMINI_CREDENTIAL"],
  ] as const) {
    const kept = await withEnv(
      {
        AUTOMATION_PROVIDER: provider,
        AUTOMATION_ALLOWED_HARNESSES: JSON.stringify(["claude-code", harness]),
        [availVar]: "true",
        HAS_CLAUDE_FALLBACK_CREDENTIAL: "true",
      },
      () =>
        executeCommandAsync({
          command: "resolve-adapter",
          workspaceDir: trustedDir,
          stage: "ad-hoc",
          allowWorkspaceOverride: false,
        }),
    );
    assert.equal(kept.outputs.provider, provider);
    assert.equal(kept.outputs.harness, harness);

    const fellBack = await withEnv(
      {
        AUTOMATION_PROVIDER: provider,
        AUTOMATION_ALLOWED_HARNESSES: JSON.stringify(["claude-code", harness]),
        [availVar]: "false",
        HAS_CLAUDE_FALLBACK_CREDENTIAL: "true",
      },
      () =>
        captureStderr(() =>
          executeCommandAsync({
            command: "resolve-adapter",
            workspaceDir: trustedDir,
            stage: "ad-hoc",
            allowWorkspaceOverride: false,
          }),
        ),
    );
    assert.equal(fellBack.result.outputs.provider, "anthropic");
    assert.equal(fellBack.result.outputs.harness, "claude-code");
    assert.equal(fellBack.result.outputs["provider-fallback-applied"], "true");
  }
});
