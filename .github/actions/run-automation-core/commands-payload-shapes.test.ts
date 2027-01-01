import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { executeCommandAsync } from "./cli.ts";
import {
  normalizeCodexComments,
  normalizeLegOutcomes,
  normalizePrFiles,
} from "./commands/pr-verdict-normalize.ts";
import { loadWorkspaceScopeFiles } from "./commands/triage-context.ts";
import { buildUnblockChecks } from "./commands/unblock-checks.ts";
import {
  normalizeActiveWork,
  normalizeOpenWorkPrs,
  normalizeWipCandidates,
} from "./commands/work-wip-normalize.ts";
import "#scripts/use-text-rules-fixture.cjs";

const NOT_RECORDS = [null, "text", 5, ["list"]];

function makeTempDir(t: TestContext): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "payload-shapes-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function run(t: TestContext, command: string, payload: Readonly<Record<string, unknown>>) {
  return (await executeCommandAsync({ command, workspaceDir: makeTempDir(t), payload })).outputs;
}

test("lists that are not arrays give nothing, and entries that are not objects are left out", () => {
  const readers = [
    normalizePrFiles,
    normalizeLegOutcomes,
    normalizeCodexComments,
    normalizeWipCandidates,
    normalizeOpenWorkPrs,
    normalizeActiveWork,
    (raw: unknown) => buildUnblockChecks(raw).checks,
  ];
  for (const read of readers) {
    assert.deepEqual(read({ length: 1 }), []);
    assert.deepEqual(read(NOT_RECORDS), []);
  }
});

test("a changed file keeps what has the right type and counts its changes", () => {
  const counts = { additions: 0, deletions: 0, changes: 0 };
  assert.deepEqual(
    normalizePrFiles([
      { status: "added" },
      { filename: " a.ts ", status: " ", additions: 2, deletions: 1, isBinary: "no" },
      { path: "b.ts", status: " added ", changes: 9, previousFilename: null, isSubmodule: false },
      { path: "c.ts", oldFilename: "d.ts", oldMode: "100644", newMode: 5, isBinary: true },
    ]),
    [
      { filename: "a.ts", additions: 2, deletions: 1, changes: 3 },
      {
        ...counts,
        filename: "b.ts",
        status: "added",
        changes: 9,
        previousFilename: null,
        isSubmodule: false,
      },
      { ...counts, filename: "c.ts", oldFilename: "d.ts", oldMode: "100644", isBinary: true },
    ],
  );
});

test("a leg needs a name, and a Codex comment needs nothing", () => {
  assert.deepEqual(
    normalizeLegOutcomes([
      { result: "success" },
      { leg: " a ", result: 1, handoff: true, handoffReason: "limit" },
    ]),
    [{ leg: "a", handoff: true, handoffReason: "limit" }],
  );
  assert.deepEqual(
    normalizeCodexComments([{}, { id: "7", body: null, user: { login: "x", extra: 1 } }]),
    [{}, { id: "7", body: null, user: { id: undefined, login: "x", type: undefined } }],
  );
});

test("work items, pull requests and claims keep only filled fields", () => {
  const flags = { alreadyClaimed: false, activePullRequestExists: false };
  assert.deepEqual(
    normalizeWipCandidates([
      { size: "S" },
      { id: 4, state: "CLOSED", size: " S ", workStatus: " ", ready: false, blockedByCount: 0 },
      { number: 5, openSubIssuesCount: 2, blockedByCount: Number.NaN, priority: " High " },
    ]),
    [
      { workItemId: "4", state: "closed", labels: [], size: "S", ready: false, blockedByCount: 0 },
      { workItemId: "5", state: "open", labels: [], priority: "high", openSubIssuesCount: 2 },
    ].map((item) => ({ ...item, ...flags })),
  );
  assert.deepEqual(
    normalizeOpenWorkPrs([
      {},
      { number: 3, headRef: "b", authorLogin: "", slotId: "s", workItemIds: ["5"] },
    ]),
    [
      { number: 0, headRefName: "", isDraft: false },
      { number: 3, headRefName: "b", slotId: "s", workItemIds: ["5"], isDraft: false },
    ],
  );
  assert.deepEqual(
    normalizeActiveWork([
      { issueNumber: 1.5, slotId: " " },
      { workItemId: 3, slotId: " s " },
    ]),
    [{}, { workItemId: "3", slotId: "s" }],
  );
});

test("an unblock check gets its name, kind, address and source from the payload", () => {
  const { checks } = buildUnblockChecks([
    { conclusion: "success", htmlUrl: "", detailsUrl: "d", source: "other" },
    { name: "gate", kind: "code-review-gate", state: "pending", detailsUrl: "d", source: "pr" },
  ]);
  assert.deepEqual(checks, [
    { name: "check", kind: "check", state: "SUCCESS" },
    { name: "gate", kind: "code-review-gate", state: "PENDING", url: "d", source: "pr" },
  ]);
});

