import assert from "node:assert/strict";
import { test } from "node:test";

import {
  DEFAULT_PARALLEL_CHECK_IDS,
  evaluateBidiUnicode,
  evaluateCantFailTests,
  evaluateChecksOutcome,
  evaluateContextBudgets,
  evaluateDeepParentTraversals,
  evaluateFactoryRatchets,
  evaluateFunctionParams,
  evaluateInlineRunLines,
  evaluateInlineScriptLines,
  evaluateMutationSignal,
  evaluateStaticAnalysisRatchet,
  parseBiomeJsonFindings,
  parseKnipJsonFindings,
  parseOsvJsonFindings,
  parseRuffJsonFindings,
  parseVultureTextFindings,
  STATIC_ANALYSIS_TOOLS,
} from "./index.mjs";

test("DEFAULT_PARALLEL_CHECK_IDS lists the 19 concurrent read-only checks", () => {
  assert.equal(DEFAULT_PARALLEL_CHECK_IDS.length, 19);
  assert.equal(DEFAULT_PARALLEL_CHECK_IDS.includes("max-file-lines"), true);
  assert.equal(DEFAULT_PARALLEL_CHECK_IDS.includes("factory-ratchets"), true);
  for (const tool of STATIC_ANALYSIS_TOOLS) {
    assert.equal(DEFAULT_PARALLEL_CHECK_IDS.includes(tool), true);
  }
});

