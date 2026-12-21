"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { readOptInProperty } = require("./read-property.cjs");

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

async function invoke({
  eventName = "schedule",
  propertyResult = [],
  variableResult = null,
  env = {},
} = {}) {
  const outputs = {};
  const notices = [];
  const infos = [];
  const failures = [];
  const requests = [];

  const github = {
    request: async (route, params) => {
      requests.push({ route, params });
      if (route === "GET /repos/{owner}/{repo}/properties/values") {
        if (propertyResult instanceof Error) throw propertyResult;
        return { data: propertyResult };
      }
      if (route === "GET /repos/{owner}/{repo}/actions/variables/{name}") {
        if (variableResult instanceof Error) throw variableResult;
        return { data: variableResult };
      }
      throw new Error(`unexpected route: ${route}`);
    },
  };

  const core = {
    info: (message) => infos.push(message),
    notice: (message) => notices.push(message),
    setOutput: (name, value) => {
      outputs[name] = value;
    },
    setFailed: (message) => failures.push(message),
  };

  const context = {
    eventName,
    repo: { owner: "personal-user", repo: "my-repo" },
  };

  await readOptInProperty({
    github,
    context,
    core,
    env: { OPT_IN_PROPERTY: "link-check-online", ...env },
  });

  return { outputs, notices, infos, failures, requests };
}

test("non-scheduled events run unconditionally without API calls", async () => {
  const { outputs, failures, requests } = await invoke({
    eventName: "workflow_dispatch",
  });
  assert.deepEqual(outputs, { run: "true" });
  assert.deepEqual(failures, []);
  assert.deepEqual(requests, []);
});

test("empty opt-in-property fails on schedule", async () => {
  const { outputs, failures, requests } = await invoke({
    env: { OPT_IN_PROPERTY: "" },
  });
  assert.deepEqual(outputs, {});
  assert.equal(failures.length, 1);
  assert.match(failures[0], /opt-in-property/u);
  assert.deepEqual(requests, []);
});

test("HTTP 404 on custom properties returns run=false with structured notice when no fallback is configured", async () => {
  const { outputs, notices, failures, requests } = await invoke({
    propertyResult: httpError(404, "Not Found"),
  });
  assert.deepEqual(outputs, { run: "false" });
  assert.deepEqual(failures, []);
  assert.equal(requests.length, 1);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /custom-properties-unavailable/u);
  assert.match(notices[0], /404/u);
  assert.match(notices[0], /link-check-online/u);
});

for (const message of [
  "Custom properties are only available for repositories owned by an organization",
  "Resource not accessible by integration",
  "Feature not available on this plan",
]) {
  test(`HTTP 403 feature-unavailable (${message}) returns run=false with structured notice`, async () => {
    const { outputs, notices, failures } = await invoke({
      propertyResult: httpError(403, message),
    });
    assert.deepEqual(outputs, { run: "false" });
    assert.deepEqual(failures, []);
    assert.equal(notices.length, 1);
    assert.match(notices[0], /custom-properties-unavailable/u);
    assert.match(notices[0], /403/u);
  });
}

test("falls back to pre-resolved FALLBACK_VALUE when custom properties return 404 or 403", async () => {
  const enabled = await invoke({
    propertyResult: httpError(404, "Not Found"),
    env: { FALLBACK_VALUE: "true" },
  });
  assert.deepEqual(enabled.outputs, { run: "true" });
  assert.equal(enabled.requests.length, 1);
  assert.equal(enabled.notices.length, 1);
  assert.match(enabled.notices[0], /fallback-value/u);

  const disabled = await invoke({
    propertyResult: httpError(
      403,
      "Custom properties are not enabled for this repository",
    ),
    env: { FALLBACK_VALUE: "false", FALLBACK_VARIABLE: "LINK_CHECK_ONLINE" },
  });
  assert.deepEqual(disabled.outputs, { run: "false" });
  assert.equal(disabled.requests.length, 1);
  assert.equal(disabled.notices.length, 1);
});

test("falls back to repository variable API when FALLBACK_VARIABLE is configured", async () => {
  const enabled = await invoke({
    propertyResult: httpError(404, "Not Found"),
    variableResult: { name: "LINK_CHECK_ONLINE", value: "true" },
    env: { FALLBACK_VARIABLE: "LINK_CHECK_ONLINE" },
  });
  assert.deepEqual(enabled.outputs, { run: "true" });
  assert.equal(enabled.requests.length, 2);
  assert.deepEqual(enabled.requests[1], {
    route: "GET /repos/{owner}/{repo}/actions/variables/{name}",
    params: {
      owner: "personal-user",
      repo: "my-repo",
      name: "LINK_CHECK_ONLINE",
    },
  });
  assert.match(enabled.notices[0], /LINK_CHECK_ONLINE/u);

  const disabled = await invoke({
    propertyResult: httpError(404, "Not Found"),
    variableResult: { name: "LINK_CHECK_ONLINE", value: "false" },
    env: { FALLBACK_VARIABLE: "LINK_CHECK_ONLINE" },
  });
  assert.deepEqual(disabled.outputs, { run: "false" });
  assert.match(disabled.notices[0], /LINK_CHECK_ONLINE/u);

  const missingVar = await invoke({
    propertyResult: httpError(404, "Not Found"),
    variableResult: httpError(404, "Not Found"),
    env: { FALLBACK_VARIABLE: "LINK_CHECK_ONLINE" },
  });
  assert.deepEqual(missingVar.outputs, { run: "false" });
  assert.deepEqual(missingVar.failures, []);
  assert.match(missingVar.notices[0], /LINK_CHECK_ONLINE/u);
});

test("unexpected HTTP 403 rate-limit/auth errors and HTTP 500 still reject", async () => {
  await assert.rejects(
    invoke({
      propertyResult: httpError(403, "API rate limit exceeded"),
    }),
    /API rate limit exceeded/u,
  );
  await assert.rejects(
    invoke({
      propertyResult: httpError(500, "Internal Server Error"),
    }),
    /Internal Server Error/u,
  );
  await assert.rejects(
    invoke({
      propertyResult: new Error("403"),
    }),
    /403/u,
  );
});

test("action.yml declares fallback and token inputs within maxActionInputs limit", () => {
  const actionYml = fs.readFileSync(path.join(__dirname, "action.yml"), "utf8");
  assert.match(actionYml, /fallback-variable:/u);
  assert.match(actionYml, /fallback-value:/u);
  assert.match(actionYml, /^\s{2}token:/mu);
  assert.match(
    actionYml,
    /github-token:\s*\$\{\{\s*inputs\.token \|\| github\.token\s*\}\}/u,
  );
  assert.match(actionYml, /FALLBACK_VARIABLE:/u);
  assert.match(actionYml, /FALLBACK_VALUE:/u);
  const inputsBlock = actionYml.split(/^inputs:\r?\n/mu)[1].split(/^\S/mu)[0];
  const inputCount = [...inputsBlock.matchAll(/^ {2}[a-z0-9-]+:/gmu)].length;
  assert.ok(inputCount <= 7, `expected <= 7 inputs, got ${inputCount}`);
});
