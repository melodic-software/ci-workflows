import assert from "node:assert/strict";
import { test } from "node:test";

import { normalizeArchitectureScanOutput } from "./disclosure-filter.ts";

test("scan output that is not an object gives an empty result", () => {
  const empty = { proposals: [], gaps: [], harnessProblems: [] };
  for (const raw of [undefined, null, "text", [{ proposals: [] }]]) {
    assert.deepEqual(normalizeArchitectureScanOutput(raw), empty);
  }
});

test("a proposal gets defaults for what is missing, and other entries are left out", () => {
  const { proposals } = normalizeArchitectureScanOutput({
    proposals: [null, "text", ["list"], {}, { category: "unknown", priority: "urgent", title: 7 }],
  });
  const defaults = {
    title: "",
    summary: "",
    rationale: "",
    targetPaths: [],
    evidence: [],
    acceptanceCriteria: [],
    category: "coupling",
    securitySensitive: false,
  };
  assert.deepEqual(proposals, [defaults, defaults]);
});

test("a proposal is read from either spelling of its keys", () => {
  const common = { title: "T", summary: "S", rationale: "R", evidence: ["e", " ", 1] };
  const expected = {
    title: "T",
    summary: "S",
    rationale: "R",
    targetPaths: ["src/a.ts"],
    evidence: ["e"],
    acceptanceCriteria: ["done"],
    outOfScope: ["rest"],
    category: "security",
    priority: "high",
    securitySensitive: true,
    partition: "core",
  };
  const { proposals, gaps, harnessProblems } = normalizeArchitectureScanOutput(
    {
      proposals: [
        {
          ...common,
          target_paths: ["src/a.ts"],
          acceptance_criteria: ["done"],
          out_of_scope: ["rest"],
          category: "security",
          priority: "high",
          security_sensitive: true,
        },
        {
          ...common,
          targetPaths: ["src/a.ts"],
          acceptanceCriteria: ["done"],
          outOfScope: ["rest"],
          category: "security",
          priority: "high",
          securitySensitive: true,
        },
      ],
      gaps: ["gap"],
      harnessProblems: ["problem"],
    },
    "core",
  );
  assert.deepEqual(proposals, [expected, expected]);
  assert.deepEqual([gaps, harnessProblems], [["gap"], ["problem"]]);
});