test("evaluateChecksOutcome passes when all checks succeed or skip and fails closed on failure", () => {
  const pass = evaluateChecksOutcome({
    configPath: ".factory.json",
    outcomes: {
      typos: "success",
      markdown: "skipped",
      shellcheck: "",
    },
  });
  assert.equal(pass.outcome, "success");
  assert.deepEqual(pass.failedChecks, []);
  assert.equal(pass.report.status, "pass");
  assert.match(pass.summaryMarkdown, /### Factory Stage: `factory-checks/u);

  const fail = evaluateChecksOutcome({
    outcomes: {
      typos: "success",
      markdown: "failure",
      gitleaks: "cancelled",
    },
  });
  assert.equal(fail.outcome, "failure");
  assert.deepEqual(fail.failedChecks, ["markdown", "gitleaks"]);
  assert.equal(fail.report.status, "fail");
  assert.equal(fail.report.findings?.length, 2);
});

test("evaluateFactoryRatchets enforces bidiUnicode, contextBudgetsKb, maxInlineRunLines, and maxParams with shrinking ratchets", () => {
  const bidi = evaluateBidiUnicode(
    [{ path: "src/a.mjs", content: "const x = '\u202E';\n" }],
    "error",
  );
  assert.equal(bidi.length, 1);
  assert.equal(bidi[0]?.severity, "error");
  assert.equal(
    evaluateBidiUnicode([{ path: "src/a.mjs", content: "\u202E" }], "off")
      .length,
    0,
  );

  const budgets = evaluateContextBudgets(
    [
      { path: "AGENTS.md", content: "a".repeat(9000) },
      {
        path: "packages/factory-core/src/slices/work/work-resolve.md",
        content: "b".repeat(4000),
      },
      {
        path: "packages/factory-core/src/slices/work/README.md",
        content: "c".repeat(6000),
      },
    ],
    { "AGENTS.md": 8, prompts: 3, spokes: 5 },
  );
  assert.equal(budgets.length, 3);

  const longRunYaml = [
    "jobs:",
    "  a:",
    "    steps:",
    "      - run: |",
    ...Array.from({ length: 6 }, (_, i) => `          echo line-${i}`),
  ].join("\n");
  const runFindings = evaluateInlineRunLines(
    [{ path: ".github/workflows/ci.yml", content: longRunYaml }],
    5,
  );
  assert.equal(runFindings.length, 1);
  assert.equal(runFindings[0]?.actual, 6);

  const paramFindings = evaluateFunctionParams(
    [
      {
        path: "src/app.mjs",
        content:
          "export function tooMany(a, b, c, d, e, f) {}\nfunction okFn(a, b = { x: 1, y: 2 }) {}\n",
      },
      {
        path: "scripts/tool.py",
        content: "def method(self, a, b, c, d, e):\n    pass\n",
      },
    ],
    5,
  );
  assert.equal(paramFindings.length, 1);
  assert.equal(paramFindings[0]?.name, "tooMany");

  const unchangedLegacy = evaluateFactoryRatchets({
    files: [{ path: ".github/workflows/ci.yml", content: longRunYaml }],
    baseFiles: [{ path: ".github/workflows/ci.yml", content: longRunYaml }],
    ratchets: { maxInlineRunLines: 5 },
    mode: "auto",
  });
  assert.equal(unchangedLegacy.ok, true);
  assert.equal(unchangedLegacy.advisoryFindings.length, 1);

  const regressed = evaluateFactoryRatchets({
    files: [{ path: ".github/workflows/ci.yml", content: longRunYaml }],
    baseFiles: [
      {
        path: ".github/workflows/ci.yml",
        content: "jobs:\n  a:\n    steps:\n      - run: echo ok\n",
      },
    ],
    ratchets: { maxInlineRunLines: 5 },
    mode: "auto",
  });
  assert.equal(regressed.ok, false);
  assert.equal(regressed.blockingFindings.length, 1);
});

test("evaluateFactoryRatchets detects multi-line signatures and blocks growth of existing oversized violations in auto mode", () => {
  const multiLineJs = [
    "export function multiLine(",
    "  a,",
    "  b,",
    "  c,",
    "  d,",
    "  e,",
    "  f,",
    ") {}",
  ].join("\n");
  const multiLinePy = [
    "async def py_multi(",
    "    self,",
    "    a: dict[str, int],",
    "    b: int,",
    "    c: int,",
    "    d: int,",
    "    e: int,",
    "    f: int,",
    ") -> None:",
    "    pass",
  ].join("\n");
  const multiLineGo = [
    "func (s *Srv) Handle(",
    "  a int,",
    "  b int,",
    "  c int,",
    "  d int,",
    "  e int,",
    "  f int,",
    ") error {",
    "  return nil",
    "}",
  ].join("\n");

  const multiFindings = evaluateFunctionParams(
    [
      { path: "src/a.mjs", content: multiLineJs },
      { path: "scripts/b.py", content: multiLinePy },
      { path: "cmd/c.go", content: multiLineGo },
    ],
    5,
  );
  assert.equal(multiFindings.length, 3);
  assert.deepEqual(
    multiFindings.map((f) => ({ name: f.name, actual: f.actual })),
    [
      { name: "multiLine", actual: 6 },
      { name: "py_multi", actual: 6 },
      { name: "Handle", actual: 6 },
    ],
  );

  const grownParams = evaluateFactoryRatchets({
    files: [
      {
        path: "src/a.mjs",
        content: "export function legacy(a, b, c, d, e, f, g, h, i, j) {}\n",
      },
    ],
    baseFiles: [
      {
        path: "src/a.mjs",
        content: "export function legacy(a, b, c, d, e, f) {}\n",
      },
    ],
    ratchets: { maxParams: 5 },
    mode: "auto",
  });
  assert.equal(grownParams.ok, false);
  assert.equal(grownParams.blockingFindings.length, 1);

  const shrankParams = evaluateFactoryRatchets({
    files: [
      {
        path: "src/a.mjs",
        content: "export function legacy(a, b, c, d, e, f, g) {}\n",
      },
    ],
    baseFiles: [
      {
        path: "src/a.mjs",
        content: "export function legacy(a, b, c, d, e, f, g, h, i, j) {}\n",
      },
    ],
    ratchets: { maxParams: 5 },
    mode: "auto",
  });
  assert.equal(shrankParams.ok, true);
  assert.equal(shrankParams.advisoryFindings.length, 1);

  const baseRunYaml = [
    "jobs:",
    "  a:",
    "    steps:",
    "      - run: |",
    ...Array.from({ length: 6 }, (_, i) => `          echo line-${i}`),
  ].join("\n");
  const grownRunYaml = [
    "jobs:",
    "  a:",
    "    steps:",
    "      - run: |",
    ...Array.from({ length: 8 }, (_, i) => `          echo line-${i}`),
  ].join("\n");
  const grownRun = evaluateFactoryRatchets({
    files: [{ path: ".github/workflows/ci.yml", content: grownRunYaml }],
    baseFiles: [{ path: ".github/workflows/ci.yml", content: baseRunYaml }],
    ratchets: { maxInlineRunLines: 5 },
    mode: "auto",
  });
  assert.equal(grownRun.ok, false);
  assert.equal(grownRun.blockingFindings.length, 1);
});

test("static analysis parsers and evaluateStaticAnalysisRatchet enforce shrinking ratchets across all 5 tools", () => {
  const osv = parseOsvJsonFindings(
    JSON.stringify({
      results: [
        {
          source: { path: "/repo/package-lock.json" },
          packages: [
            {
              package: { name: "lodash" },
              vulnerabilities: [
                { id: "GHSA-1234", summary: "prototype pollution" },
              ],
            },
          ],
        },
      ],
    }),
    "/repo",
  );
  assert.equal(osv.length, 1);
  assert.equal(osv[0]?.file, "package-lock.json");
  assert.equal(osv[0]?.code, "GHSA-1234");

  const biome = parseBiomeJsonFindings(
    `Experimental reporter warning\n${JSON.stringify({
      diagnostics: [
        {
          severity: "error",
          category: "lint/suspicious/noConsole",
          description: "Don't use console",
          location: { path: { file: "plugins/a/index.mjs" } },
        },
      ],
    })}`,
  );
  assert.equal(biome.length, 1);
  assert.equal(biome[0]?.file, "plugins/a/index.mjs");

  const ruff = parseRuffJsonFindings(
    JSON.stringify([
      {
        filename: "/repo/scripts/app.py",
        code: "S105",
        message: "Possible hardcoded password",
        location: { row: 12 },
      },
    ]),
    "/repo",
  );
  assert.equal(ruff.length, 1);
  assert.equal(ruff[0]?.file, "scripts/app.py");
  assert.equal(ruff[0]?.line, 12);

  const knip = parseKnipJsonFindings(
    JSON.stringify({
      files: ["src/dead.mjs"],
      issues: [
        { file: "src/used.mjs", exports: [{ name: "unusedFn", line: 4 }] },
      ],
    }),
  );
  assert.equal(knip.length, 2);

  const vulture = parseVultureTextFindings(
    "/repo/scripts/app.py:42: unused function 'dead_helper' (90% confidence)\n",
    "/repo",
  );
  assert.equal(vulture.length, 1);
  assert.equal(vulture[0]?.file, "scripts/app.py");
  assert.equal(vulture[0]?.line, 42);

  const skipped = evaluateStaticAnalysisRatchet({
    tool: "ruff",
    findings: [],
    skippedReason: "No Python files found",
  });
  assert.equal(skipped.ok, true);
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.report.status, "skip");

  const unchanged = evaluateStaticAnalysisRatchet({
    tool: "ruff",
    findings: ruff,
    baseFindings: ruff,
    changedFiles: ["scripts/app.py"],
    mode: "auto",
  });
  assert.equal(unchanged.ok, true);
  assert.equal(unchanged.advisoryFindings.length, 1);

  const regressed = evaluateStaticAnalysisRatchet({
    tool: "ruff",
    findings: [
      ...ruff,
      {
        tool: "ruff",
        file: "scripts/app.py",
        line: 20,
        code: "F401",
        message: "unused import",
      },
    ],
    baseFindings: ruff,
    changedFiles: ["scripts/app.py"],
    mode: "auto",
  });
  assert.equal(regressed.ok, false);
  assert.equal(regressed.blockingFindings.length, 2);

  const ceilingBreach = evaluateStaticAnalysisRatchet({
    tool: "osv-scanner",
    findings: osv,
    maxFindings: 0,
    mode: "auto",
  });
  assert.equal(ceilingBreach.ok, false);
  assert.equal(ceilingBreach.blockingFindings.length, 1);
});

