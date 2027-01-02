import assert from "node:assert/strict";
import test from "node:test";

import { TEXT_RULES } from "../../shared/text-rules/text-rules.fixture.ts";
import {
  type AdHocMode,
  type EvaluateAdHocResultInput,
  evaluateAdHocResult,
  isFailedAdHocRun,
  renderAdHocPrBody,
} from "./index.ts";

const RUN_URL = "https://github.com/acme/demo/actions/runs/42";
const PASSED = { command: "npm test", result: "passed", detail: "28 tests" };
const FAILED = { command: "npm test", result: "failed", detail: "3 of 28 tests fail." };
const NOT_RUN = { command: "knip", result: "not-run", detail: "it is not installed." };
const REPORT = {
  status: "changes-proposed",
  summary: "The parser refuses duplicate keys.",
  changes: ["A duplicate key is an error."],
  findings: [],
  files_changed: ["src/parser.ts"],
  checks: [PASSED],
  remaining_work: [] as string[],
  risk: null,
  harness_problems: [],
};

function evaluate(mode: AdHocMode, input: Partial<EvaluateAdHocResultInput> = {}) {
  const result = evaluateAdHocResult({
    textRules: TEXT_RULES,
    capability: "custom",
    mode,
    agentOutcome: "success",
    hasNonEmptyPatch: true,
    patchText: "diff --git a/src/parser.ts b/src/parser.ts\n",
    rawOutput: REPORT,
    ...input,
  });
  const body = renderAdHocPrBody({
    textRules: TEXT_RULES,
    capability: "custom",
    mode,
    gaps: result.gaps,
    output: result.output,
    runUrl: RUN_URL,
  });
  return { ...result, body };
}

const TURN_LIMIT = { agentOutcome: "failure", failureClass: "max-turns", maxTurns: "45" };
const DRAFTS: readonly [string, Partial<EvaluateAdHocResultInput>, string, string][] = [
  ["passed checks", {}, "changes-proposed", "## Verification\n\n- `npm test`: passed (28 tests)"],
  [
    "a failed check",
    { rawOutput: { ...REPORT, checks: [PASSED, FAILED] } },
    "changes-unverified",
    "- `npm test`: failed (3 of 28 tests fail.)",
  ],
  [
    "a check that was not run",
    { rawOutput: { ...REPORT, checks: [PASSED, NOT_RUN] } },
    "changes-unverified",
    "**Unverified:** Checks not run: `knip`, because it is not installed.",
  ],
  [
    "no check",
    { rawOutput: { ...REPORT, checks: [] } },
    "changes-unverified",
    "**Unverified:** Checks not run: the agent reported none.",
  ],
  [
    "a check without a readable result",
    { rawOutput: { ...REPORT, checks: [{ command: "npm test" }] } },
    "changes-unverified",
    "**Unverified:** Checks not run: `npm test`, because the report",
  ],
  [
    "a passed check that names no command",
    { rawOutput: { ...REPORT, checks: [{ command: " ", result: "passed", detail: "" }] } },
    "changes-unverified",
    "**Unverified:** Checks not run: `unnamed check`, because the report",
  ],
  [
    "a speedup that is not proven",
    { capability: "perf-hill-climb" },
    "changes-unverified",
    "**Unverified:** Speedup not proven: perf-hill-climb requires benchmark measurements",
  ],
  [
    "a report that names no change",
    { rawOutput: { ...REPORT, status: "clean" } },
    "changes-unverified",
    "**Unverified:** The agent reported `clean`, but it left this change.",
  ],
  [
    "work that is left",
    { rawOutput: { ...REPORT, remaining_work: ["The test of the empty key."] } },
    "changes-unverified",
    "## Summary\n\nThis change is not finished:\n\n- Left to do: The test of the empty key.",
  ],
  [
    "a file that the scan did not read",
    { omission: "image_1.bin (1048578 bytes) is over 1048576 bytes and not text." },
    "changes-unverified",
    "## Summary\n\nThis change is not finished:\n\n- Not published: image_1.bin (1048578 bytes) is over 1048576 bytes and not text.",
  ],
  [
    "the limit of turns and a report",
    { ...TURN_LIMIT, rawOutput: { ...REPORT, remaining_work: ["The test of the empty key."] } },
    "changes-unfinished",
    "## Summary\n\nThis change is not finished:\n\n- The agent stopped at its limit of 45 turns.\n- Left to do: The test of the empty key.",
  ],
  [
    "the limit of turns and no report",
    { ...TURN_LIMIT, rawOutput: null },
    "changes-unfinished",
    "## Summary\n\nThis change is not finished:\n\n- The agent stopped at its limit of 45 turns.\n- What is left is not known. Compare the change with the task.",
  ],
  [
    "the limit of time",
    { agentOutcome: "failure", failureClass: "timeout", rawOutput: null },
    "changes-unfinished",
    "## Summary\n\nThis change is not finished:\n\n- The agent stopped at its time limit.",
  ],
  [
    "an agent that broke off",
    { agentOutcome: "failure", failureClass: "shell-failed", rawOutput: null },
    "changes-unfinished",
    "## Summary\n\nThis change is not finished:\n\n- The agent stopped before it was done (`shell-failed`).",
  ],
  ...["schema-invalid", "review-unposted"].map((failureClass): (typeof DRAFTS)[number] => [
    `a finished agent and a report of class ${failureClass}`,
    { agentOutcome: "failure", failureClass, rawOutput: null },
    "changes-unfinished",
    "## Summary\n\nThis change is not finished:\n\n- The agent wrote no valid report.",
  ]),
  [
    "a report that cannot be read",
    { rawOutput: { status: "done" } },
    "changes-unfinished",
    "## Summary\n\nThis change is not finished:\n\n- The agent wrote no valid report.",
  ],
];

