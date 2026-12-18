import assert from "node:assert/strict";
import { test } from "node:test";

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

/** Run the check the way run-checks.yml wires it: the mode input is the resolved `policy-ratchets-mode`. */
function runAsWorkflow(dir) {
  const opts = resolveRunChecksOptions({
    rootDir: dir,
    configPath: "automation.json",
  });
  return runPolicyRatchets({
    rootDir: dir,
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
