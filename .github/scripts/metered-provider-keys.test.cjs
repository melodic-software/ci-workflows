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
  ["codex", "HAS_OPENAI_KEY"],
  ["openai-compatible", "HAS_OPENAI_KEY"],
  ["gemini", "HAS_GEMINI_KEY"],
  ["claude", "HAS_CLAUDE_KEY"],
];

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

const switchedTo = (name, value) =>
  value === undefined ? {} : { [name]: value };

/** The key Claude Code would get for one agent leg. */
async function keyFor(credentialKind, env) {
  const { loadAdapterCredential } = await load(
    "commands/adapter-credential.ts",
  );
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
    const env = {
      ANTHROPIC_API_KEY: "paid-key",
      ...switchedTo("METERED_API_KEYS_ENABLED", value),
    };
    assert.equal(await keyFor("api-key", env), counts ? "paid-key" : "");
    assert.equal(
      await keyFor("api-key", { ...env, AGENT_CREDENTIAL: "own" }),
      counts ? "paid-key" : "own",
    );
  });

  for (const [provider, hasKey] of PAID_KEYS) {
    test(`the credential checks count ${hasKey} for ${provider} only when the key is used, switch ${shown}`, () => {
      const env = { [hasKey]: "true", ...switchedTo("METERED_ON", value) };
      assert.equal(reviewHasKey(provider, env), String(counts));
    });
  }

  test(`a Claude subscription is used when its API key is not, switch ${value}`, async () => {
    const env = {
      ANTHROPIC_API_KEY: "paid-key",
      CLAUDE_CODE_OAUTH_TOKEN: "subscription",
      ...switchedTo("METERED_API_KEYS_ENABLED", value),
    };
    assert.equal(
      await keyFor("api-key", env),
      counts ? "paid-key" : "subscription",
    );
    assert.equal(await keyFor("subscription", env), "subscription");
  });

  test(`credentials that are not provider API keys work with the switch ${value}`, async () => {
    const env = switchedTo("METERED_API_KEYS_ENABLED", value);
    for (const name of ["CLAUDE_CODE_OAUTH_TOKEN", "AGENT_CREDENTIAL"]) {
      assert.equal(await keyFor("subscription", { ...env, [name]: "x" }), "x");
    }
    const metered = switchedTo("METERED_ON", value);
    for (const [provider, name] of [
      ["claude", "HAS_OAUTH"],
      ["codex", "HAS_BYO"],
      ["gemini", "HAS_BYO"],
      ["custom-command", "HAS_CUSTOM"],
    ]) {
      const env = { ...metered, [name]: "true" };
      assert.equal(reviewHasKey(provider, env), "true", provider);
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
        "_resolve-pr-context.yml",
        "Check configured switches and credentials",
        ["METERED_ON"],
      ],
    ],
  );
});

test("the agent step gets no key of another provider", () => {
  const { env } = Object.values(jobsOf("_execute-agent.yml"))
    .flatMap(({ steps }) => steps ?? [])
    .find(({ id }) => id === "adapter");
  assert.doesNotMatch(
    JSON.stringify(env),
    /OPENAI_API_KEY|GEMINI_API_KEY|CUSTOM_AGENT_TOKEN/u,
  );
});