for (const [name, input, outcome, shown] of DRAFTS) {
  test(`mode draft-pr publishes a change with ${name} and says so`, () => {
    const result = evaluate("draft-pr", input);
    assert.equal(result.outcome, outcome);
    assert.equal(result.resultJson.outcome, outcome);
    assert.equal(result.shouldPublishPr, true);
    assert.equal(result.isDraftPr, true);
    assert.equal(result.publishBlockedReason, "");
    assert.ok(result.body.includes(shown), result.body);
    assert.equal(isFailedAdHocRun(result), outcome === "changes-unfinished");
  });
}

test("mode pr opens a pull request that is ready to merge only after every check passed", () => {
  for (const [name, input, outcome] of DRAFTS) {
    const result = evaluate("pr", input);
    assert.equal(result.shouldPublishPr, outcome === "changes-proposed", name);
    assert.equal(isFailedAdHocRun(result), outcome !== "changes-proposed", name);
  }
});

for (const [name, input, reason] of [
  [
    "a rejected push, such as a secret in the patch",
    { pushStatus: "failed" },
    /patch was rejected/u,
  ],
  ["an excluded path", { excludePaths: ["src/**"] }, /excluded path/u],
  [
    "a broken sandbox rule",
    { agentOutcome: "failure", failureClass: "policy-denied" },
    /policy-denied/u,
  ],
] as const) {
  test(`no mode publishes a change with ${name}`, () => {
    for (const mode of ["draft-pr", "pr"] as const) {
      for (const rawOutput of [REPORT, { ...REPORT, checks: [FAILED] }, null]) {
        const result = evaluate(mode, { ...input, rawOutput });
        assert.equal(result.outcome, "failed");
        assert.equal(result.shouldPublishPr, false);
        assert.ok(isFailedAdHocRun(result));
      }
      assert.match(evaluate(mode, input).publishBlockedReason, reason);
    }
  });
}

test("the next step of a refused change fits a finding, a scan that did not run and a patch that does not apply", () => {
  for (const rejectedReason of [
    "notes.txt:1: GitHub PAT",
    "content scan did not run: gitleaks is not installed",
    "patch failed git apply --check",
  ]) {
    for (const mode of ["draft-pr", "pr"] as const) {
      const result = evaluate(mode, { rejectedReason });
      assert.equal(result.outcome, "failed");
      assert.equal(result.shouldPublishPr, false);
      assert.equal(result.publishBlockedReason, `Nothing was pushed: ${rejectedReason}`);
      assert.equal(result.publishNextStep, "Follow the reason above, then start the run again.");
    }
  }
});

test("mode pr names the file that is missing from a change that it does not publish", () => {
  const result = evaluate("pr", { omission: "image.bin (1048578 bytes) is over 1048576 bytes" });
  assert.match(result.publishBlockedReason, /missing: image\.bin \(1048578 bytes\)/u);
});

