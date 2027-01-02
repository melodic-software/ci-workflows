import assert from "node:assert/strict";
import { test } from "node:test";

import { findDemandEnvironment } from "./find-demand-environment.mjs";

const REVIEWED = {
  protection_rules: [{ type: "required_reviewers", reviewers: [{ type: "User" }] }],
};

async function find({
  environment = REVIEWED,
  baseRef = "main",
  isRequired = true,
  token = "token",
  pull = { base: { ref: baseRef, repo: { default_branch: "main" } } },
} = {}) {
  const warnings = [];
  const read = async (value) => {
    if (value instanceof Error) throw value;
    return value;
  };
  const found = await findDemandEnvironment({
    get: async (route) => {
      assert.equal(route, "/repos/acme/demo/environments/merge-approval");
      return read(environment);
    },
    readPull: () => read(pull),
    repository: "acme/demo",
    token,
    warn: (message) => warnings.push(message),
    isStatusRequired: (params) => {
      assert.deepEqual(params, { repository: "acme/demo", baseRef, token });
      return isRequired;
    },
  });
  return { found, warnings };
}

const failure = (status) => Object.assign(new Error(`HTTP ${status}`), { status });

test("a reviewed environment in front of the required status is used", async () => {
  assert.deepEqual(await find(), { found: "merge-approval", warnings: [] });
});

for (const [name, setup] of [
  ["the environment does not exist", { environment: failure(404) }],
  ["the environment has no reviewer", { environment: { protection_rules: [] } }],
  ["the rules do not require the status", { isRequired: false }],
  ["the base is not the default branch", { baseRef: "release" }],
  ["the job has no token", { token: "" }],
]) {
  test(`the label holds the pull request when ${name}`, async () => {
    assert.deepEqual(await find(setup), { found: "", warnings: [] });
  });
}

for (const [name, setup] of [
  ["environment", { environment: failure(403) }],
  ["pull request", { pull: failure(500) }],
]) {
  test(`the label holds the pull request with a warning when the ${name} is unreadable`, async () => {
    const { found, warnings } = await find(setup);
    assert.equal(found, "");
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /a label holds the pull request.*actions: read/u);
  });
}
