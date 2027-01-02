import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { extractClosingIssueNumbers } from "#automation-core";

import { executeCommandAsync } from "./cli.ts";
import "#scripts/use-text-rules-fixture.cjs";

async function run(
  command: string,
  payload: Readonly<Record<string, unknown>>,
): Promise<Readonly<Record<string, string>>> {
  const workspaceDir = mkdtempSync(path.join(os.tmpdir(), "work-normalize-"));
  try {
    return (await executeCommandAsync({ command, workspaceDir, payload })).outputs;
  } finally {
    rmSync(workspaceDir, { recursive: true, force: true });
  }
}

test("validate-resolved-threads writes the same five outputs on every path", async () => {
  const thread = { id: "t1", authorLogin: "claude", autoResolvable: true };
  assert.deepEqual(await run("validate-resolved-threads", { outputFile: "/nonexistent" }), {
    "result-json": '{"accepted":[],"rejected":[],"skippedReason":"missing-artifact-file"}',
    "validated-threads-json": "[]",
    "has-thread-only-work": "false",
    "rejected-thread-count": "0",
    "skipped-reason": "missing-artifact-file",
  });
  assert.deepEqual(
    await run("validate-resolved-threads", {
      output: { verification_passed: false },
      unresolvedThreads: [thread],
      hasPatch: true,
    }),
    {
      "result-json": '{"accepted":[],"rejected":[],"skippedReason":"verification-not-passed"}',
      "validated-threads-json": "[]",
      "has-thread-only-work": "false",
      "rejected-thread-count": "0",
      "skipped-reason": "verification-not-passed",
    },
  );
  assert.deepEqual(
    await run("validate-resolved-threads", {
      output: { verification_passed: true, resolved_threads: ["t1", "t2"] },
      unresolvedThreads: [thread],
    }),
    {
      "result-json":
        '{"accepted":[{"id":"t1","reply":"Resolved by automation unblock"}],"rejected":["t2"],"skippedReason":""}',
      "validated-threads-json": '[{"id":"t1","reply":"Resolved by automation unblock"}]',
      "has-thread-only-work": "true",
      "rejected-thread-count": "1",
      "skipped-reason": "",
    },
  );
  assert.deepEqual(
    await run("validate-resolved-threads", { trustedThreadIds: ["t1"], requested: ["t1", "t2"] }),
    {
      "result-json":
        '{"accepted":[{"id":"t1","reply":"Resolved by automation unblock"}],"rejected":["t2"]}',
      "validated-threads-json": '[{"id":"t1","reply":"Resolved by automation unblock"}]',
      "has-thread-only-work": "true",
      "rejected-thread-count": "1",
      "skipped-reason": "",
    },
  );
  const compared = await run("validate-resolved-threads", {
    trustedThreadIds: ["t1"],
    beforeThreads: [{ id: "t1" }, { id: "t2" }],
    afterThreads: [
      { id: "t1", isResolved: true },
      { id: "t2", isResolved: true },
    ],
  });
  assert.equal(compared["validated-threads-json"], '[{"id":"t1","reply":"Resolved"}]');
  assert.equal(compared["rejected-thread-count"], "1");
  assert.equal(compared["skipped-reason"], "");
});

test("triage-bot-threads reads GitHub's isResolved and isOutdated names and skips malformed entries", async () => {
  const outputs = await run("triage-bot-threads", {
    threads: [
      null,
      "t0",
      [],
      { id: "t1", isOutdated: true, authorLogin: "github-actions[bot]" },
      { id: "t2", isResolved: true, authorLogin: "maintainer" },
      { id: "t3", path: "a.ts", authorLogin: "maintainer" },
    ],
  });
  assert.equal(outputs["auto-resolve-ids"], '["t1"]');
  assert.equal(outputs["escalate-human-ids"], '["t3"]');
});

