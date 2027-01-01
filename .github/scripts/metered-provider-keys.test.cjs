"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { evaluate } = require("./actions-expression.cjs");
const { switchMatrixOutputs } = require("./switch-matrix-fixtures.cjs");
const { flattenSteps } = require("./workflow-steps.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const CORE = path.join(__dirname, "../actions/run-automation-core");
const load = (file) => import(pathToFileURL(path.join(CORE, file)).href);
const jobsOf = (file) =>
  parseWorkflow(fs.readFileSync(path.join(__dirname, "../workflows", file), "utf8")).jobs;

const SWITCH_VALUES = [
  [undefined, false],
  ["", false],
  ["false", false],
  ["True", false],
  ["true", true],
];

const reviewHasKey = (provider, env) => switchMatrixOutputs(provider, env)["code-has-primary-key"];

const switchedTo = (name, value) => (value === undefined ? {} : { [name]: value });

async function keyFor(credentialKind, env) {
  const { loadAdapterCredential } = await load("commands/adapter-credential.ts");
  const result = await loadAdapterCredential({
    providerId: "anthropic",
    credentialKind,
    model: "any",
    env,
  });
  return result.ok ? result.credential.value : "";
}

for (const [value, counts] of SWITCH_VALUES) {
  const shown = value === undefined ? "unset" : `"${value}"`;
  const verb = counts ? "uses" : "does not use";

  test(`an agent leg ${verb} ANTHROPIC_API_KEY while the switch is ${shown}`, async () => {
    const env = { ANTHROPIC_API_KEY: "paid-key", ...switchedTo("METERED_API_KEYS_ENABLED", value) };
    assert.equal(await keyFor("api-key", env), counts ? "paid-key" : "");
    assert.equal(
      await keyFor("api-key", { ...env, AGENT_CREDENTIAL: "own" }),
      counts ? "paid-key" : "own",
    );
  });

  test(`the credential checks count HAS_CLAUDE_KEY only when the key is used, switch ${shown}`, () => {
    const env = { HAS_CLAUDE_KEY: "true", ...switchedTo("METERED_ON", value) };
    assert.equal(reviewHasKey("claude", env), String(counts));
  });

  test(`a Claude subscription is used when its API key is not, switch ${value}`, async () => {
    const env = {
      ANTHROPIC_API_KEY: "paid-key",
      CLAUDE_CODE_OAUTH_TOKEN: "subscription",
      ...switchedTo("METERED_API_KEYS_ENABLED", value),
    };
    assert.equal(await keyFor("api-key", env), counts ? "paid-key" : "subscription");
    assert.equal(await keyFor("subscription", env), "subscription");
  });

  test(`credentials that are not provider API keys work with the switch ${value}`, async () => {
    const env = switchedTo("METERED_API_KEYS_ENABLED", value);
    for (const name of ["CLAUDE_CODE_OAUTH_TOKEN", "AGENT_CREDENTIAL"]) {
      assert.equal(await keyFor("subscription", { ...env, [name]: "x" }), "x");
    }
    const metered = switchedTo("METERED_ON", value);
    for (const name of ["HAS_OAUTH", "HAS_BYO"]) {
      const env = { ...metered, [name]: "true" };
      assert.equal(reviewHasKey("claude", env), "true", name);
    }
  });
}

test("only the step that installs the CLI reads the Claude API key without the switch", () => {
  const workflows = path.join(__dirname, "../workflows");
  const switchesOf = (file) =>
    Object.values(jobsOf(file) ?? {})
      .flatMap(({ steps }) => flattenSteps(steps))
      .filter(({ env }) => /secrets\.CLAUDE_API_KEY/u.test(JSON.stringify(env ?? {})))
      .map(({ name, env }) => [
        file,
        name,
        Object.keys(env).filter((key) => env[key] === `\${{ vars.METERED_API_KEYS_ENABLED }}`),
      ]);
  assert.deepEqual(
    fs
      .readdirSync(workflows)
      .filter((file) => file.endsWith(".yml"))
      .flatMap(switchesOf),
    [
      ["_execute-agent.yml", "Ensure provider CLI and credential", []],
      ["_execute-agent.yml", "Invoke headless agent adapter", ["METERED_API_KEYS_ENABLED"]],
      ["_resolve-pr-context.yml", "Check configured switches and credentials", ["METERED_ON"]],
    ],
  );
});

test("the agent step scopes each provider secret to its own provider and gates metered keys on METERED_API_KEYS_ENABLED", () => {
  const { env } = Object.values(jobsOf("_execute-agent.yml"))
    .flatMap(({ steps }) => flattenSteps(steps))
    .find(({ id }) => id === "adapter");
  assert.doesNotMatch(JSON.stringify(env), /CUSTOM_AGENT_TOKEN/u);
  const secrets = {
    CLAUDE_CODE_OAUTH_TOKEN: "claude-sub-val",
    FALLBACK_CLAUDE_CODE_OAUTH_TOKEN: "claude-fb-val",
    CODEX_AUTH_JSON: "codex-auth-val",
    OPENAI_API_KEY: "openai-key-val",
    GEMINI_API_KEY: "gemini-key-val",
  };
  const evalEnv = (provider, metered, stage = "ad-hoc", credentialKind = "subscription") =>
    Object.fromEntries(
      [
        "CLAUDE_CODE_OAUTH_TOKEN",
        "FALLBACK_CLAUDE_CODE_OAUTH_TOKEN",
        "CODEX_AUTH_JSON",
        "OPENAI_API_KEY",
        "GEMINI_API_KEY",
      ].map((key) => [
        key,
        evaluate(env[key], {
          secrets,
          inputs: { stage },
          vars: { METERED_API_KEYS_ENABLED: metered },
          steps: {
            prepare: { outputs: { provider } },
            opts: { outputs: { "credential-kind": credentialKind } },
          },
        }),
      ]),
    );
  assert.deepEqual(evalEnv("anthropic", "true"), {
    CLAUDE_CODE_OAUTH_TOKEN: "claude-sub-val",
    FALLBACK_CLAUDE_CODE_OAUTH_TOKEN: "claude-fb-val",
    CODEX_AUTH_JSON: "",
    OPENAI_API_KEY: "",
    GEMINI_API_KEY: "",
  });
  assert.deepEqual(evalEnv("openai", "false", "work-implementation", "subscription"), {
    CLAUDE_CODE_OAUTH_TOKEN: "",
    FALLBACK_CLAUDE_CODE_OAUTH_TOKEN: "",
    CODEX_AUTH_JSON: "codex-auth-val",
    OPENAI_API_KEY: "",
    GEMINI_API_KEY: "",
  });
  assert.deepEqual(evalEnv("openai", "false", "ad-hoc", "subscription"), {
    CLAUDE_CODE_OAUTH_TOKEN: "",
    FALLBACK_CLAUDE_CODE_OAUTH_TOKEN: "",
    CODEX_AUTH_JSON: "",
    OPENAI_API_KEY: "",
    GEMINI_API_KEY: "",
  });
  assert.deepEqual(evalEnv("openai", "true", "ad-hoc", "api-key"), {
    CLAUDE_CODE_OAUTH_TOKEN: "",
    FALLBACK_CLAUDE_CODE_OAUTH_TOKEN: "",
    CODEX_AUTH_JSON: "",
    OPENAI_API_KEY: "openai-key-val",
    GEMINI_API_KEY: "",
  });
  assert.deepEqual(evalEnv("google", "false"), {
    CLAUDE_CODE_OAUTH_TOKEN: "",
    FALLBACK_CLAUDE_CODE_OAUTH_TOKEN: "",
    CODEX_AUTH_JSON: "",
    OPENAI_API_KEY: "",
    GEMINI_API_KEY: "",
  });
  assert.deepEqual(evalEnv("google", "true"), {
    CLAUDE_CODE_OAUTH_TOKEN: "",
    FALLBACK_CLAUDE_CODE_OAUTH_TOKEN: "",
    CODEX_AUTH_JSON: "",
    OPENAI_API_KEY: "",
    GEMINI_API_KEY: "gemini-key-val",
  });

  const fallbackCtx = {
    secrets: {
      ...secrets,
      CLAUDE_API_KEY: "paid-claude-key",
      AGENT_CREDENTIAL: "other-vendor-byo",
    },
    inputs: { stage: "ad-hoc" },
    vars: { METERED_API_KEYS_ENABLED: "true" },
    steps: {
      prepare: { outputs: { provider: "anthropic", "provider-fallback-applied": "true" } },
      opts: { outputs: { "credential-kind": "api-key" } },
    },
  };
  assert.equal(evaluate(env.ANTHROPIC_API_KEY, fallbackCtx), "");
  assert.equal(evaluate(env.AGENT_CREDENTIAL, fallbackCtx), "");
  assert.equal(evaluate(env.CLAUDE_CODE_OAUTH_TOKEN, fallbackCtx), "claude-sub-val");
  assert.equal(evaluate(env.AUTOMATION_INVOKE_CREDENTIAL_KIND, fallbackCtx), "subscription");
});
