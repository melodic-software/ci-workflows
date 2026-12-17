"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const CORE = path.join(__dirname, "../actions/run-automation-core");
const load = (file) => import(pathToFileURL(path.join(CORE, file)).href);
const jobsOf = (file) =>
  parseWorkflow(
    fs.readFileSync(path.join(__dirname, "../workflows", file), "utf8"),
  ).jobs;

const SWITCH_VALUES = [
  [undefined, false],
  ["", false],
  ["false", false],
  ["True", false],
  ["true", true],
];
const PAID_KEYS = [
  ["codex", "OPENAI_API_KEY", "HAS_OPENAI_KEY"],
  ["openai-compatible", "OPENAI_API_KEY", "HAS_OPENAI_KEY"],
  ["gemini", "GEMINI_API_KEY", "HAS_GEMINI_KEY"],
  ["claude", "ANTHROPIC_API_KEY", "HAS_CLAUDE_KEY"],
];
const KINDS = ["api-key", "subscription", "primary", "fallback"];

/** Runs a script the way its workflow step does and returns the step's outputs. */
function outputsOf(args, env) {
  const file = path.join(makeTemporaryDirectory("metered-keys-"), "out.txt");
  execFileSync("bash", args, {
    env: {
      PATH: process.env.PATH,
      GITHUB_OUTPUT: file,
      ORG_ON: "true",
      REPO_ON: "true",
      ...env,
    },
  });
  return Object.fromEntries(
    fs
      .readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .map((line) => line.split(/=(.*)/su).slice(0, 2)),
  );
}

const reviewHasKey = (provider, env) =>
  outputsOf([path.join(__dirname, "automation-pr-switch-matrix.sh")], {
    CODE_PROV: provider,
    SEC_PROV: provider,
    SPEC_PROV: provider,
    ...env,
  })["code-has-primary-key"];

const STAGE_SWITCH_SCRIPT = path.join(
  __dirname,
  "../actions/check-agent-switches/evaluate.ts",
);

const stageHasKey = (provider, env) => {
  const step = jobsOf("run-agent-stage.yml")["resolve-stage"].steps.find(
    ({ id }) => id === "switches",
  );
  assert.equal(step.uses, "$/.github/actions/check-agent-switches");
  const unset = Object.fromEntries(
    Object.keys(step.env).map((name) => [name, ""]),
  );
  const file = path.join(makeTemporaryDirectory("metered-keys-"), "out.txt");
  execFileSync(process.execPath, [STAGE_SWITCH_SCRIPT], {
    env: {
      PATH: process.env.PATH,
      GITHUB_OUTPUT: file,
      ...unset,
      ORG_ON: "true",
      REPO_ON: "true",
      PROVIDER: provider,
      ...env,
    },
  });
  return Object.fromEntries(
    fs
      .readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .map((line) => line.split(/=(.*)/su).slice(0, 2)),
  )["has-primary-credential"];
};

const switchedTo = (name, value) =>
  value === undefined ? {} : { [name]: value };

/** The key the CLI would get for one agent leg. */
async function keyFor(provider, credentialKind, env) {
  const { loadAdapterCredential } = await load(
    "commands/adapter-credential.ts",
  );
  const result = await loadAdapterCredential({
    providerId: provider === "claude" ? "anthropic" : provider,
    harnessId: provider === "claude" ? "claude-code" : provider,
    defaultAuthMode: "metered-api-key",
    credentialKind,
    model: "any",
    env,
  });
  return result.ok ? result.credential.value : "";
}

