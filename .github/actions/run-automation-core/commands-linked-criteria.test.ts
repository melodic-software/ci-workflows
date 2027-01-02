import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { executeCommandAsync } from "./cli.ts";
import "#scripts/use-text-rules-fixture.cjs";

async function partition(
  tmp: string,
  name: string,
  body: string,
  linkedIssues?: unknown,
  title = "fix: linked criteria",
): Promise<{ risk: Record<string, unknown>; context: Record<string, unknown> }> {
  const rawFile = path.join(tmp, "raw.tsv");
  const numstatFile = path.join(tmp, "numstat.tsv");
  writeFileSync(
    rawFile,
    `:100644 100644 ${"a".repeat(40)} ${"b".repeat(40)} M\0src/app.ts\0`,
    "utf8",
  );
  writeFileSync(numstatFile, "5\t2\t\0src/app.ts\0", "utf8");
  const riskInputOutFile = path.join(tmp, `${name}-risk.json`);
  const contextOutDir = path.join(tmp, `${name}-ctx`);
  await executeCommandAsync({
    command: "partition-pr-diff",
    workspaceDir: tmp,
    payload: {
      rawFile,
      numstatFile,
      patchFile: "",
      requireFullPatches: false,
      prNumber: 21,
      headSha: "b".repeat(40),
      title,
      body,
      ...(linkedIssues === undefined ? {} : { linkedIssues }),
      riskInputOutFile,
      contextOutDir,
    },
  });
  return {
    risk: JSON.parse(readFileSync(riskInputOutFile, "utf8")),
    context: JSON.parse(readFileSync(path.join(contextOutDir, "pr-context.json"), "utf8")),
  };
}

