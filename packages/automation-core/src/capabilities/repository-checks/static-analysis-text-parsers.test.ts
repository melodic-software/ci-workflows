import assert from "node:assert/strict";
import test from "node:test";

import {
  parseBiomeJsonFindings,
  parseTyConciseFindings,
  parseYamllintParsableFindings,
} from "./index.ts";

test("a Biome finding carries the line, and the message or the rule name when Biome gives none", () => {
  const location = { path: "src/a.js", start: { line: 3, column: 1 } };
  const category = "lint/suspicious/noDebugger";
  const message = "This is an unexpected use of the debugger statement.";
  assert.deepEqual(
    parseBiomeJsonFindings(
      JSON.stringify({
        diagnostics: [
          { severity: "error", category, message, location },
          { severity: "error", category, location: { path: "src/a.js" } },
          { severity: "error", category, location: null },
        ],
      }),
    ),
    [
      { tool: "biome", file: "src/a.js", line: 3, code: category, message },
      { tool: "biome", file: "src/a.js", code: category, message: category },
      { tool: "biome", file: "unknown", code: category, message: category },
    ],
  );
});

test("ty lines without a separated message are skipped, and a blank code or line 0 falls back", () => {
  assert.deepEqual(
    parseTyConciseFindings(
      [
        "a.py:1:1: error[x]no-space",
        "a.py:1:1: error[x]",
        "a.py:1:1: error[x]   ",
        ":1:1: error[x] no file",
        "a.py:0:1: warning[ ]\tblank code",
      ].join("\n"),
    ),
    [{ tool: "ty", file: "a.py", code: "ty", message: "blank code" }],
  );
});

test("yamllint lines without a separated message and rule are skipped, and line 0 is dropped", () => {
  assert.deepEqual(
    parseYamllintParsableFindings(
      [
        "a.yml:1:1: [error]no-space (rule)",
        "a.yml:1:1: [error]",
        "a.yml:1:1: [error] message(rule)",
        "a.yml:1:1: [error] (rule)",
        "a.yml:1:1: [error] message ( )",
        "a.yml:0:1: [warning]\tmessage\t(rule)",
      ].join("\r\n"),
    ),
    [{ tool: "yamllint", file: "a.yml", code: "rule", message: "message" }],
  );
});