test("resolve-pr-template prefers a non-blank repository template, then the organization's, then the default", async () => {
  const repo = await run("resolve-pr-template", {
    repoTemplate: "## Repo\nx\n",
    orgTemplate: "## Org\ny\n",
  });
  assert.equal(repo["pr-template-source"], "repo");
  assert.equal(repo["pr-template-markdown"], "## Repo\nx\n");
  const org = await run("resolve-pr-template", {
    repoTemplate: "  \n",
    orgTemplate: "## Org\ny\n",
  });
  assert.equal(org["pr-template-source"], "org");
  assert.equal(org["pr-template-markdown"], "## Org\ny\n");
  const fallback = await run("resolve-pr-template", { repoTemplate: "", orgTemplate: " " });
  assert.equal(fallback["pr-template-source"], "default");
  assert.equal(fallback["pr-template-markdown"], "## Summary\n\n## Verification\n");
});

test("normalize-pr-body turns the lines of the old form into the new one", async () => {
  const example = "```text\nRefs: #12\n```";
  const { "pr-body": body = "" } = await run("normalize-pr-body", {
    body: `Closes #7\nNo related issue: none.\nRefs: #7\nRefs: #12\n\n## Summary\n\nAdds it.\n\n${example}`,
    issueNumber: "7",
    risk: null,
    verificationNote: "Ran it.",
  });
  assert.equal(
    body,
    `## Summary\n\nSee #12.\n\nAdds it.\n\n${example}\n\n## Verification\n\n- Ran it.\n\n## Risk\n\nNone known\n\nCloses #7`,
  );
});

