import assert from "node:assert/strict";
import { test } from "node:test";

import { evaluatePolicyRatchets } from "#automation-core/checks";

import { resolveRunChecksOptions } from "../resolve-run-checks-options/resolve.ts";
import { runPolicyRatchets } from "./run.mjs";
import { withRepo } from "./test-repo.mjs";

const ONE_PARAM = "export function a(x) { return x; }\n";
const FOUR_PARAMS = "export function a(p, q, r, s) { return p + q + r + s; }\n";
const SIX_PARAMS =
  "export function a(p, q, r, s, t, u) { return p + q + r + s + t + u; }\n";

function automationJson(checks) {
  return JSON.stringify({ schemaVersion: 1, checks });
}

/** Run the check the way run-checks.yml wires it: `config-path` and `mode` are the resolved options. */
function runAsWorkflow(dir, configPath = "automation.json") {
  const opts = resolveRunChecksOptions({ rootDir: dir, configPath });
  return runPolicyRatchets({
    rootDir: dir,
    configPath: opts["config-path"],
    baseRef: "main",
    mode: opts["policy-ratchets-mode"],
  });
}

const HEAD_ADVISORY_EDITS = [
  ["checks.ratchets.mode", { ratchets: { maxParams: 3, mode: "advisory" } }],
  [
    "checks.runChecks.policyRatchetsMode",
    {
      ratchets: { maxParams: 3 },
      runChecks: { policyRatchetsMode: "advisory" },
    },
  ],
];

for (const [label, headChecks] of HEAD_ADVISORY_EDITS) {
  test(`a PR that sets ${label} to advisory still blocks on a base-blocking finding`, () => {
    withRepo(
      {
        "automation.json": automationJson({ ratchets: { maxParams: 3 } }),
        "src/a.mjs": ONE_PARAM,
      },
      {
        "automation.json": automationJson(headChecks),
        "src/a.mjs": FOUR_PARAMS,
      },
      (dir) => {
        const result = runAsWorkflow(dir);
        assert.equal(
          result.ok,
          false,
          "the head mode must not loosen the base",
        );
        assert.deepEqual(
          result.blockingFindings.map((f) => [f.rule, f.file]),
          [["max-params", "src/a.mjs"]],
        );
      },
    );
  });
}

for (const [label, baseChecks] of HEAD_ADVISORY_EDITS) {
  test(`a base that sets ${label} to advisory reports the finding without blocking`, () => {
    withRepo(
      { "automation.json": automationJson(baseChecks), "src/a.mjs": ONE_PARAM },
      { "src/a.mjs": FOUR_PARAMS },
      (dir) => {
        const result = runAsWorkflow(dir);
        assert.equal(result.ok, true, "the base advisory mode applies");
        assert.deepEqual(
          result.advisoryFindings
            .filter((f) => f.rule === "max-params")
            .map((f) => f.file),
          ["src/a.mjs"],
        );
      },
    );
  });
}

for (const [label, headChecks] of HEAD_ADVISORY_EDITS) {
  test(`a PR that adds automation.json with ${label} advisory to a base without one still blocks`, () => {
    withRepo(
      { "src/a.mjs": ONE_PARAM },
      {
        "automation.json": automationJson(headChecks),
        "src/a.mjs": SIX_PARAMS,
      },
      (dir) => {
        const result = runAsWorkflow(dir);
        assert.equal(result.ok, false, "the shipped defaults' mode applies");
        assert.deepEqual(
          result.blockingFindings.map((f) => [f.rule, f.file]),
          [["max-params", "src/a.mjs"]],
        );
      },
    );
  });
}

const ABSENT_CONFIG_PATH = "ci/automation.json";

test("the shipped-defaults floor under a probed base .github/automation.json takes that base's advisory mode", () => {
  withRepo(
    {
      ".github/automation.json": automationJson({
        ratchets: { maxParams: 9, mode: "advisory" },
      }),
      "src/a.mjs": ONE_PARAM,
    },
    { "src/a.mjs": SIX_PARAMS },
    (dir) => {
      const result = runAsWorkflow(dir, ABSENT_CONFIG_PATH);
      assert.equal(
        result.ok,
        true,
        "the base advisory mode applies to the floor",
      );
      assert.deepEqual(
        result.advisoryFindings
          .filter((f) => f.rule === "max-params")
          .map((f) => f.file),
        ["src/a.mjs"],
      );
    },
  );
});

