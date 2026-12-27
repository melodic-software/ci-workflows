"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { parseWorkflow } = require("../../scripts/workflow-yaml.cjs");
const { PINNED_BASE_URL, expectedBaseUrl, settingsProblem } = require("./managed-settings.cjs");

const PINNED = {
  apiKeyHelper: "",
  allowManagedHooksOnly: true,
  env: { ANTHROPIC_BASE_URL: PINNED_BASE_URL },
  permissions: { disableBypassPermissionsMode: "disable" },
};

function runCli(settings, loopbackBaseUrl = "") {
  return spawnSync(process.execPath, [path.join(__dirname, "managed-settings.cjs")], {
    env: {
      SETTINGS: typeof settings === "string" ? settings : JSON.stringify(settings),
      LOOPBACK_BASE_URL: loopbackBaseUrl,
    },
    encoding: "utf8",
  });
}

test("expectedBaseUrl defaults to the Anthropic API pin and accepts only exact loopback origins", () => {
  assert.deepEqual(expectedBaseUrl(""), { baseUrl: PINNED_BASE_URL });
  assert.deepEqual(expectedBaseUrl("  "), { baseUrl: PINNED_BASE_URL });
  assert.deepEqual(expectedBaseUrl("http://127.0.0.1:47100"), {
    baseUrl: "http://127.0.0.1:47100",
  });
  assert.deepEqual(expectedBaseUrl("http://[::1]:47100"), {
    baseUrl: "http://[::1]:47100",
  });
  for (const invalid of [
    "http://localhost:47100",
    "https://127.0.0.1:47100",
    "http://127.0.0.1:0",
    "http://127.0.0.1:47100/v1",
    "not a url",
  ]) {
    assert.match(expectedBaseUrl(invalid).problem ?? "", /is not exactly/u, invalid);
  }
});

test("settingsProblem accepts pinned settings and rejects missing or relaxed pins", () => {
  assert.equal(settingsProblem(PINNED, PINNED_BASE_URL), null);
  assert.equal(
    settingsProblem(
      { ...PINNED, allowManagedHooksOnly: undefined, disableAllHooks: true },
      PINNED_BASE_URL,
    ),
    null,
  );
  assert.match(settingsProblem({}, PINNED_BASE_URL) ?? "", /apiKeyHelper/u);
  assert.match(
    settingsProblem(
      { ...PINNED, env: { ANTHROPIC_BASE_URL: "https://proxy.example" } },
      PINNED_BASE_URL,
    ) ?? "",
    /ANTHROPIC_BASE_URL/u,
  );
  assert.match(
    settingsProblem(
      { ...PINNED, permissions: { disableBypassPermissionsMode: "enable" } },
      PINNED_BASE_URL,
    ) ?? "",
    /disableBypassPermissionsMode/u,
  );
  assert.match(
    settingsProblem({ ...PINNED, allowManagedHooksOnly: false }, PINNED_BASE_URL) ?? "",
    /allowManagedHooksOnly nor disableAllHooks/u,
  );
});

test("managed-settings CLI accepts action.yml defaults and rejects malformed JSON", () => {
  const action = parseWorkflow(fs.readFileSync(path.join(__dirname, "action.yml"), "utf8"));
  assert.equal(runCli(action.inputs.settings.default).status, 0);
  const bad = runCli("{not-json");
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /^::error title=apply-claude-managed-settings::settings is not JSON$/mu);
});
