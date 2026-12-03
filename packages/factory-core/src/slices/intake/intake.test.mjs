import assert from "node:assert/strict";
import { test } from "node:test";

import { parseScopeKnowledgeBase } from "../sweep/index.mjs";
import {
  evaluateIntakeAdmission,
  filterAllowedTriageLabels,
} from "./index.mjs";

test("filterAllowedTriageLabels blocks governance labels and unallowlisted labels", () => {
  const accepted = filterAllowedTriageLabels(
    [
      "agent-ready",
      "work-class: feature",
      "status: triaged",
      "bug",
      "priority: high",
      "nonexistent-repo-label",
      "bug",
    ],
    {
      allowedLabels: [
        "bug",
        "priority: high",
        "agent-ready",
        "work-class: feature",
      ],
      existingRepoLabels: ["bug", "priority: high", "agent-ready"],
    },
  );
  assert.deepEqual(accepted, ["bug", "priority: high"]);
});

test("evaluateIntakeAdmission enforces CONWIP high-water, out-of-scope KB, and unconditional bypass", () => {
  const scopeEntries = parseScopeKnowledgeBase({
    "SCOPE.md": "## Out of Scope\n- legacy telemetry adapter rewrite\n",
  });

  const declined = evaluateIntakeAdmission({
    title: "Legacy telemetry adapter rewrite",
    body: "Please rewrite legacy telemetry adapter",
    labels: ["enhancement"],
    needsHuman: false,
    isHumanAuthor: true,
    scopeEntries,
  });
  assert.equal(declined.admitted, false);

  const throttledBot = evaluateIntakeAdmission({
    title: "Minor lint cleanup",
    labels: ["lint"],
    needsHuman: false,
    conwipEnabled: true,
    readyQueueCount: 25,
    conwipHighWater: 25,
  });
  assert.equal(throttledBot.admitted, false);
  assert.equal(throttledBot.bypassedBackpressure, false);

  const humanBypass = evaluateIntakeAdmission({
    title: "Human request",
    labels: [],
    needsHuman: false,
    isHumanAuthor: true,
    conwipEnabled: true,
    readyQueueCount: 30,
    conwipHighWater: 25,
  });
  assert.equal(humanBypass.admitted, true);
  assert.equal(humanBypass.bypassedBackpressure, true);

  const mainRedBypass = evaluateIntakeAdmission({
    title: "Main red fix",
    labels: ["main-red"],
    needsHuman: false,
    conwipEnabled: true,
    readyQueueCount: 30,
    conwipHighWater: 25,
  });
  assert.equal(mainRedBypass.admitted, true);
  assert.equal(mainRedBypass.bypassedBackpressure, true);
});