test("evaluateFactoryRatchets ratchets context-budget against baseFiles in auto mode while preserving enforcing mode", () => {
  const baseOversized = "a".repeat(13211);
  const shrunkOversized = "a".repeat(13201);
  const grownOversized = "a".repeat(13220);
  const newOversized = "b".repeat(9000);
  const baseSmall = "c".repeat(2000);

  const nonRegressing = evaluateFactoryRatchets({
    files: [
      { path: "AGENTS.md", content: shrunkOversized },
      { path: "tools/AGENTS.md", content: "x".repeat(8378) },
    ],
    baseFiles: [
      { path: "AGENTS.md", content: baseOversized },
      { path: "tools/AGENTS.md", content: "x".repeat(8378) },
    ],
    mode: "auto",
  });
  assert.equal(nonRegressing.ok, true);
  assert.equal(nonRegressing.blockingFindings.length, 0);
  assert.equal(nonRegressing.advisoryFindings.length, 2);

  const grown = evaluateFactoryRatchets({
    files: [{ path: "AGENTS.md", content: grownOversized }],
    baseFiles: [{ path: "AGENTS.md", content: baseOversized }],
    mode: "auto",
  });
  assert.equal(grown.ok, false);
  assert.equal(grown.blockingFindings.length, 1);
  assert.equal(grown.blockingFindings[0]?.rule, "context-budget");

  const newlyOverFromSmall = evaluateFactoryRatchets({
    files: [{ path: "AGENTS.md", content: newOversized }],
    baseFiles: [{ path: "AGENTS.md", content: baseSmall }],
    mode: "auto",
  });
  assert.equal(newlyOverFromSmall.ok, false);
  assert.equal(newlyOverFromSmall.blockingFindings[0]?.rule, "context-budget");

  const brandNewFile = evaluateFactoryRatchets({
    files: [{ path: "docs/AGENTS.md", content: newOversized }],
    baseFiles: [],
    mode: "auto",
  });
  assert.equal(brandNewFile.ok, false);
  assert.equal(brandNewFile.blockingFindings[0]?.rule, "context-budget");

  const enforcing = evaluateFactoryRatchets({
    files: [{ path: "AGENTS.md", content: shrunkOversized }],
    baseFiles: [{ path: "AGENTS.md", content: baseOversized }],
    mode: "enforcing",
  });
  assert.equal(enforcing.ok, false);
  assert.equal(enforcing.blockingFindings[0]?.rule, "context-budget");
});

