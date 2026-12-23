import assert from "node:assert/strict";
import test from "node:test";

import {
  parseTyConciseFindings,
  parseYamllintParsableFindings,
} from "./index.ts";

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
