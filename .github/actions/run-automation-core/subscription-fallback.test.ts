import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { executeCommandAsync } from "./cli.ts";

const { makeTemporaryDirectory } = createRequire(import.meta.url)(
  "../../scripts/temporary-directories.cjs",
);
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
  "OPENAI_API_KEY",
];
const DONE = { type: "result", subtype: "success", num_turns: 1, result: "ok" };

interface Setup {
  readonly credentialKind: string;
  readonly env: Readonly<Record<string, string>>;
  readonly payload?: Readonly<Record<string, string>>;
  readonly result?: object;
}

async function signIn(t: TestContext, setup: Setup) {
  const saved = new Map(CREDENTIALS.map((name) => [name, process.env[name]]));
  const write = process.stderr.write;
  t.after(() => {
    process.stderr.write = write;
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  for (const name of CREDENTIALS) delete process.env[name];
  Object.assign(process.env, setup.env);
  let log = "";
  process.stderr.write = ((chunk: string | Uint8Array) => {
    log += String(chunk);
    return true;
  }) as typeof process.stderr.write;

  const tmp: string = makeTemporaryDirectory("subscription-fallback-", t);
  const promptPath = path.join(tmp, "prompt.md");
  writeFileSync(promptPath, "Review.");
  const runs: Readonly<Record<string, string | undefined>>[] = [];
  const { outputs } = await executeCommandAsync({
    command: "invoke-agent-adapter",
    workspaceDir: tmp,
    stage: "code-review",
    runProcess: async (_command, _args, options) => {
      runs.push(options.env);
      return {
        exitCode: setup.result === undefined ? 0 : 1,
        stdout: JSON.stringify(setup.result ?? DONE),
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
  process.stderr.write = write;
  return { outputs, runs, notices: log.match(/^::notice::.*$/gmu) ?? [], log };
}

for (const [name, env] of [
  ["no API key", {}],
  ["a blank API key", { ANTHROPIC_API_KEY: " " }],
] as const) {
  test(`an api-key run with ${name} uses the subscription token`, async (t) => {
    const { outputs, runs, notices, log } = await signIn(t, {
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

test("an api-key run uses the API key it was passed, even when it is rejected", async (t) => {
  const rejected = {
    type: "result",
    subtype: "success",
    is_error: true,
    api_error_status: 401,
    result: "401 unauthorized",
  };
  for (const result of [undefined, rejected]) {
    const { outputs, runs, notices } = await signIn(t, {
      credentialKind: "api-key",
      env: { ANTHROPIC_API_KEY: API_KEY, CLAUDE_CODE_OAUTH_TOKEN: TOKEN },
      ...(result === undefined ? {} : { result }),
    });
    assert.equal(outputs.outcome, result === undefined ? "success" : "failure");
    assert.equal(outputs.credential, "ANTHROPIC_API_KEY");
    assert.equal(runs.length, 1);
    assert.equal(runs[0]?.ANTHROPIC_API_KEY, API_KEY);
    assert.equal(runs[0]?.CLAUDE_CODE_OAUTH_TOKEN, undefined);
    assert.deepEqual(notices, []);
  }
});

test("an api-key run uses a credential of the caller's own first", async (t) => {
  const { runs, notices } = await signIn(t, {
    credentialKind: "api-key",
    env: { AGENT_CREDENTIAL: OTHER_TOKEN, CLAUDE_CODE_OAUTH_TOKEN: TOKEN },
  });
  assert.equal(runs[0]?.ANTHROPIC_API_KEY, OTHER_TOKEN);
  assert.deepEqual(notices, []);
});

test("a subscription run never gets the API key", async (t) => {
  const { outputs, runs, notices } = await signIn(t, {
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
  ...["codex", "gemini"].map((providerId): [string, Setup] => [
    `an api-key run of ${providerId}`,
    {
      credentialKind: "api-key",
      env: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN },
      payload: { providerId },
    },
  ]),
  [
    "an api-key run of Claude in another harness",
    {
      credentialKind: "api-key",
      env: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN },
      payload: { harness: "opencode" },
    },
  ],
  [
    "an api-key run of another provider in Claude Code",
    {
      credentialKind: "api-key",
      env: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN },
      payload: { providerId: "codex", harness: "claude-code" },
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
  test(`${name} fails at sign-in`, async (t) => {
    const { outputs, runs, notices } = await signIn(t, setup);
    assert.equal(outputs.outcome, "failure");
    assert.equal(outputs["failure-class"], "auth");
    assert.equal(runs.length, 0);
    assert.deepEqual(notices, []);
  });
}