test("normalize-pr-body renders the risk that the agent reported, also over a written one", async () => {
  const risk = {
    door: "two-way",
    rollback: "Revert it, which fixes #9 <!-- x -->.",
    blast_radius: "CI",
    loosened_checks: ["typos skips a.md"],
  };
  const { "pr-body": rendered = "" } = await run("normalize-pr-body", { body: "Text", risk });
  assert.match(
    rendered,
    /\n\n## Risk\n\n\*\*Reversibility:\*\* Two-way door\. Revert it.*\n\n\*\*Blast radius:\*\* CI\n\n\*\*Loosened checks:\*\* typos skips a\.md$/u,
  );
  assert.deepEqual(extractClosingIssueNumbers(rendered), []);
  assert.doesNotMatch(rendered, /<!--/u);
  const body = "## Summary\n\nText\n\n## Risk\n\nSlow start.";
  const { "pr-body": overruled = "" } = await run("normalize-pr-body", { body, risk });
  assert.match(overruled, /## Risk\n\n\*\*Reversibility:\*\* Two-way door/u);
  assert.doesNotMatch(overruled, /Slow start/u);
  const { "pr-body": written = "" } = await run("normalize-pr-body", { body, risk: null });
  assert.ok(written.endsWith("## Risk\n\nSlow start."));
  assert.doesNotMatch(written, /reported nothing about the risk/u);
  const { "pr-body": silent = "" } = await run("normalize-pr-body", { body: "Text" });
  const { "pr-body": unreported = "" } = await run("normalize-pr-body", { body });
  const { loosened_checks: _, ...incomplete } = risk;
  const unreadable: string[] = [];
  for (const report of [incomplete, { ...risk, loosened_checks: "typos" }]) {
    unreadable.push(
      (await run("normalize-pr-body", { body: "Text", risk: report }))["pr-body"] ?? "",
    );
  }
  for (const text of [silent, unreported, ...unreadable]) {
    assert.match(text, /\*\*Unverified:\*\* The run reported nothing about the risk/u);
  }
});

test("normalize-pr-body and render-unblock-comment write a requested output file and skip a blank one", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "work-output-file-"));
  try {
    const bodyFile = path.join(dir, "nested", "body.md");
    const body = await run("normalize-pr-body", { body: "Text", outputFile: bodyFile });
    assert.equal(readFileSync(bodyFile, "utf8"), body["pr-body"]);
    const commentFile = path.join(dir, "other", "comment.md");
    const comment = await run("render-unblock-comment", {
      status: "unblocked",
      outputFile: commentFile,
    });
    assert.equal(readFileSync(commentFile, "utf8"), comment["comment-body"]);
    const blank = await run("normalize-pr-body", { body: "Text", outputFile: " " });
    assert.equal(blank["pr-body"], body["pr-body"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("allocate-wip-slots takes the id from workItemId, number or id, and skips blank ids", async () => {
  const outputs = await run("allocate-wip-slots", {
    maxConcurrent: 9,
    candidates: [
      { ready: true, id: 1 },
      { ready: true, number: 2, id: 90 },
      { ready: true, workItemId: "3", number: 91 },
      { ready: true, number: " " },
      { ready: true, id: null },
    ],
  });
  const { allocations, skipped } = JSON.parse(outputs["result-json"] ?? "");
  assert.deepEqual(
    allocations.map(({ workItemId }: { workItemId: string }) => workItemId),
    ["1", "2", "3"],
  );
  assert.deepEqual(skipped, {});
});

test("normalize-pr-body adds a verification note under the heading exactly as written", async () => {
  const note = "`grep '$1' a | sed s/$&/$$/` prints $` and $'";
  const { "pr-body": body } = await run("normalize-pr-body", {
    body: "## Summary\n- a\n\n## Verification\n- old",
    verificationNote: note,
    risk: null,
  });
  assert.equal(
    body,
    `## Summary\n\n- a\n\n## Verification\n\n- ${note}\n- old\n\n## Risk\n\nNone known`,
  );
});

test("normalize-pr-body keeps a long description whole and links its issue", async () => {
  const lines = Array.from({ length: 45 }, (_, index) => `- item ${index}`).join("\n");
  const { "pr-body": body } = await run("normalize-pr-body", { body: lines, issueNumber: 7 });
  assert.ok(body?.startsWith(`## Summary\n\n${lines}\n\n## Verification\n`));
  assert.ok(body?.endsWith("\n\nCloses #7"));
});

test("normalize-pr-body cuts a description at GitHub's limit, marks the cut and keeps the link", async () => {
  const { "pr-body": body = "" } = await run("normalize-pr-body", {
    body: "x".repeat(65_536),
    issueNumber: 7,
  });
  assert.ok(body.length <= 65_536 && body.length > 65_000, String(body.length));
  assert.ok(body.includes("x\n\n(cut)\n\n## Verification\n"));
  assert.ok(body.endsWith("\n\nCloses #7"));
});

test("normalize-pr-body links the issue when a code block in the description is never closed", async () => {
  const { "pr-body": body = "" } = await run("normalize-pr-body", {
    body: "## Summary\n\n```sh\nnpm test",
    issueNumber: 7,
  });
  assert.deepEqual(extractClosingIssueNumbers(body), ["#7"]);
});

test("normalize-pr-body does not let the summary close an issue when the description is empty", async () => {
  const { "pr-body": body = "" } = await run("normalize-pr-body", {
    body: "",
    summary: "Fixes #12",
    issueNumber: 7,
  });
  assert.deepEqual(body.match(/(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\s+#\d+/giu), [
    "Closes #7",
  ]);
});

test("normalize-pr-body keeps the closing line of a description that it cuts", async () => {
  const { "pr-body": body = "" } = await run("normalize-pr-body", {
    body: `${"x\n".repeat(33_000)}Closes #7`,
    issueNumber: 7,
  });
  assert.ok(body.length <= 65_536);
  assert.ok(body.endsWith("\n\nCloses #7"));
});

test("normalize-pr-body shows hidden comments and pings nobody", async () => {
  const { "pr-body": body = "" } = await run("normalize-pr-body", {
    body: "<!-- hidden --> Thanks @maintainer",
  });
  assert.match(body, /hidden.*maintainer/u);
  assert.doesNotMatch(body, /<!--|@maintainer/u);
});

test("normalize-pr-body closes the selected issue, whatever other issues the description names", async () => {
  for (const [body, closes] of [
    ["The crash was fixed #12 weeks ago.", ["#7"]],
    ["This does not fix #9.", ["#7"]],
    ["This does not fix #7.", []],
    ["This does not close this issue.", []],
    ["This does not close issue #7.", []],
    ["This does not close issue #12.", ["#7"]],
    ["This does not fix issues in the parser.", ["#7"]],
    ["This does not close other/repo#7.", ["#7"]],
    ["Text\n\nCloses #8", ["#7", "#8"]],
  ] as const) {
    const { "pr-body": text = "" } = await run("normalize-pr-body", {
      body,
      issueNumber: 7,
      risk: null,
    });
    const lines = text.split("\n").filter((line) => /^Closes /u.test(line));
    assert.deepEqual(
      lines,
      closes.map((ref) => `Closes ${ref}`),
      body,
    );
  }
});

test("normalize-pr-body writes the text with names from the ids when the rules are not there", async () => {
  const { STANDARDS_DIR } = process.env;
  process.env.STANDARDS_DIR = "";
  try {
    const { "pr-body": body } = await run("normalize-pr-body", { body: "Text", issueNumber: 7 });
    assert.equal(
      body,
      "## Summary\n\nText\n\n## Verification\n\n**Unverified:** Nothing was recorded as checked.\n\n**Unverified:** The run reported nothing about the risk of this change.\n\n## Risk\n\nNone known\n\nCloses #7",
    );
  } finally {
    process.env.STANDARDS_DIR = STANDARDS_DIR;
  }
});

test("normalize-pr-body puts the attribution after the last section, and only once", async () => {
  const attribution = "🤖 Generated with [Claude Code](https://claude.com/claude-code)";
  const example = `\`\`\`\n${attribution}\n\`\`\``;
  const { "pr-body": body = "" } = await run("normalize-pr-body", {
    body: `## Summary\n\nAdds it.\n\n${example}\n\n${attribution}\n\n## Scope\n\nOne file.\n\n${attribution}`,
    issueNumber: 7,
  });
  assert.ok(body.endsWith(`\n\nCloses #7\n\n${attribution}`), body);
  assert.ok(body.includes(`${example}\n\n## Scope\n\nOne file.\n\n## Verification`), body);
});

test("normalize-pr-body keeps what else a line about issues says", async () => {
  for (const [line, kept] of [
    ["No related issue. This raises the limit.", "This raises the limit."],
    ["No related issue: v1.2 run. This raises the limit.", "This raises the limit."],
    ["Refs #7, #12", "See #7, #12"],
    ["This change\nrelates to #5 and #6.", "This change relates to #5 and #6."],
    ["There is\nno related issue for it.", "There is no related issue for it."],
    ["Adds it.\nrefs: #12", "Adds it.\nSee #12."],
    ["Adds it\nrefs #12", "Adds it\nSee #12."],
    ["Adds it.\nno related issue", "Adds it."],
    ["Refs: #7 - only the parser part is done", "See #7 - only the parser part is done"],
  ] as const) {
    const { "pr-body": body = "" } = await run("normalize-pr-body", {
      body: `${line}\n\nText`,
      issueNumber: 7,
    });
    assert.ok(body.startsWith(`## Summary\n\n${kept}\n`), body);
    assert.ok(body.endsWith("\n\nCloses #7"), body);
  }
});

test("normalize-pr-body never leaves a shortened issue number at the cut", async () => {
  for (const reference of ["#123456", "https://github.com/acme/demo/issues/123456"]) {
    const { "pr-body": body = "" } = await run("normalize-pr-body", {
      body: `${"x".repeat(65_526 - reference.length)}\nCloses ${reference}`,
      issueNumber: 123_456,
      verificationNote: "tested",
    });
    assert.ok(body.endsWith("\n\nCloses #123456"));
    assert.doesNotMatch(body.slice(0, -"Closes #123456".length), /Closes \S*\d/u);
  }
});