test("evaluateInlineScriptLines enforces maxInlineScriptLines with shrinking ratchets", () => {
  /** @param {number} lineCount */
  const makeScriptYaml = (lineCount) =>
    [
      "jobs:",
      "  a:",
      "    steps:",
      "      - uses: actions/github-script@deadbeef",
      "        with:",
      "          script: |",
      ...Array.from(
        { length: lineCount },
        (_, i) => `            const v${i} = ${i};`,
      ),
    ].join("\n");

  const clean = evaluateInlineScriptLines(
    [{ path: ".github/workflows/ci.yml", content: makeScriptYaml(15) }],
    15,
  );
  assert.equal(clean.length, 0);

  const oversized = evaluateInlineScriptLines(
    [
      { path: ".github/workflows/ci.yml", content: makeScriptYaml(16) },
      { path: ".github/actions/demo/action.yml", content: makeScriptYaml(18) },
    ],
    15,
  );
  assert.equal(oversized.length, 2);
  assert.equal(oversized[0]?.rule, "max-inline-script-lines");
  assert.equal(oversized[0]?.actual, 16);
  assert.equal(oversized[1]?.actual, 18);

  const unchangedLegacy = evaluateFactoryRatchets({
    files: [{ path: ".github/workflows/ci.yml", content: makeScriptYaml(18) }],
    baseFiles: [
      { path: ".github/workflows/ci.yml", content: makeScriptYaml(18) },
    ],
    mode: "auto",
  });
  assert.equal(unchangedLegacy.ok, true);
  assert.equal(unchangedLegacy.advisoryFindings.length, 1);

  const grown = evaluateFactoryRatchets({
    files: [{ path: ".github/workflows/ci.yml", content: makeScriptYaml(19) }],
    baseFiles: [
      { path: ".github/workflows/ci.yml", content: makeScriptYaml(18) },
    ],
    mode: "auto",
  });
  assert.equal(grown.ok, false);
  assert.equal(grown.blockingFindings[0]?.rule, "max-inline-script-lines");

  const brandNew = evaluateFactoryRatchets({
    files: [{ path: ".github/workflows/new.yml", content: makeScriptYaml(16) }],
    baseFiles: [],
    mode: "auto",
  });
  assert.equal(brandNew.ok, false);
  assert.equal(brandNew.blockingFindings[0]?.rule, "max-inline-script-lines");
});