test("a change whose branch was not pushed gets no pull request", () => {
  for (const mode of ["draft-pr", "pr"] as const) {
    for (const pushStatus of ["not-pushed", "skipped"] as const) {
      const result = evaluate(mode, { pushStatus });
      assert.equal(result.shouldPublishPr, false, pushStatus);
      assert.match(result.publishBlockedReason, /branch was not pushed/u, pushStatus);
    }
  }
});

test("a failure class of an earlier attempt does not stop a run that succeeded", () => {
  const result = evaluate("draft-pr", { failureClass: "policy-denied" });
  assert.equal(result.outcome, "changes-proposed");
});

test("a change that mode pr does not publish ends as failed, never as clean", () => {
  for (const input of [
    { capability: "perf-hill-climb" },
    { rawOutput: { ...REPORT, status: "clean" } },
    { rawOutput: { ...REPORT, status: "findings-reported" } },
  ] as const) {
    const result = evaluate("pr", input);
    assert.equal(result.outcome, "failed");
    assert.notEqual(result.publishBlockedReason, "");
  }
});

test("a report without a pull request gives the reason of each check and what is left", () => {
  const rawOutput = {
    ...REPORT,
    checks: [PASSED, FAILED, NOT_RUN],
    remaining_work: ["The test of the empty key."],
  };
  for (const mode of ["verify", "pr"] as const) {
    const { reportMarkdown } = evaluate(mode, { rawOutput });
    assert.ok(reportMarkdown.includes("- `npm test`: failed (3 of 28 tests fail.)"));
    assert.ok(reportMarkdown.includes("- `knip`: not run (it is not installed.)"));
    assert.ok(reportMarkdown.includes("## Not finished\n\n- The test of the empty key."));
  }
  const draft = evaluate("draft-pr", { rawOutput }).reportMarkdown;
  assert.equal(draft.split("3 of 28 tests fail.").length, 2);
  assert.equal(draft.split("The test of the empty key.").length, 2);
});

test("a run without a change opens nothing, and only a clean one succeeds", () => {
  for (const mode of ["draft-pr", "pr"] as const) {
    for (const [input, outcome] of [
      [{ rawOutput: { ...REPORT, status: "clean" } }, "clean"],
      [{ rawOutput: { ...REPORT, status: "findings-reported" } }, "findings-reported"],
      [{}, "failed"],
      [{ ...TURN_LIMIT, rawOutput: null }, "failed"],
    ] as const) {
      const result = evaluate(mode, { ...input, hasNonEmptyPatch: false, patchText: "" });
      assert.equal(result.outcome, outcome);
      assert.equal(result.shouldPublishPr, false);
      assert.equal(isFailedAdHocRun(result), outcome !== "clean");
    }
  }
});

test("modes without a pull request report failed checks and never publish", () => {
  for (const [mode, checks, outcome] of [
    ["readonly", [], "clean"],
    ["verify", [PASSED], "clean"],
    ["verify", [PASSED, FAILED], "findings-reported"],
    ["verify", [NOT_RUN], "findings-reported"],
    ["verify", [], "findings-reported"],
  ] as const) {
    const result = evaluate(mode, { rawOutput: { ...REPORT, status: "clean", checks } });
    assert.equal(result.outcome, outcome);
    assert.equal(result.shouldPublishPr, false);
    assert.equal(isFailedAdHocRun(result), false);
  }
  assert.equal(evaluate("readonly", TURN_LIMIT).outcome, "failed");
});

test("a tag in one entry hides nothing after it, and code keeps its tags", () => {
  const entry = "Move <details> out of `Map<string>`";
  const shown = "Move &lt;details> out of `Map<string>`";
  const command = "grep '<details>' README.md";
  const { body, reportMarkdown } = evaluate("draft-pr", {
    rawOutput: {
      ...REPORT,
      changes: [entry],
      checks: [
        { ...PASSED, command, detail: entry },
        { ...FAILED, detail: entry },
        { ...NOT_RUN, detail: entry },
      ],
      remaining_work: [entry],
    },
  });
  for (const [markdown, failed, notRun] of [
    [body, `- \`npm test\`: failed (${shown})`, "**Unverified:** "],
    [reportMarkdown, `- Checks failed: \`npm test\`: ${shown}`, "- "],
  ] as const) {
    for (const line of [
      `- Left to do: ${shown}`,
      failed,
      `${notRun}Checks not run: \`knip\`, because ${shown}`,
      `- ${shown}`,
      `- \`${command}\`: passed (${shown})`,
    ]) {
      assert.ok(markdown.split("\n").includes(line), `${line}\n\n${markdown}`);
    }
  }
});

