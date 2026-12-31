import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { extractClosingIssueNumbers } from "#automation-core";

import { executeCommandAsync } from "./cli.ts";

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
  assert.equal(fallback["required-sections"], '["Summary","Changes","Verification"]');
});

test("a body that closes an issue does not keep the no-issue line of the default template", async () => {
  const template = await run("resolve-pr-template", { repoTemplate: "", orgTemplate: "" });
  const kept = template["pr-template-markdown"] ?? "";
  assert.match(kept, /^No related issue:/);
  for (const body of [kept, `Closes #7\n\n${kept}`]) {
    const { "pr-body": normalized = "" } = await run("normalize-pr-body", {
      body,
      issueNumber: "7",
    });
    assert.match(normalized, /^Closes #7$/m);
    assert.doesNotMatch(normalized, /no related issue/i);
  }
  const example = "```text\nNo related issue: an example.\n```";
  const { "pr-body": withExample = "" } = await run("normalize-pr-body", {
    body: `Closes #7\n\n${example}\n\n## Summary\n\nAdds it.`,
    issueNumber: "7",
  });
  assert.ok(withExample.includes(example));
  const { "pr-body": without = "" } = await run("normalize-pr-body", { body: kept });
  assert.match(without, /^No related issue:/);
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

test("admit-work-items takes the id from workItemId, number or id, skips blank ids, and joins a duplicate's last record", async () => {
  const ready = { state: "open", workStatus: "ready" };
  const outputs = await run("admit-work-items", {
    conwip: { enabled: true, lowWater: 5, highWater: 9, bypassTags: [] },
    openPullRequests: [],
    maxConcurrent: 9,
    candidates: [
      { ...ready, id: 1 },
      { ...ready, number: 2, id: 90 },
      { ...ready, workItemId: "3", number: 91 },
      { ...ready, number: " " },
      { ...ready, id: null },
      { ...ready, number: 4 },
      { ...ready, number: 4, blockedByIds: ["1"] },
    ],
  });
  assert.equal(outputs["admitted-ids"], '["1","2","3"]');
  assert.equal(JSON.parse(outputs["result-json"] ?? "").countsByState["blocked-dependency"], 1);
});

test("normalize-pr-body adds a verification note under the heading exactly as written", async () => {
  const note = "`grep '$1' a | sed s/$&/$$/` prints $` and $'";
  const { "pr-body": body } = await run("normalize-pr-body", {
    body: "## Summary\n- a\n\n## Verification\n- old",
    verificationNote: note,
  });
  assert.equal(
    body,
    `No related issue: work run without a selected issue.\n\n## Summary\n- a\n\n## Verification\n\n- ${note}\n- old\n\n## Fix\n\n- The run reported no description of the change.`,
  );
});

test("normalize-pr-body keeps a long description whole and links its issue", async () => {
  const lines = Array.from({ length: 45 }, (_, index) => `- item ${index}`).join("\n");
  const { "pr-body": body } = await run("normalize-pr-body", { body: lines, issueNumber: 7 });
  assert.ok(body?.startsWith(`Closes #7\n\n${lines}\n\n## Summary\n`));
});

test("normalize-pr-body cuts a description at GitHub's limit, marks the cut and keeps the link", async () => {
  const { "pr-body": body = "" } = await run("normalize-pr-body", {
    body: "x".repeat(65_536),
    issueNumber: 7,
  });
  assert.equal(body.length, 65_536);
  assert.ok(body.endsWith("x\n\n(cut)"));
  assert.deepEqual(extractClosingIssueNumbers(body), ["#7"]);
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

test("normalize-pr-body puts a closing line first when the cut removes the written one", async () => {
  const { "pr-body": body = "" } = await run("normalize-pr-body", {
    body: `${"x\n".repeat(33_000)}Closes #7`,
    issueNumber: 7,
  });
  assert.equal(body.length, 65_536);
  assert.ok(body.startsWith("Closes #7\n\n## Summary\n"));
});

test("normalize-pr-body keeps a body composed from the summary whole up to GitHub's limit", async () => {
  const fixLines = Array.from({ length: 45 }, (_, index) => `item ${index}`);
  const compose = async (summary: string) =>
    (await run("normalize-pr-body", { summary, fixLines, issueNumber: 7 }))["pr-body"] ?? "";
  const whole = await compose("Sum");
  for (const line of fixLines) assert.ok(whole.includes(`- ${line}\n`), line);
  const cut = await compose("x".repeat(65_536));
  assert.equal(cut.length, 65_536);
  assert.ok(cut.endsWith("x\n\n(cut)"));
  assert.deepEqual(extractClosingIssueNumbers(cut), ["#7"]);
});

test("normalize-pr-body shows hidden comments and pings nobody", async () => {
  const { "pr-body": body = "" } = await run("normalize-pr-body", {
    body: "<!-- hidden --> Thanks @maintainer",
  });
  assert.match(body, /hidden.*maintainer/u);
  assert.doesNotMatch(body, /<!--|@maintainer/u);
});

test("normalize-pr-body never leaves a shortened issue number at the cut", async () => {
  for (const reference of ["#123456", "https://github.com/acme/demo/issues/123456"]) {
    const { "pr-body": body = "" } = await run("normalize-pr-body", {
      body: `${"x".repeat(65_526 - reference.length)}\nCloses ${reference}`,
      issueNumber: 123_456,
      verificationNote: "tested",
    });
    assert.ok(body.startsWith("Closes #123456\n\n## Summary\n"));
    assert.doesNotMatch(body.slice(1), /Closes \S*\d/u);
  }
});
