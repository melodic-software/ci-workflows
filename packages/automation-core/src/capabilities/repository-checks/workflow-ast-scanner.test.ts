import assert from "node:assert/strict";
import { test } from "node:test";

import { evaluatePolicyRatchets } from "./policy-ratchets.ts";
import {
  evaluateEnvScripts,
  evaluateWorkflowComments,
  evaluateWorkflowIfComplexity,
  evaluateWorkflowLineCount,
} from "./workflow-ast-scanner.ts";
import { evaluateWorkflowAndActionInputs } from "./workflow-input-scanner.ts";

test("evaluateEnvScripts flags bash scripts smuggled in env: while allowing benign CHECK_RESULTS blocks", () => {
  const smuggled = `.github/workflows/demo.yml`;
  const files = [
    {
      path: smuggled,
      content: `name: Demo
jobs:
  run:
    env:
      API_BUDGET_SH: |
        set -euo pipefail
        retry_call() {
          echo hi
        }
      CHECK_RESULTS: |
        lint=success
        test=success
        build=success
    steps:
      - run: echo ok
`,
    },
  ];
  const findings = evaluateEnvScripts(files, "error");
  assert.equal(findings.length, 1);
  assert.equal(findings[0]?.rule, "ban-env-scripts");
  assert.equal(findings[0]?.name, "API_BUDGET_SH");
});

test("evaluateWorkflowIfComplexity flags high operator counts and fromJSON inside if:", () => {
  const files = [
    {
      path: ".github/workflows/gate.yml",
      content: `jobs:
  dirty:
    if: >-
      \${{ a == '1' && b == '2' && c == '3' && d == '4' && e == '5' && contains(fromJSON('["x"]'), f) }}
  clean:
    if: needs.gate.outputs.should-run == 'true'
`,
    },
  ];
  const findings = evaluateWorkflowIfComplexity(files, 4);
  assert.deepEqual(
    findings.map((f) => f.rule),
    ["max-if-operators", "ban-if-fromjson"],
  );
});

test("evaluateWorkflowAndActionInputs enforces caps on workflow_call and actions while exempting workflow_dispatch", () => {
  const files = [
    {
      path: ".github/workflows/caller.yml",
      content: `on:
  workflow_dispatch:
    inputs:
      a: { type: string }
      b: { type: string }
      c: { type: string }
      d: { type: string }
      e: { type: string }
      f: { type: string }
      g: { type: string }
      h: { type: string }
  workflow_call:
    inputs:
      i1: { type: string }
      i2: { type: string }
      i3: { type: string }
      i4: { type: string }
      i5: { type: string }
      i6: { type: string }
      i7: { type: string }
      i8: { type: string }
`,
    },
    {
      path: ".github/actions/big/action.yml",
      content: `name: Big
inputs:
  a: { description: a }
  b: { description: b }
  c: { description: c }
  d: { description: d }
  e: { description: e }
  f: { description: f }
  g: { description: g }
  h: { description: h }
runs:
  using: composite
  steps: []
`,
    },
  ];
  const findings = evaluateWorkflowAndActionInputs(files, 7, 7);
  assert.deepEqual(
    findings.map((f) => ({ rule: f.rule, actual: f.actual })),
    [
      { rule: "max-workflow-inputs", actual: 8 },
      { rule: "max-action-inputs", actual: 8 },
    ],
  );
});

test("evaluateWorkflowComments flags comments and ignores while allowing 40-hex SHA version tags", () => {
  const files = [
    {
      path: ".github/workflows/clean-and-dirty.yml",
      content: `name: Demo
# stale prose comment
jobs:
  build:
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
      - uses: ./.base/.github/actions/foo # zizmor: ignore[self-repository]
`,
    },
  ];
  const findings = evaluateWorkflowComments(files, "error");
  assert.deepEqual(
    findings.map((f) => f.line),
    [2, 7],
  );
});

