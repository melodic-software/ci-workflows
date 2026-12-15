import assert from "node:assert/strict";
import { test } from "node:test";

import { reducePrPipelineVerdicts } from "./verdict-reducer.ts";

const SHA = "a".repeat(40);

/** @param {string | undefined} specMode */
function reduceFailingSpec(specMode) {
  return reducePrPipelineVerdicts({
    headSha: SHA,
    ctxResult: "success",
    stage: "all",
    runCodeReview: false,
    runSecurityReview: false,
    runSpecVerify: true,
    specEnabled: true,
    specSkip: false,
    ...(specMode === undefined ? {} : { specMode }),
    shards: [],
    expectedCoverageMode: "full",
    specResult: "success",
    specArtifactData: {
      head_sha: SHA,
      verdict: "fail",
      criteria_checked: [
        {
          status: "unverifiable",
          exit_code: -1,
          proof_command: "bash t.sh",
        },
      ],
    },
  });
}

test("factory reducer: advisory spec mode reports a spec failure without failing the verdict", () => {
  const advisory = reduceFailingSpec("advisory");
  assert.equal(advisory.specStatus, "fail");
  assert.equal(advisory.pipelineOutcome, "pass");
  assert.equal(advisory.shouldSetFailed, false);
  assert.deepEqual(advisory.failureReasons, []);
  assert.equal(advisory.advisoryReasons.length, 1);
  assert.match(
    advisory.advisoryReasons[0] ?? "",
    /\(advisory: does not block\)$/u,
  );
});

test("factory reducer: enforcing and unset spec modes still fail the verdict", () => {
  for (const blocking of [
    reduceFailingSpec("enforcing"),
    reduceFailingSpec(undefined),
  ]) {
    assert.equal(blocking.specStatus, "fail");
    assert.equal(blocking.pipelineOutcome, "fail");
    assert.equal(blocking.shouldSetFailed, true);
    assert.deepEqual(blocking.advisoryReasons, []);
    assert.ok(blocking.failureReasons.length > 0);
  }
});
