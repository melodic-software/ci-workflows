import assert from "node:assert/strict";
import { test } from "node:test";

import {
  DEFAULT_PARALLEL_CHECK_IDS,
  evaluateBidiUnicode,
  evaluateChecksOutcome,
  evaluateContextBudgets,
  evaluateFactoryRatchets,
  evaluateFunctionParams,
  evaluateInlineRunLines,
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