for (const [value, counts] of SWITCH_VALUES) {
  for (const [provider, keyName, hasKey] of PAID_KEYS) {
    const shown = value === undefined ? "unset" : `"${value}"`;
    const verb = counts ? "uses" : "does not use";

    test(`an agent leg ${verb} ${keyName} for ${provider} while the switch is ${shown}`, async () => {
      for (const kind of provider === "claude" ? ["api-key"] : KINDS) {
        const env = {
          [keyName]: "paid-key",
          ...switchedTo("METERED_API_KEYS_ENABLED", value),
        };
        assert.equal(
          await keyFor(provider, kind, env),
          counts ? "paid-key" : "",
          kind,
        );
        assert.equal(
          await keyFor(provider, kind, { ...env, AGENT_CREDENTIAL: "own" }),
          counts ? "paid-key" : "own",
          kind,
        );
      }
    });

    test(`the credential checks count ${hasKey} for ${provider} only when the key is used, switch ${shown}`, () => {
      const env = { [hasKey]: "true", ...switchedTo("METERED_ON", value) };
      assert.equal(stageHasKey(provider, env), String(counts));
      assert.equal(reviewHasKey(provider, env), String(counts));
    });
  }

  test(`the CLI is installed for a paid key only while the switch allows it, switch ${value}`, async () => {
    const { resolveProviderCliInstall } = await load("resolve-provider-cli.ts");
    const manifest = JSON.parse(
      fs.readFileSync(path.join(CORE, "provider-cli-manifest.json"), "utf8"),
    );
    for (const [provider, hasKey] of [
      ["codex", "HAS_OPENAI_KEY"],
      ["gemini", "HAS_GEMINI_KEY"],
    ]) {
      const { action } = resolveProviderCliInstall(manifest, provider, {
        [hasKey]: "true",
        ...switchedTo("METERED_API_KEYS_ENABLED", value),
      });
      assert.equal(action, counts ? "install" : "skip", provider);
    }
  });

  test(`a Claude subscription is used when its API key is not, switch ${value}`, async () => {
    const env = {
      ANTHROPIC_API_KEY: "paid-key",
      CLAUDE_CODE_OAUTH_TOKEN: "subscription",
      ...switchedTo("METERED_API_KEYS_ENABLED", value),
    };
    assert.equal(
      await keyFor("claude", "api-key", env),
      counts ? "paid-key" : "subscription",
    );
    assert.equal(await keyFor("claude", "subscription", env), "subscription");
  });

  test(`credentials that are not provider API keys work with the switch ${value}`, async () => {
    const env = switchedTo("METERED_API_KEYS_ENABLED", value);
    for (const [provider, name] of [
      ["claude", "CLAUDE_CODE_OAUTH_TOKEN"],
      ["codex", "AGENT_CREDENTIAL"],
      ["gemini", "AGENT_CREDENTIAL"],
      ["custom-command", "CUSTOM_AGENT_TOKEN"],
      ["ollama", "OLLAMA_API_KEY"],
      ["vllm", "VLLM_API_KEY"],
    ]) {
      const kind = provider === "claude" ? "subscription" : undefined;
      assert.equal(await keyFor(provider, kind, { ...env, [name]: "x" }), "x");
    }
    const metered = switchedTo("METERED_ON", value);
    for (const [provider, name] of [
      ["claude", "HAS_OAUTH"],
      ["codex", "HAS_BYO"],
      ["gemini", "HAS_BYO"],
      ["custom-command", "HAS_CUSTOM"],
    ]) {
      const env = { ...metered, [name]: "true" };
      assert.equal(stageHasKey(provider, env), "true", provider);
      assert.equal(reviewHasKey(provider, env), "true", provider);
    }
    for (const provider of ["ollama", "vllm"]) {
      const env = { ...metered, HAS_OPENAI_KEY: "true" };
      assert.equal(stageHasKey(provider, env), "true", provider);
    }
  });
}

test("every step that gets a provider API key also gets the switch", () => {
  const workflows = path.join(__dirname, "../workflows");
  const switchesOf = (file) =>
    Object.values(jobsOf(file) ?? {})
      .flatMap(({ steps }) => steps ?? [])
      .filter(({ env }) =>
        /secrets\.(?:OPENAI|GEMINI)_API_KEY/u.test(JSON.stringify(env ?? {})),
      )
      .map(({ name, env }) => [
        file,
        name,
        Object.keys(env).filter(
          (key) => env[key] === `\${{ vars.METERED_API_KEYS_ENABLED }}`,
        ),
      ]);
  assert.deepEqual(
    fs
      .readdirSync(workflows)
      .filter((file) => file.endsWith(".yml"))
      .flatMap(switchesOf),
    [
      [
        "_execute-agent.yml",
        "Ensure provider CLI and credential",
        ["METERED_API_KEYS_ENABLED"],
      ],
      [
        "_execute-agent.yml",
        "Invoke headless agent adapter",
        ["METERED_API_KEYS_ENABLED"],
      ],
      [
        "_resolve-pr-context.yml",
        "Check configured switches and credentials",
        ["METERED_ON"],
      ],
      [
        "run-agent-stage.yml",
        "Evaluate credential and lane switches",
        ["METERED_ON"],
      ],
    ],
  );
});

test("the agent step gets a paid key only while the switch is on", () => {
  const { env } = Object.values(jobsOf("_execute-agent.yml"))
    .flatMap(({ steps }) => steps ?? [])
    .find(({ id }) => id === "adapter");
  for (const name of ["OPENAI_API_KEY", "GEMINI_API_KEY"]) {
    assert.equal(
      env[name],
      `\${{ vars.METERED_API_KEYS_ENABLED == 'true' && secrets.${name} || '' }}`,
    );
  }
});
