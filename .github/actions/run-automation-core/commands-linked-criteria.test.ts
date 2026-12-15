import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { executeCommandAsync } from "./cli.ts";

async function partition(
  tmp: string,
  name: string,
  body: string,
  linkedIssues?: unknown,
): Promise<{
  risk: Record<string, unknown>;
  context: Record<string, unknown>;
}> {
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
      title: "fix: linked criteria",
      body,
      ...(linkedIssues === undefined ? {} : { linkedIssues }),
      riskInputOutFile,
      contextOutDir,
    },
  });
  return {
    risk: JSON.parse(readFileSync(riskInputOutFile, "utf8")),
    context: JSON.parse(
      readFileSync(path.join(contextOutDir, "pr-context.json"), "utf8"),
    ),
  };
}

test("partition-pr-diff resolves spec-verify criteria from same-repo closing issues or the PR body", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "automation-linked-ac-"));
  try {
    const withCriteria = [
      { number: 3, body: "## Acceptance criteria\n- [ ] CLI exits 0\n" },
    ];
    const linked = await partition(
      tmp,
      "linked",
      "## Summary\nNone.",
      withCriteria,
    );
    assert.equal(linked.risk.hasLinkedIssueCriteria, true);
    assert.deepEqual(linked.context.linked_issues, withCriteria);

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
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
