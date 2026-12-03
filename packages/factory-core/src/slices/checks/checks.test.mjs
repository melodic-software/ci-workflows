import assert from "node:assert/strict";
import { test } from "node:test";

import { DEFAULT_PARALLEL_CHECK_IDS, evaluateChecksOutcome } from "./index.mjs";

test("DEFAULT_PARALLEL_CHECK_IDS lists the 12 concurrent read-only checks", () => {
  assert.equal(DEFAULT_PARALLEL_CHECK_IDS.length, 12);
});

test("evaluateChecksOutcome passes when all checks succeed or skip and fails closed on failure", () => {
  const pass = evaluateChecksOutcome({
    configPath: ".factory.json",
    outcomes: {
      typos: "success",
      markdown: "skipped",
      shellcheck: "",
    },
  });
  assert.equal(pass.outcome, "success");
  assert.deepEqual(pass.failedChecks, []);
  assert.equal(pass.report.status, "pass");
  assert.match(pass.summaryMarkdown, /### Factory Stage: `factory-checks/u);

  const fail = evaluateChecksOutcome({
    outcomes: {
      typos: "success",
      markdown: "failure",
      gitleaks: "cancelled",
    },
  });
  assert.equal(fail.outcome, "failure");
  assert.deepEqual(fail.failedChecks, ["markdown", "gitleaks"]);
  assert.equal(fail.report.status, "fail");
  assert.equal(fail.report.findings?.length, 2);
});
