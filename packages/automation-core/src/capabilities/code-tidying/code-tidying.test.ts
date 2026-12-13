import assert from "node:assert/strict";
import test from "node:test";
import { classifyTidyCandidates } from "./index.ts";

test("classifyTidyCandidates safeguards protected public exports", () => {
  const plan = classifyTidyCandidates([
    { kind: "unused-file", path: "src/old.ts", confidence: "high" },
    {
      kind: "unused-export",
      path: "src/index.ts",
      symbolName: "publicApi",
      confidence: "high",
      protectedExport: true,
    },
    {
      kind: "dead-branch",
      path: "src/helper.ts",
      confidence: "uncertain",
    },
  ]);

  assert.equal(plan.safeToDelete.length, 1);
  assert.equal(plan.protectedSkipped.length, 1);
  assert.equal(plan.manualReviewRequired.length, 1);
});