test("scope files stay inside the workspace", (t) => {
  const dir = makeTempDir(t);
  const root = path.join(dir, "workspace");
  mkdirSync(path.join(root, "docs", "folder.md"), { recursive: true });
  for (const file of ["a.md", "docs/b.md", "docs/c.txt"])
    writeFileSync(path.join(root, file), file);
  writeFileSync(path.join(dir, "outside.md"), "outside");
  symlinkSync(path.join(dir, "outside.md"), path.join(root, "docs", "link.md"));
  symlinkSync(dir, path.join(root, "parent"));

  const load = (...entries: string[]) => loadWorkspaceScopeFiles(root, entries);
  assert.deepEqual(load("docs", "a.md", " ", "missing"), {
    "docs/b.md": "docs/b.md",
    "a.md": "a.md",
  });
  assert.deepEqual(load("docs/c.txt"), { "docs/c.txt": "docs/c.txt" });
  assert.deepEqual(load(".", "../outside.md", "parent", "parent/outside.md", "docs/link.md"), {});
  assert.deepEqual(loadWorkspaceScopeFiles("", ["a.md"]), {});
  assert.deepEqual(loadWorkspaceScopeFiles(path.join(dir, "none"), ["a.md"]), {});
});

test("evaluate-unblock reads the cooldown, base health and thread notes", async (t) => {
  const evaluate = (more: Readonly<Record<string, unknown>>) =>
    run(t, "evaluate-unblock", {
      unblockEnabled: true,
      headSha: "b".repeat(40),
      failingChecks: [{ name: "unit", conclusion: "failure", excerpt: "x" }],
      ...more,
    });
  const recent = {
    headCommitTimestamp: "2026-01-01T00:00:00Z",
    headCommitAuthorLogin: "someone",
    nowIso: "2026-01-01T00:10:00Z",
  };
  const statuses = [15, " 15 ", "x", 5].map(
    async (activeAuthorCooldownMinutes) =>
      (await evaluate({ ...recent, activeAuthorCooldownMinutes }))["unblock-status"],
  );
  assert.deepEqual(await Promise.all(statuses), ["skipped", "skipped", "skipped", "eligible"]);

  const outputs = await evaluate({
    baseBranchHealth: " GREEN ",
    unresolvedThreads: [{ id: "t", body: "Fix it" }, "note"],
  });
  assert.equal(JSON.parse(outputs["result-json"] ?? "").baseBranchHealth, "green");
  assert.match(outputs["unblock-prompt"] ?? "", /unknown: Fix it/);
  assert.match(outputs["unblock-prompt"] ?? "", /note/);
});

test("render-unblock-comment shows each detail that is filled", async (t) => {
  const render = async (payload: Readonly<Record<string, unknown>>) =>
    (await run(t, "render-unblock-comment", payload))["comment-body"] ?? "";
  const plain = await render({});
  assert.match(plain, /PR Unblock \(info\)/);
  assert.doesNotMatch(plain, /Details|Branch/);

  const full = await render({
    heading: " Pushed ",
    outcome: "pushed",
    status: "ok",
    branch: "topic",
    verificationCommand: "npm test",
    escalationReason: "limit",
    bulletItems: ["one", ""],
    marker: "<!-- first -->",
    pushFailureMarker: "<!-- second -->",
  });
  assert.match(full, /Pushed/);
  for (const line of ["Branch: `topic`", "Verification: `npm test`", "Escalation: limit", "one"]) {
    assert.ok(full.includes(line), line);
  }
  assert.ok(full.endsWith("\n<!-- first -->\n<!-- second -->"));
});

test("normalize-pr-body writes a body, or adds what a written one lacks", async (t) => {
  const normalize = async (payload: Readonly<Record<string, unknown>>) =>
    (await run(t, "normalize-pr-body", payload))["pr-body"] ?? "";
  const composed = await normalize({ summary: " Sum ", issueNumber: "#6", risk: null });
  for (const text of ["Sum", "Nothing was recorded as checked", "#6"]) {
    assert.ok(composed.includes(text), text);
  }
  assert.doesNotMatch(await normalize({ summary: "Sum" }), /Closes #/);

  const written = "## Summary\n\nText";
  assert.match(await normalize({ body: written, issueNumber: 7 }), /Text[\s\S]*\n\nCloses #7$/);
  assert.doesNotMatch(await normalize({ body: written }), /Closes/);
  assert.doesNotMatch(await normalize({ body: "Closes #4", issueNumber: 7 }), /#7/);
  assert.doesNotMatch(await normalize({ body: "Does not close #7", issueNumber: 7 }), /Closes #7/);
});

test("emit-telemetry reports a cancelled and a skipped stage, and its own times", async (t) => {
  const emit = async (payload: Readonly<Record<string, unknown>>) => {
    const outputs = await run(t, "emit-telemetry", { stage: "review", ...payload });
    return JSON.parse(outputs["result-json"] ?? "").lifecycleEvent;
  };
  const cancelled = await emit({ taskResult: "cancelled", endTimeMs: 1000, startTimeMs: 0 });
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.timestamp, "1970-01-01T00:00:01.000Z");
  assert.equal(cancelled.dispatchMetadata.outcome, "cancellation");
  const skipped = await emit({ taskResult: "skipped" });
  assert.deepEqual([skipped.status, skipped.dispatchMetadata.outcome], ["completed", "skip"]);
  assert.equal((await emit({ taskResult: "failure" })).status, "failed");
  await assert.rejects(emit({ otlpEndpoint: " http://169.254.169.254/ " }), {
    code: "OTLP_ENDPOINT_SSRF_BLOCKED",
  });
});
