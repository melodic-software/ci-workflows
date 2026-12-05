import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { parseScopeKnowledgeBase } from "../../shared/scope-filter.ts";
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

  const featureBlocked = evaluateIntakeAdmission({
    title: "Add new dashboard mode",
    issueType: "Feature",
    labels: ["enhancement"],
    needsHuman: false,
    isHumanAuthor: true,
  });
  assert.equal(featureBlocked.admitted, false);
  assert.equal(featureBlocked.reason, "feature-requires-human-approval");

  const narrowBug = evaluateIntakeAdmission({
    title: "Fix null pointer in parser",
    issueType: "Bug",
    labels: ["bug"],
    needsHuman: false,
  });
  assert.equal(narrowBug.admitted, true);
});

test("bundled intake-triage prompt encodes strict fail-closed Q2 rules and stays under budget", () => {
  const promptPath = path.join(import.meta.dirname, "intake-triage.md");
  const manifestPath = path.join(
    import.meta.dirname,
    "intake-triage.manifest.json",
  );
  const prompt = readFileSync(promptPath, "utf8");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));

  assert.ok(
    Buffer.byteLength(prompt, "utf8") <= manifest.maxBytes,
    `intake-triage.md exceeds manifest maxBytes (${manifest.maxBytes})`,
  );
  assert.match(prompt, /Features NEVER auto-promote/u);
  assert.match(prompt, /needs-owner-decision/u);
  assert.match(prompt, /needs-exploration.*explored/u);
  assert.match(prompt, /needs-research.*researched/u);
  assert.match(prompt, /needs-prototype.*prototyped/u);
  assert.match(prompt, /Work status/u);
  assert.match(prompt, /Sub-issues/u);
  assert.match(prompt, /blockedBy/u);
});