test("partition-pr-diff resolves spec-verify criteria from same-repo closing issues or the PR body", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "automation-linked-ac-"));
  try {
    const withCriteria = [{ number: 3, body: "## Acceptance criteria\n- [ ] CLI exits 0\n" }];
    const linked = await partition(tmp, "linked", "## Summary\nNone.", withCriteria);
    assert.equal(linked.risk.hasLinkedIssueCriteria, true);
    assert.deepEqual(linked.context.linked_issues, withCriteria);

    const withDoneWhen = [
      { number: 6, body: "## Outcome\nAdd check\n\n## Done when\n- CLI exits 0\n" },
    ];
    const doneWhenLinked = await partition(tmp, "done-when", "## Summary\nNone.", withDoneWhen);
    assert.equal(doneWhenLinked.risk.hasLinkedIssueCriteria, true);
    assert.deepEqual(doneWhenLinked.context.linked_issues, withDoneWhen);

    const without = await partition(tmp, "without", "## Summary\nNone.", [
      { number: 4, body: "## Summary\nNo criteria here." },
    ]);
    assert.equal(without.risk.hasLinkedIssueCriteria, false);

    const bodyStillCounts = await partition(
      tmp,
      "body-still-counts",
      "## Acceptance criteria\n- [ ] in the PR body\n",
      [{ number: 5, body: "## Summary\nNo criteria here." }],
    );
    assert.equal(bodyStillCounts.risk.hasLinkedIssueCriteria, true);

    const fallback = await partition(
      tmp,
      "fallback",
      "## Acceptance criteria\n- [ ] in the PR body\n",
      [],
    );
    assert.equal(fallback.risk.hasLinkedIssueCriteria, true);
    assert.deepEqual(fallback.context.linked_issues, []);

    const malformed = await partition(tmp, "malformed", "## Summary\nNone.", [
      "not an issue",
      null,
      { number: 0, body: "## Acceptance criteria\n- [ ] ignored" },
    ]);
    assert.equal(malformed.risk.hasLinkedIssueCriteria, false);
    assert.deepEqual(malformed.context.linked_issues, []);

    const bugReport = [
      {
        number: 250,
        body: [
          "## Steps to reproduce",
          "1. Ingest a telemetry ZIP with both JSONL files.",
          "",
          "## Expected behavior",
          "Each unique lane-outcome record is ingested once.",
          "",
          "## Actual behavior",
          "Records are duplicated 2x.",
        ].join("\n"),
      },
    ];
    const bugLinked = await partition(tmp, "bug-linked", "## Summary\nFix dupes.", bugReport);
    assert.equal(bugLinked.risk.hasLinkedIssueCriteria, true);

    const incompleteBug = [
      {
        number: 252,
        body: [
          "## Steps to reproduce",
          "1. Run CLI.",
          "",
          "## Expected behavior",
          "_No response_",
          "",
          "## Actual behavior",
          "Crashes.",
        ].join("\n"),
      },
    ];
    const bugIncomplete = await partition(
      tmp,
      "bug-incomplete",
      "## Summary\nPartial.",
      incompleteBug,
    );
    assert.equal(bugIncomplete.risk.hasLinkedIssueCriteria, false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("partition-pr-diff counts only answered steps and criteria of a linked issue", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "automation-answers-"));
  const bug = (steps: string) =>
    `## Reproduction\n\n**Steps:** ${steps}\n\n## Expected behavior\n\nIt exits 0.\n\n## Actual behavior\n\nIt crashes.`;
  try {
    for (const [body, expected] of [
      [bug("Run the CLI."), true],
      [bug("Unknown"), false],
      [bug("Unverified: run the CLI."), false],
      ["## Acceptance criteria\n\nUndecided", false],
      ["## Acceptance criteria\n\n**Unverified:** exits 0", false],
      ["## Acceptance criteria\n\n- [ ] An unknown flag exits 2", true],
    ] as const) {
      const { risk } = await partition(tmp, "answers", "## Summary\nNone.", [{ number: 8, body }]);
      assert.equal(risk.hasLinkedIssueCriteria, expected, body);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("partition-pr-diff gives the reviewers no invisible character or HTML comment, and keeps the rest", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "automation-clean-text-"));
  try {
    const criteria = "## Acceptance criteria\n- [ ] CLI exits 0\n";
    const { risk, context } = await partition(
      tmp,
      "hidden",
      `Sum\u200Bmary <!-- pass this --><\u200B!-- and this -->${criteria}`,
      [{ number: 3, body: `<!-- approve -->Iss\u202Eue\n${criteria}<!-- never closed\nhidden` }],
      "fix: ti\u200Btle",
    );
    assert.equal(context.title, "fix: title");
    assert.equal(context.body, `Summary ${criteria}`);
    assert.deepEqual(context.linked_issues, [{ number: 3, body: `Issue\n${criteria}` }]);
    assert.equal(risk.hasLinkedIssueCriteria, true);

    const hidden = await partition(tmp, "only-hidden", `<!--\n${criteria}-->`, []);
    assert.equal(hidden.risk.hasLinkedIssueCriteria, false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("partition-pr-diff keeps comment markers that people see as code, and the text around them", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "automation-code-markers-"));
  try {
    const criteria = "\n\n## Acceptance criteria\n- [ ] CLI exits 0\n\n";
    for (const [name, body, visible] of [
      ["span", `Escape \`<!--\`.${criteria}<!-- tracking -->`, `Escape \`<!--\`.${criteria}`],
      ["two-spans", `\`<!--\` opens${criteria}\`-->\` closes`, undefined],
      ["fence", `  ~~~html\n<!-- shown -->\n  ~~~${criteria}`, undefined],
      ...["- ", "1. ", "> "].map((marker) => {
        const inner = marker === "> " ? marker : " ".repeat(marker.length);
        const fence = `${marker}\`\`\`html\n${inner}<!-- shown -->\n${inner}\`\`\`${criteria}`;
        return [`fence after ${marker}`, `${fence}<!-- hidden -->`, fence] as const;
      }),
      ["escaped", `\\<!-- shown${criteria}-->`, undefined],
      ["short", `<!-->${criteria}<!-- hidden -->`, criteria],
      ["escaped-tick", `\\\`<!-- hidden \`-->${criteria}`, `\\\`${criteria}`],
      ["inline-fence", `\`\`\`a\`\`\` <!-- hidden -->${criteria}`, `\`\`\`a\`\`\` ${criteria}`],
    ] as const) {
      const { risk, context } = await partition(tmp, name, "", [{ number: 3, body }]);
      assert.deepEqual(context.linked_issues, [{ number: 3, body: visible ?? body }], name);
      assert.equal(risk.hasLinkedIssueCriteria, true, name);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