test("evaluateDeepParentTraversals blocks 3+ level parent traversals while allowing shallow relative paths", () => {
  const depth3 = "../".repeat(3);
  const depth4 = "../".repeat(4);
  const clean = evaluateDeepParentTraversals([
    { path: "src/a.mjs", content: 'import { x } from "./b.mjs";\n' },
    {
      path: "src/sub/c.ts",
      content: 'import { y } from "../../shared/y.ts";\n',
    },
    {
      path: "fixtures/sample.mjs",
      content: `import "${depth3}ignored.mjs";\n`,
    },
  ]);
  assert.equal(clean.length, 0);

  const violations = evaluateDeepParentTraversals([
    {
      path: ".github/actions/demo/run.mjs",
      content: `import { x } from "${depth3}packages/core/index.mjs";\n`,
    },
    {
      path: ".github/actions/demo/ensure.sh",
      content: `file="$dir/${depth4}.node-version"\n`,
    },
  ]);
  assert.equal(violations.length, 2);
  assert.equal(violations[0]?.rule, "no-deep-parent-traversal");
  assert.equal(violations[0]?.actual, 3);
  assert.equal(violations[1]?.actual, 4);

  assert.equal(
    evaluateDeepParentTraversals(
      [{ path: "src/a.mjs", content: `import "${depth3}x.mjs";\n` }],
      "off",
    ).length,
    0,
  );

  const deepened = evaluateFactoryRatchets({
    files: [{ path: "src/a.mjs", content: `import "${depth4}x.mjs";\n` }],
    baseFiles: [{ path: "src/a.mjs", content: `import "${depth3}x.mjs";\n` }],
    mode: "auto",
  });
  assert.equal(deepened.ok, false);
  assert.equal(deepened.blockingFindings[0]?.rule, "no-deep-parent-traversal");

  const unchanged = evaluateFactoryRatchets({
    files: [{ path: "src/a.mjs", content: `import "${depth3}x.mjs";\n` }],
    baseFiles: [{ path: "src/a.mjs", content: `import "${depth3}x.mjs";\n` }],
    mode: "auto",
  });
  assert.equal(unchanged.ok, true);
  assert.equal(unchanged.advisoryFindings.length, 1);
});

test("evaluateCantFailTests detects tautological and zero-assertion tests without false positives on clean tests", () => {
  const cleanJs = [
    'import assert from "node:assert/strict";',
    'import { test } from "node:test";',
    "function checkResult(got, want) { assert.equal(got, want); }",
    'test("checks real behavior and regexes with braces", () => {',
    "  const re = /^\\}/u;",
    '  const fixture = "assert.equal(x, x); expect(true).toBe(true);";',
    '  assert.equal(re.test("}"), true);',
    "  checkResult(fixture.length > 0, true);",
    "});",
    'test("delegates to asserting helper", () => {',
    "  checkResult(2 + 2, 4);",
    "});",
  ].join("\n");

  const cleanPy = [
    "def helper(val):",
    "    assert val == 42",
    "",
    "def test_valid():",
    "    helper(42)",
  ].join("\n");

  assert.equal(
    evaluateCantFailTests([
      { path: "src/clean.test.mjs", content: cleanJs },
      { path: "tests/test_clean.py", content: cleanPy },
      { path: "src/not-a-test.mjs", content: "assert.equal(x, x);\n" },
    ]).length,
    0,
  );

  const badJs = [
    'test("self compare", () => {',
    "  assert.equal(result, result);",
    "  expect(true).toBe(true);",
    "  assert.ok(true);",
    "});",
    'test("does nothing", () => {',
    "  const value = 1 + 1;",
    "  void value;",
    "});",
  ].join("\n");

  const badPy = [
    "def test_tautology():",
    "    assert x == x",
    "    assert True",
    "",
    "def test_empty():",
    "    x = 1 + 1",
    "    print(x)",
  ].join("\n");

  const found = evaluateCantFailTests([
    { path: "src/bad.test.mjs", content: badJs },
    { path: "tests/test_bad.py", content: badPy },
  ]);
  assert.deepEqual(
    found.map((f) => ({ file: f.file, kind: f.kind })),
    [
      { file: "src/bad.test.mjs", kind: "self-comparison" },
      { file: "src/bad.test.mjs", kind: "self-comparison" },
      { file: "src/bad.test.mjs", kind: "constant-truthy" },
      { file: "src/bad.test.mjs", kind: "zero-assertions" },
      { file: "tests/test_bad.py", kind: "self-comparison" },
      { file: "tests/test_bad.py", kind: "constant-truthy" },
      { file: "tests/test_bad.py", kind: "zero-assertions" },
    ],
  );

  const introduced = evaluateFactoryRatchets({
    files: [{ path: "src/bad.test.mjs", content: badJs }],
    baseFiles: [{ path: "src/bad.test.mjs", content: cleanJs }],
    mode: "auto",
  });
  assert.equal(introduced.ok, false);
  assert.equal(introduced.blockingFindings.length, 4);
  assert.equal(introduced.blockingFindings[0]?.rule, "cant-fail-test");
});

