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
} from "./index.mjs";

test("DEFAULT_PARALLEL_CHECK_IDS lists the 14 concurrent read-only checks", () => {
  assert.equal(DEFAULT_PARALLEL_CHECK_IDS.length, 14);
  assert.equal(DEFAULT_PARALLEL_CHECK_IDS.includes("max-file-lines"), true);
  assert.equal(DEFAULT_PARALLEL_CHECK_IDS.includes("factory-ratchets"), true);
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
