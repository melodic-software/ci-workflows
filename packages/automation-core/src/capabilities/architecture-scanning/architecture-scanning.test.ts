import assert from "node:assert/strict";
import test from "node:test";
import { evaluateArchitectureBoundaries } from "./index.ts";

test("architecture scanner detects cross-slice imports, deep traversals, and oversized files", () => {
  const result = evaluateArchitectureBoundaries({
    importEdges: [
      {
        sourcePath:
          "packages/automation-core/src/capabilities/work-triage/a.ts",
        targetSpecifier: "../research/b.ts",
        line: 3,
      },
      {
        sourcePath: "packages/automation-core/src/shared/runtime/x.ts",
        targetSpecifier: `${["..", "..", ".."].join("/")}/factory-core/src/index.mjs`,
        line: 8,
      },
      {
        sourcePath:
          "packages/automation-core/src/capabilities/work-triage/c.ts",
        targetSpecifier: "#shared/kernel/index.ts",
        line: 1,
      },
    ],
    moduleSizes: [
      { path: "packages/automation-core/src/big.ts", lineCount: 412 },
      { path: "packages/automation-core/src/small.ts", lineCount: 120 },
    ],
  });

  assert.equal(result.passed, false);
  assert.equal(result.violations.length, 4);
  assert.equal(result.violations[0]?.rule, "cross-slice-import");
});
