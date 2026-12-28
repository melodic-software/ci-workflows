import assert from "node:assert/strict";
import test from "node:test";

import { type ReviewLane, reduceReviewLane } from "./reduce-lane.ts";

const RATE_LIMITED = {
  leg: "primary",
  result: "failure",
  failureClass: "rate-limit",
  handoff: true,
};
const LANES: readonly ReviewLane[] = ["code-review", "security-review"];

for (const lane of LANES) {
  for (const result of ["failure", "cancelled"]) {
    for (const partitions of [["p01"], ["p01", "p02"]]) {
      test(`${lane} fails when its fallback ends ${result} without a failure class on ${partitions.length} partition(s)`, () => {
        const failureClasses = Object.fromEntries(partitions.map((id) => [id, "rate-limit"]));
        const reduced = reduceReviewLane(lane, [RATE_LIMITED, { leg: "fallback", result }], {
          partitions: partitions.map((partitionId) => ({
            id: partitionId.slice(1),
            partitionId,
          })),
          codexFallback: {
            codePartitionFailureClasses: failureClasses,
            securityPartitionFailureClasses: failureClasses,
          },
        });
        assert.equal(reduced.pipelineOutcome, "fail");
        assert.equal(reduced.shouldSetFailed, true);
      });
    }
  }
}
