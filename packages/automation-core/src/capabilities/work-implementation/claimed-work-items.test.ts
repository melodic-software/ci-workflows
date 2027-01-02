import assert from "node:assert/strict";
import test from "node:test";

import { renderPrBriefing } from "#shared/presentation/index.ts";

import { TEXT_RULES } from "../../shared/text-rules/text-rules.fixture.ts";
import { resolveClaimedWorkItemIds } from "./index.ts";

test("an item is claimed by an open PR that closes it in this repository", () => {
  const claimedIds = resolveClaimedWorkItemIds(
    [
      { headRef: "fix/a", body: "Closes #21\nFixes Example/App#22" },
      { headRef: "fix/b", body: "Closes example/other#23" },
      { headRef: "dependabot/npm/ajv-8", body: "Fixes #24" },
      { headRef: "deps/ajv-8", authorLogin: "renovate[bot]", body: "Fixes #25" },
    ],
    [],
    "example/app",
  );
  assert.deepEqual([...claimedIds], ["21", "22"]);
});

test("an item that a pull request only names in its summary stays free for work", () => {
  const body = renderPrBriefing(
    { summaryLines: ["Fixes #21"], verificationLines: [], closingRefs: ["#22"] },
    TEXT_RULES,
  );
  assert.deepEqual([...resolveClaimedWorkItemIds([{ headRef: "fix/a", body }], [])], ["22"]);
});

test("an item is claimed by the link that GitHub lists, also when no text names it", () => {
  const claimedIds = resolveClaimedWorkItemIds([{ headRef: "fix/a", workItemIds: ["23"] }], []);
  assert.deepEqual([...claimedIds], ["23"]);
});

test("an item is claimed by its branch and by a running build that names an issue", () => {
  const claimedIds = resolveClaimedWorkItemIds(
    [{ headRef: "automation/issue-31" }],
    [{ issueNumber: 32 }, { issueNumber: -900 }],
  );
  assert.deepEqual([...claimedIds], ["31", "32"]);
});
