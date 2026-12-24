import assert from "node:assert/strict";
import test from "node:test";

import {
  evaluateStaticAnalysisRatchet,
  parseGolangciJsonFindings,
  parseKnipJsonFindings,
  parseVultureTextFindings,
  type StaticAnalysisFinding,
} from "./index.ts";

function finding(
  code: string,
  overrides: Partial<StaticAnalysisFinding> = {},
): StaticAnalysisFinding {
  return {
    tool: "ruff",
    file: "src/app.py",
    line: 1,
    code,
    message: code,
    ...overrides,
  };
}

function compare(
  baseFindings: readonly StaticAnalysisFinding[],
  findings: readonly StaticAnalysisFinding[],
  maxFindings?: number,
) {
  return evaluateStaticAnalysisRatchet({
    tool: "ruff",
    findings,
    baseFindings,
    changedFiles: ["src/app.py"],
    mode: "auto",
    ...(maxFindings === undefined ? {} : { maxFindings }),
  });
}

test("auto mode blocks a new rule that replaces an old one in the same file", () => {
  const result = compare([finding("E501"), finding("E501")], [finding("E501"), finding("S608")]);
  assert.deepEqual(
    result.blockingFindings.map(({ code }) => code),
    ["S608"],
  );
  assert.ok(result.remedy.includes("  src/app.py [S608]: 0 before, 1 now"));
  assert.match(result.summaryMarkdown, /\[S608\]: 0 before, 1 now/u);
});

test("auto mode passes a finding whose line and measured value changed", () => {
  const result = compare(
    [finding("C901", { line: 5, message: "too complex (20 > 10)" })],
    [finding("C901", { line: 50, message: "too complex (13 > 10)" })],
  );
  assert.equal(result.ok, true);
  assert.equal(result.advisoryFindings.length, 1);
  assert.deepEqual(result.remedy, []);
});

const measured = (subject: string, value: number, line: number) =>
  finding("C901", { line, measure: { subject, value } });

test("auto mode blocks only the finding whose measure rose for the same subject", () => {
  const result = compare(
    [measured("parse", 30, 5), measured("render", 20, 50)],
    [measured("render", 21, 5), measured("parse", 30, 50)],
  );
  assert.deepEqual(
    result.blockingFindings.map(({ line }) => line),
    [5],
  );
  assert.ok(
    result.remedy.includes("  src/app.py:5 [C901]: render was 20 before, render is 21 now"),
  );
  assert.match(result.remedy.join("\n"), /Fix: simplify .*\nNot a fix: /u);
});

test("auto mode compares by value when a subject takes over the name of another", () => {
  const base = [measured("run", 20, 5), measured("runV2", 40, 50)];
  const legacy = measured("runLegacy", 20, 5);
  assert.equal(compare(base, [legacy, measured("run", 40, 50)]).ok, true);
  assert.equal(compare(base, [legacy, measured("run", 41, 50)]).ok, false);
  assert.equal(compare(base, [measured("run", 40, 50)]).ok, false);
  assert.ok(
    compare(base, [measured("run", 35, 5), measured("small", 18, 50)]).remedy.includes(
      "  src/app.py:5 [C901]: run was 20 before, run is 35 now",
    ),
  );
});

test("auto mode keeps apart the values of findings that moved with the same source line", () => {
  const main = (file: string, value: number) => ({
    ...measured("main", value, 1),
    file,
    sourceLine: "def main():",
  });
  const result = evaluateStaticAnalysisRatchet({
    tool: "ruff",
    baseFindings: [main("a.py", 40), main("b.py", 20)],
    findings: [main("api.py", 20), main("worker.py", 40)],
    mode: "auto",
  });
  assert.equal(result.ok, true, result.remedy.join("\n"));
});

test("auto mode keeps a finding in an unchanged file advisory", () => {
  const result = compare([], [finding("S608", { file: "src/other.py" })]);
  assert.equal(result.ok, true);
  assert.equal(result.advisoryFindings.length, 1);
});

test("a ceiling block names the total to reach", () => {
  const unchanged = [finding("E501"), finding("E501")];
  const result = compare(unchanged, unchanged, 1);
  assert.equal(result.blockingFindings.length, 2);
  assert.match(result.remedy.join("\n"), /2 findings in total.*is 1/u);
  assert.match(result.remedy.join("\n"), /until the total is 1 or less/u);
});

test("the golangci code names the rule inside a linter that has several", () => {
  const codes = parseGolangciJsonFindings(
    JSON.stringify({
      Issues: [
        { FromLinter: "staticcheck", Text: "SA1019: x is deprecated" },
        { FromLinter: "gocyclo", Text: "cyclomatic complexity 17 is high" },
        { FromLinter: "errcheck", Text: "Error return value is not checked" },
      ],
    }),
  ).map(({ code }) => code);
  assert.deepEqual(codes, ["staticcheck/SA1019", "gocyclo", "errcheck"]);
});

test("the vulture code names the kind of dead code, never the name in it", () => {
  const codes = parseVultureTextFindings(
    [
      "a.py:1: unused import 'os' (90% confidence)",
      "a.py:4: unreachable code after 'return' (100% confidence)",
      "a.py:6: unsatisfiable 'if' condition (100% confidence)",
      "a.py:9: redundant if-condition (100% confidence)",
      "a.py:17: unreachable 'else' block (100% confidence)",
    ].join("\n"),
  ).map(({ code }) => code);
  assert.deepEqual(codes, [
    "unused-import",
    "unreachable-code",
    "unsatisfiable-condition",
    "redundant-if-condition",
    "unreachable-block",
  ]);
});

test("the knip parser keeps every category knip reports, including unknown ones", () => {
  const findings = parseKnipJsonFindings(
    JSON.stringify({
      issues: [
        {
          file: "package.json",
          owners: [{ name: "@example/team" }],
          subpaths: [{ name: "#lib" }],
          catalog: [{ name: "left-pad" }],
          catalogReferences: [{ name: "right-pad" }],
          cycles: [[{ name: "a.ts", line: 3 }, { name: "b.ts" }]],
          laterCategory: [{ name: "x" }],
        },
      ],
    }),
  );
  assert.deepEqual(
    findings.map(({ code, message }) => [code, message]),
    [
      ["subpaths", "subpaths: #lib"],
      ["catalog", "catalog: left-pad"],
      ["catalogReferences", "catalogReferences: right-pad"],
      ["cycles", "cycles: a.ts, b.ts"],
      ["laterCategory", "laterCategory: x"],
    ],
  );
});
