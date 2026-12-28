"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const path = require("node:path");
const { test } = require("node:test");

const CANARY = "melodic-software/ci-workflows";
const SANDBOX = "melodic-software/pr-pipeline-sandbox";
const SHA = "a".repeat(40);
const ALLOWED = {
  TARGET_REPOSITORY: SANDBOX,
  TARGET_REF: SHA,
  CALLER_REPOSITORY: CANARY,
  CALLER_EVENT: "push",
  CALLER_REF: "refs/heads/main",
  DEFAULT_BRANCH: "main",
};

function check(overrides) {
  const { status, stdout } = spawnSync("bash", [path.join(__dirname, "check.sh")], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, ...ALLOWED, ...overrides },
  });
  return { status, stdout };
}

function assertRefused(overrides) {
  const { status, stdout } = check(overrides);
  assert.equal(status, 1, JSON.stringify(overrides));
  assert.match(stdout, /^::error title=Checkout target refused::.+ Fix: .+\n$/u);
}

test("the canary reads its sandbox from the default branch", () => {
  for (const CALLER_EVENT of ["push", "workflow_dispatch"])
    assert.deepEqual(check({ CALLER_EVENT }), { status: 0, stdout: "" });
});

test("a caller without a foreign target passes on every event", () => {
  for (const CALLER_EVENT of ["pull_request", "merge_group", "push", "schedule"])
    for (const TARGET_REPOSITORY of ["", "o/r"]) {
      const overrides = { TARGET_REPOSITORY, TARGET_REF: "", CALLER_REPOSITORY: "o/r" };
      assert.equal(check({ ...overrides, CALLER_EVENT }).status, 0, CALLER_EVENT);
    }
});

test("the sandbox is refused on every event but push and workflow_dispatch", () => {
  for (const CALLER_EVENT of [
    "pull_request",
    "pull_request_target",
    "merge_group",
    "schedule",
    "workflow_run",
    "",
  ])
    assertRefused({ CALLER_EVENT });
});

test("the sandbox is refused off the default branch", () => {
  for (const CALLER_REF of ["refs/heads/topic", "refs/tags/main", "refs/pull/1/merge", "main", ""])
    assertRefused({ CALLER_REF });
  assertRefused({ CALLER_REF: "refs/heads/", DEFAULT_BRANCH: "" });
});

test("any other repository is refused, whoever calls", () => {
  for (const TARGET_REPOSITORY of [
    "melodic-software/standards",
    "attacker/pr-pipeline-sandbox",
    `${SANDBOX}-copy`,
    `${SANDBOX}\n`,
  ])
    assertRefused({ TARGET_REPOSITORY });
  assertRefused({ CALLER_REPOSITORY: "o/r" });
  assertRefused({ CALLER_REPOSITORY: "o/r", TARGET_REPOSITORY: CANARY });
});

test("the sandbox needs a full commit SHA, and the calling repository takes no ref", () => {
  for (const TARGET_REF of ["", "main", SHA.slice(1), `${SHA}\n`, SHA.toUpperCase()])
    assertRefused({ TARGET_REF });
  assertRefused({ TARGET_REPOSITORY: "" });
  assertRefused({ TARGET_REPOSITORY: CANARY });
});