test("evaluateWorkflowLineCount and evaluatePolicyRatchets enforce monotonic workflow guardrails", () => {
  const wf = `.github/workflows/huge.yml`;
  const big = Array.from({ length: 12 }, (_, idx) => `k${String(idx)}: v`).join(
    "\n",
  );
  assert.equal(
    evaluateWorkflowLineCount([{ path: wf, content: big }], 10).length,
    1,
  );

  const result = evaluatePolicyRatchets({
    mode: "enforcing",
    files: [
      {
        path: ".github/workflows/demo.yml",
        content: `name: Demo\n# comment\njobs:\n  a:\n    if: a && b && c && d && e && f\n    steps:\n      - run: echo ok\n`,
      },
    ],
    ratchets: {
      maxIfOperators: 4,
      zeroWorkflowComments: "error",
    },
  });
  assert.equal(result.ok, false);
  assert.ok(result.blockingFindings.some((f) => f.rule === "max-if-operators"));
  assert.ok(
    result.blockingFindings.some((f) => f.rule === "zero-workflow-comments"),
  );
});

test("evaluateWorkflowIfComplexity handles sequence-item - if: blocks and plain multiline scalars", () => {
  const seqIf = {
    path: ".github/workflows/seq-if.yml",
    content: `name: Seq
jobs:
  build:
    steps:
      - if: >-
          github.ref == 'refs/heads/main'
        run: echo a && echo b && echo c && fromJSON('[]')
`,
  };
  assert.deepEqual(evaluateWorkflowIfComplexity([seqIf], 1), []);

  const multilinePlain = {
    path: ".github/workflows/plain-if.yml",
    content: `name: Plain
jobs:
  build:
    if: github.ref == 'refs/heads/main'
      && github.event_name == 'push'
      && contains(fromJSON('["a"]'), 'a')
    steps:
      - run: echo ok
`,
  };
  const findings = evaluateWorkflowIfComplexity([multilinePlain], 1);
  assert.deepEqual(
    findings.map((f) => f.rule),
    ["max-if-operators", "ban-if-fromjson"],
  );
});

test("ban-if-fromjson exempts the canonical contract-only predicate while still flagging other fromJSON calls", () => {
  const canonical =
    "!(github.event.pull_request.head.repo.full_name == github.repository && (contains(fromJSON('[\"labeled\",\"unlabeled\"]'), github.event.action) || (github.event.action == 'edited' && !github.event.changes.base)))";
  const yaml = [
    "jobs:",
    "  run-checks:",
    `    if: \${{ ${canonical} }}`,
    "    runs-on: ubuntu-24.04",
    "  custom:",
    `    if: \${{ ${canonical} && contains(fromJSON('["foo"]'), github.ref_name) }}`,
    "    runs-on: ubuntu-24.04",
  ].join("\n");
  const findings = evaluateWorkflowIfComplexity(
    [{ path: ".github/workflows/pr-require-checks.yml", content: yaml }],
    4,
  );
  const fromJsonFindings = findings.filter((f) => f.rule === "ban-if-fromjson");
  assert.equal(fromJsonFindings.length, 1);
  assert.equal(fromJsonFindings[0]?.line, 6);
});

test("zero-workflow-comments skips standards sync-managed caller workflows while still flagging arbitrary workflows", () => {
  const managed = {
    path: ".github/workflows/pr-check-managed-files-hosted.yml",
    content: [
      "name: PR Check Managed Files",
      "",
      "# SYNC-MANAGED FILE: DO NOT EDIT IN THE CONSUMING REPOSITORY.",
      "permissions:",
      "  pull-requests: read # managed permission note",
    ].join("\n"),
  };
  const spoofed = {
    path: ".github/workflows/custom.yml",
    content: [
      "name: Custom",
      "# SYNC-MANAGED FILE: DO NOT EDIT IN THE CONSUMING REPOSITORY.",
      "jobs: {}",
    ].join("\n"),
  };
  assert.deepEqual(evaluateWorkflowComments([managed], "error"), []);
  const findings = evaluateWorkflowComments([spoofed], "error");
  assert.equal(findings.length, 1);
  assert.equal(findings[0]?.rule, "zero-workflow-comments");
});
