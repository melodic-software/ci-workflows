import assert from "node:assert/strict";
import test from "node:test";

import { renderPrBriefing } from "#shared/presentation/index.ts";

import { TEXT_RULES } from "../../shared/text-rules/text-rules.fixture.ts";
import { resolveClaimedWorkItemIds } from "./index.ts";

test("an item is claimed by an open PR that closes it in this repository", () => {
  const claims = resolveClaimedWorkItemIds(
    [
      { number: 1, headRef: "fix/a", body: "Closes #21\nFixes Example/App#22" },
      { number: 2, headRef: "fix/b", body: "Closes example/other#23" },
      { number: 3, headRef: "dependabot/npm/ajv-8", body: "Fixes #24" },
      { number: 4, headRef: "deps/ajv-8", authorLogin: "renovate[bot]", body: "Fixes #25" },
    ],
    [],
    "example/app",
  );
  const holder = { kind: "pull-request", number: 1 };
  assert.deepEqual(Object.fromEntries(claims), { 21: holder, 22: holder });
});

test("an item that a pull request only names in its summary stays free for work", () => {
  const body = renderPrBriefing(
    { summaryLines: ["Fixes #21"], verificationLines: [], closingRefs: ["#22"] },
    TEXT_RULES,
  );
  const claims = resolveClaimedWorkItemIds([{ number: 1, headRef: "fix/a", body }], []);
  assert.deepEqual([...claims.keys()], ["22"]);
});

test("an item is claimed by the link that GitHub lists, also when no text names it", () => {
  const claims = resolveClaimedWorkItemIds(
    [{ number: 1, headRef: "fix/a", workItemIds: ["23"] }],
    [],
  );
  assert.deepEqual([...claims.keys()], ["23"]);
});

test("a claim names its holder: a pull request before a run, and a run before a linked branch", () => {
  const claims = resolveClaimedWorkItemIds(
    [{ number: 1, headRef: "automation/issue-31" }],
    [
      { issueNumber: 31, runId: 900 },
      { issueNumber: 32, runId: 901 },
      { issueNumber: -902, runId: 902 },
    ],
    "example/app",
    [
      { issueNumber: 32, name: "late" },
      { issueNumber: 33, name: "topic" },
    ],
  );
  assert.deepEqual(Object.fromEntries(claims), {
    31: { kind: "pull-request", number: 1 },
    32: { kind: "run", runId: 901 },
    33: { kind: "branch", name: "topic" },
  });
});