test("the shipped-defaults floor keeps the base's auto mode when the head sets advisory", () => {
  withRepo(
    {
      ".github/automation.json": automationJson({ ratchets: { maxParams: 9 } }),
      "src/a.mjs": ONE_PARAM,
    },
    {
      ".github/automation.json": automationJson({
        ratchets: { maxParams: 9, mode: "advisory" },
      }),
      "src/a.mjs": SIX_PARAMS,
    },
    (dir) => {
      const result = runAsWorkflow(dir, ABSENT_CONFIG_PATH);
      assert.equal(result.ok, false);
      assert.deepEqual(
        result.blockingFindings.map((f) => [f.rule, f.file]),
        [["max-params", "src/a.mjs"]],
      );
    },
  );
});

test("the default config-path probes .github/automation.json without the shipped-defaults floor", () => {
  withRepo(
    {
      ".github/automation.json": automationJson({ ratchets: { maxParams: 9 } }),
      "src/a.mjs": ONE_PARAM,
    },
    { "src/a.mjs": SIX_PARAMS },
    (dir) => {
      const result = runAsWorkflow(dir);
      assert.equal(result.ok, true, "the repo's own maxParams 9 applies");
      assert.deepEqual(
        result.advisoryFindings.filter((f) => f.rule === "max-params"),
        [],
      );
    },
  );
});

test("a head that sets enforcing blocks on a finding the base mode leaves advisory", () => {
  withRepo(
    {
      "automation.json": automationJson({ ratchets: { maxParams: 3 } }),
      "src/a.mjs": FOUR_PARAMS,
    },
    {
      "automation.json": automationJson({
        ratchets: { maxParams: 3, mode: "enforcing" },
      }),
    },
    (dir) => {
      const result = runAsWorkflow(dir);
      assert.equal(result.ok, false, "the head can tighten the mode");
      assert.equal(result.mode, "enforcing", "the strictest mode is reported");
      assert.deepEqual(
        result.blockingFindings.map((f) => [f.rule, f.file]),
        [["max-params", "src/a.mjs"]],
      );
    },
  );
});

test("checks.runChecks.policyRatchetsMode takes precedence over checks.ratchets.mode", () => {
  withRepo(
    {
      "automation.json": automationJson({
        ratchets: { maxParams: 3, mode: "enforcing" },
        runChecks: { policyRatchetsMode: "advisory" },
      }),
      "src/a.mjs": FOUR_PARAMS,
    },
    {},
    (dir) => {
      const result = runAsWorkflow(dir);
      assert.equal(result.ok, true);
      assert.deepEqual(
        result.advisoryFindings
          .filter((f) => f.rule === "max-params")
          .map((f) => f.file),
        ["src/a.mjs"],
      );
    },
  );
});

for (const [label, headRatchets, calls] of [
  [
    "a head that keeps the ratchets is not evaluated again",
    { maxParams: 3 },
    1,
  ],
  ["a head that changes the ratchets is evaluated too", { maxParams: 2 }, 2],
]) {
  test(`with a changed file, ${label}`, () => {
    withRepo(
      {
        "automation.json": automationJson({ ratchets: { maxParams: 3 } }),
        "src/a.mjs": ONE_PARAM,
      },
      {
        "automation.json": automationJson({ ratchets: headRatchets }),
        "src/a.mjs": FOUR_PARAMS,
      },
      (dir) => {
        const evaluated = [];
        const result = runPolicyRatchets({
          rootDir: dir,
          baseRef: "main",
          engine: {
            source: "automation-core",
            cliPath: "",
            collectGitBinaryPaths: null,
            evaluatePolicyRatchets(input) {
              evaluated.push(input.ratchets.maxParams);
              return evaluatePolicyRatchets(input);
            },
          },
        });
        assert.equal(result.ok, false);
        assert.deepEqual(
          result.blockingFindings.map((f) => [f.rule, f.file]),
          [["max-params", "src/a.mjs"]],
        );
        assert.match(result.summaryMarkdown, /1 blocking ratchet violation/u);
        assert.equal(evaluated.length, calls);
      },
    );
  });
}