test("a stray backtick in the title of a finding does not bring back a tag in its detail", () => {
  const finding = { severity: "low", path: "a.ts", title: "A stray `", detail: "`<details>`" };
  const { reportMarkdown } = evaluate("draft-pr", {
    rawOutput: { ...REPORT, findings: [finding] },
  });
  assert.doesNotMatch(reportMarkdown, /<details>/u);
});

const REAL_SUMMARY = `Closes #2611

## Summary

A build that ends without a pull request now sets the issue status to Todo, comments why, and assigns a person only if one is needed.

## Changes

- \`issue-status.mjs\` replaces the \`Work status\` field writes. \`needed-person.mjs\` chooses the assignee.
- \`publish-work-item\` downloads standards for the trusted list.
- Unverified: the PATCH reply is assumed to hold \`status\` or \`status.name\`. If not, each build warns that the status was not set. Check one real reply before merge.

## Verification

| Criterion | Proof in \`publish-work-stop.test.cjs\` |
| --- | --- |
| Todo and reason | six stop cases |
| Person needed | four stop cases, manual start |
| Fallback or nobody | outsider, none, several |
| Retried | label stays, nobody assigned |
| Closed stays closed | three cases; already-fixed also passes on old code |
| Refused or missing status | two cases |
| One file | search finds only \`issue-status.mjs\` |
| No issue field | search of \`publish-work-result\` is empty |

Not run: knip, actions-lock, \`check-graphql-operations\` and \`zizmor-standards-config\` tests (network).

## Related

#2610, #2581`;

test("a real long summary stays whole and readable in the pull request", () => {
  const { body } = evaluate("draft-pr", {
    rawOutput: {
      ...REPORT,
      summary: REAL_SUMMARY,
      changes: ["A stopped build sets the status of its issue to Todo and says why."],
      files_changed: [".github/scripts/issue-status.mjs", ".github/scripts/needed-person.mjs"],
      checks: [
        PASSED,
        { ...NOT_RUN, detail: "it is not installed and the npm registry is blocked." },
      ],
    },
  });
  const summary = REAL_SUMMARY.replace("Closes #2611", "Closes (ref 2611)").replaceAll(
    /^## (.+)$/gmu,
    "**$1**",
  );
  assert.equal(
    body,
    `## Summary

${summary}

- A stopped build sets the status of its issue to Todo and says why.

## Verification

- \`npm test\`: passed (28 tests)

[Run 42](${RUN_URL}) has the full report.

**Unverified:** Checks not run: \`knip\`, because it is not installed and the npm registry is blocked.

## Risk

None known`,
  );
});

test("a text over the limit of GitHub ends at a word, says so and links the full report", () => {
  const { body, reportMarkdown } = evaluate("draft-pr", {
    rawOutput: { ...REPORT, summary: "parser ".repeat(12_000) },
  });
  assert.ok(body.length <= 65_536);
  assert.match(
    body,
    /(?:parser )+parser\n\nThis text is shortened; \[Run 42\]\(\S+\/runs\/42\) has the full report\.\n\n## Verification\n/u,
  );
  assert.equal(reportMarkdown.split("parser ").length, 12_000);
});

test("the risk of a change comes from its agent, and nothing else states one", () => {
  const risk = {
    door: "one-way",
    rollback: "Revert it. Closes #9 stays out, and sent mail stays sent.",
    blast_radius: "Every caller of `parse`.",
    loosened_checks: ["`max-lines` goes from 500 to 600 for `a.ts` until it is split."],
  };
  const sectionOf = (rawOutput: unknown) => evaluate("draft-pr", { rawOutput }).body;
  assert.ok(
    sectionOf({ ...REPORT, risk }).endsWith(`## Risk

**Reversibility:** One-way door. Revert it. Closes (ref 9) stays out, and sent mail stays sent.

**Blast radius:** Every caller of \`parse\`.

**Loosened checks:** \`max-lines\` goes from 500 to 600 for \`a.ts\` until it is split.`),
  );
  const silent = "**Unverified:** The run reported nothing about the risk of this change.";
  assert.ok(!sectionOf({ ...REPORT, risk: null }).includes(silent));
  for (const unreported of [null, { ...REPORT, risk: { ...risk, door: "trap" } }]) {
    const body = sectionOf(unreported);
    assert.ok(body.includes(`${silent}\n\n## Risk\n\nNone known`), body);
  }
});
