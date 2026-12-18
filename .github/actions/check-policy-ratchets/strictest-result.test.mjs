import assert from "node:assert/strict";
import { test } from "node:test";

import { mergeEvaluations, strictestResult } from "./ratchet-config.mjs";

const finding = (rule, file, line, message, extra = {}) => ({
  rule,
  file,
  line,
  message,
  ...extra,
});

test("strictestResult blocks on either side and drops advisories the head blocks", () => {
  const sharedBlock = finding(
    "max-params",
    "src/a.mjs",
    1,
    'function "a" declares 4 parameters (max 3)',
  );
  const base = {
    ok: false,
    blockingFindings: [{ ...sharedBlock, severity: "error" }],
    advisoryFindings: [
      {
        ...finding(
          "max-inline-run-lines",
          "ci.yml",
          4,
          "inline run block has 6 non-empty lines (max 5)",
        ),
        severity: "warning",
      },
      {
        ...finding(
          "max-params",
          "src/b.mjs",
          2,
          'function "b" declares 3 parameters (max 5)',
        ),
        severity: "warning",
      },
    ],
  };
  const head = {
    ok: false,
    blockingFindings: [
      {
        ...finding(
          "max-params",
          "src/a.mjs",
          1,
          'function "a" declares 4 parameters (max 2)',
        ),
        severity: "error",
      },
      {
        ...finding(
          "max-params",
          "src/b.mjs",
          2,
          'function "b" declares 3 parameters (max 2)',
        ),
        severity: "error",
      },
    ],
    advisoryFindings: [
      {
        ...finding(
          "max-inline-run-lines",
          "ci.yml",
          4,
          "inline run block has 6 non-empty lines (max 5)",
        ),
        severity: "warning",
      },
    ],
  };

  const merged = strictestResult(base, head);

  assert.equal(merged.ok, false);
  assert.deepEqual(
    merged.blockingFindings.map((f) => [f.file, f.message]),
    [
      ["src/a.mjs", 'function "a" declares 4 parameters (max 3)'],
      ["src/b.mjs", 'function "b" declares 3 parameters (max 2)'],
    ],
  );
  assert.deepEqual(
    merged.advisoryFindings.map((f) => [f.file, f.rule]),
    [["ci.yml", "max-inline-run-lines"]],
  );
});

test("strictestResult keeps distinct findings that share a rule, file, and line", () => {
  const fnA = (max) =>
    finding(
      "max-params",
      "src/a.mjs",
      1,
      `function "a" declares 4 parameters (max ${String(max)})`,
    );
  const rlo = (column) =>
    finding(
      "bidi-unicode",
      "src/c.mjs",
      2,
      `RLO (U+202E) detected at line 2, column ${String(column)}`,
      { column },
    );
  const base = {
    ok: false,
    blockingFindings: [fnA(3), rlo(3)],
    advisoryFindings: [],
  };
  const head = {
    ok: false,
    blockingFindings: [
      fnA(2),
      finding(
        "max-params",
        "src/a.mjs",
        1,
        'function "b" declares 5 parameters (max 2)',
      ),
      rlo(3),
      rlo(9),
    ],
    advisoryFindings: [],
  };

  const merged = strictestResult(base, head);

  assert.deepEqual(
    merged.blockingFindings.map((f) => f.message),
    [
      'function "a" declares 4 parameters (max 3)',
      "RLO (U+202E) detected at line 2, column 3",
      'function "b" declares 5 parameters (max 2)',
      "RLO (U+202E) detected at line 2, column 9",
    ],
  );
});

test("mergeEvaluations takes only ok and the findings from the merge; everything else is the base evaluation's", () => {
  const baseMutation = { status: "absent", survived: 0, findings: [] };
  const block = finding(
    "max-params",
    "src/a.mjs",
    1,
    'function "a" declares 4 parameters (max 2)',
  );
  const base = {
    ok: true,
    mode: "auto",
    mutationReport: baseMutation,
    report: { status: "pass" },
    summaryMarkdown: "0 blocking finding(s)",
    blockingFindings: [],
    advisoryFindings: [],
  };
  const head = {
    ok: false,
    mode: "enforcing",
    mutationReport: { status: "reported", survived: 7, findings: [] },
    blockingFindings: [block],
    advisoryFindings: [],
  };

  const merged = mergeEvaluations(base, head);

  assert.equal(merged.mode, "auto");
  assert.equal(merged.mutationReport, baseMutation);
  assert.equal(merged.ok, false);
  assert.deepEqual(merged.blockingFindings, [block]);
  assert.deepEqual(merged.advisoryFindings, []);
  assert.equal(merged.report, undefined);
  assert.equal(merged.summaryMarkdown, undefined);
});