test("evaluateCantFailTests reads the body after a wrapped Python signature", () => {
  const content = [
    "def _check_pin(",
    "    value: int,",
    ") -> None:",
    "    assert value == 3",
    "",
    "class WrappedTests(unittest.TestCase):",
    "    def test_wrapped_asserts(",
    "        self,",
    "    ) -> None:",
    "        self.assertEqual(add(1, 2), 3)",
    "",
    "    def test_wrapped_default_with_brackets(",
    '        self, sep=")", pair=(1, 2),  # ) not the end',
    "    ) -> None:",
    "        self.assertEqual(add(*pair), 3)",
    "",
    "    def test_calls_wrapped_helper(self) -> None:",
    "        _check_pin(add(1, 2))",
    "",
    "    def test_wrapped_empty(",
    '        self, sep=")",  # ) not the end',
    "    ) -> None:",
    "        add(1, 2)",
  ].join("\n");
  assert.deepEqual(
    evaluateCantFailTests([{ path: "tests/test_wrapped.py", content }]).map(
      (f) => f.name,
    ),
    ["zero-assertions:test_wrapped_empty"],
  );
});

test("evaluateMutationSignal evaluates diff-scoped mutation kill rates and skips cleanly when absent", () => {
  const skipped = evaluateMutationSignal({});
  assert.equal(skipped.status, "skip");
  assert.equal(skipped.killRatePct, null);
  assert.equal(skipped.findings.length, 0);

  const report = {
    files: [
      { path: "src/changed.ts", killed: 8, survived: 2, timeout: 0 },
      { path: "src/untouched.ts", killed: 1, survived: 9, timeout: 0 },
    ],
  };

  const passScoped = evaluateMutationSignal({
    mutationReport: report,
    changedFiles: ["src/changed.ts"],
    minKillRatePct: 75,
  });
  assert.equal(passScoped.status, "pass");
  assert.equal(passScoped.killRatePct, 80);
  assert.deepEqual(passScoped.scopedFiles, ["src/changed.ts"]);
  assert.equal(passScoped.findings.length, 0);

  const failScoped = evaluateFactoryRatchets({
    files: [{ path: "src/changed.ts", content: "export const x = 1;\n" }],
    changedFiles: ["src/changed.ts"],
    mutationReport: {
      files: [{ path: "src/changed.ts", killed: 4, survived: 6 }],
    },
    ratchets: { mutationMinKillRatePct: 60 },
    mode: "auto",
  });
  assert.equal(failScoped.ok, false);
  assert.equal(failScoped.mutationSignal.status, "fail");
  assert.equal(failScoped.mutationSignal.killRatePct, 40);
  assert.equal(failScoped.blockingFindings[0]?.rule, "mutation-kill-rate");
  assert.equal(failScoped.report.metrics?.mutationKillRatePct, 40);
});
