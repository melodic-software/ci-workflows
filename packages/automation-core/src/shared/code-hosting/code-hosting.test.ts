import assert from "node:assert/strict";
import test from "node:test";

import {
  BoundaryParseError,
  buildCreateCommitOnBranchVariables,
  CODEX_BOT_USER_ID,
  CODEX_BOT_USER_LOGIN,
  CREATE_COMMIT_ON_BRANCH_MUTATION,
  DEPENDABOT_USER_LOGIN,
  EXECUTABLE_MODE,
  GITLINK_MODE,
  isCodexBotActor,
  isDependabotActor,
  isExpectedHeadMismatchError,
  isKnownBotAccount,
  isWebFlowBotActor,
  parseGitHubPrSnapshot,
  parseGitRawCachedDiff,
  REGULAR_MODE,
  type StagedDiffEntry,
  SYMLINK_MODE,
  validateStagedEntries,
  WEB_FLOW_USER_LOGIN,
} from "./index.ts";

const stagedEntry = (path: string, overrides: Partial<StagedDiffEntry> = {}): StagedDiffEntry => ({
  oldMode: REGULAR_MODE,
  newMode: REGULAR_MODE,
  status: "M",
  path,
  ...overrides,
});

test("bot identity helpers recognize canonical GitHub bot accounts", () => {
  assert.equal(isCodexBotActor({ id: CODEX_BOT_USER_ID }), true);
  assert.equal(isCodexBotActor({ login: CODEX_BOT_USER_LOGIN }), true);
  assert.equal(isDependabotActor({ login: DEPENDABOT_USER_LOGIN }), true);
  assert.equal(isWebFlowBotActor({ login: WEB_FLOW_USER_LOGIN }), true);
  assert.equal(isKnownBotAccount("github-actions[bot]"), true);
  assert.equal(isKnownBotAccount("ordinary-user"), false);
});

test("PR reader normalizes PrSnapshotIR", () => {
  const snapshot = parseGitHubPrSnapshot({
    number: 88,
    headRefOid: "deadbeef1234",
    baseRefName: "main",
    state: "OPEN",
    isDraft: false,
    mergeable: "MERGEABLE",
    reviewDecision: "APPROVED",
    checks: [{ name: "ci", kind: "check", state: "SUCCESS" }],
    unresolvedThreads: [{ id: "t1", resolved: false, outdated: false, path: "a.ts" }],
    hadPreviousPassingCi: true,
    ownerGatePending: false,
  });

  assert.equal(snapshot.number, 88);
  assert.equal(snapshot.headSha, "deadbeef1234");
  assert.equal(snapshot.unresolvedThreads.length, 1);

  const queuedSnapshot = parseGitHubPrSnapshot({
    number: 89,
    headRefOid: "deadbeef5678",
    baseRefName: "main",
    state: "OPEN",
    isDraft: false,
    mergeable: "MERGEABLE",
    isInMergeQueue: true,
    autoMergeRequest: { mergeMethod: "REBASE" },
    checks: [],
    unresolvedThreads: [],
  });
  assert.equal(queuedSnapshot.isInMergeQueue, true);
  assert.deepEqual(queuedSnapshot.autoMergeRequest, { enabled: true, mergeMethod: "REBASE" });

  assert.throws(() => parseGitHubPrSnapshot({ number: -1 }), BoundaryParseError);
});

test("parseGitHubPrSnapshot fails closed when check status is COMPLETED with null conclusion", () => {
  const snapshot = parseGitHubPrSnapshot({
    number: 91,
    headRefOid: "deadbeef9999",
    checks: [
      { name: "completed-null-conclusion", status: "COMPLETED", conclusion: null },
      { name: "completed-state-only", state: "COMPLETED" },
      { name: "completed-success", status: "COMPLETED", conclusion: "SUCCESS" },
    ],
  });
  assert.deepEqual(
    snapshot.checks.map((check) => [check.name, check.state]),
    [
      ["completed-null-conclusion", "FAILURE"],
      ["completed-state-only", "FAILURE"],
      ["completed-success", "SUCCESS"],
    ],
  );
});

test("verified-commit helpers parse raw diffs, refuse paths outside the repository, and build GraphQL inputs", () => {
  assert.match(CREATE_COMMIT_ON_BRANCH_MUTATION, /createCommitOnBranch\(input: \$input\)/);

  const rawDiff = [
    `:${REGULAR_MODE} ${EXECUTABLE_MODE} ${"a".repeat(40)} ${"b".repeat(40)} M`,
    "scripts/run.sh",
    `:${REGULAR_MODE} 000000 ${"c".repeat(40)} ${"0".repeat(40)} D`,
    "docs/old.md",
    "",
  ].join("\0");
  const entries = parseGitRawCachedDiff(rawDiff);
  assert.equal(entries.length, 2);
  assert.equal(entries[0]?.status, "M");
  assert.equal(entries[1]?.status, "D");

  const valid = validateStagedEntries(entries);
  assert.equal(valid.ok, true);
  assert.equal(valid.hasExecutableModeChange, true);

  assert.equal(validateStagedEntries([]).ok, false);
  assert.equal(
    validateStagedEntries([stagedEntry("bad-link", { newMode: SYMLINK_MODE, status: "A" })]).ok,
    false,
  );
  assert.equal(
    validateStagedEntries([stagedEntry("submodule", { newMode: GITLINK_MODE, status: "A" })]).ok,
    false,
  );

  const outside = validateStagedEntries([stagedEntry("../escape.txt")]);
  assert.equal(outside.ok, false);
  assert.match(outside.reason, /outside the repository/);

  const settings = [".github/workflows/ci.yml", ".claude/settings.json", "docs/AGENTS.md"];
  assert.equal(validateStagedEntries(settings.map((file) => stagedEntry(file))).ok, true);

  const vars = buildCreateCommitOnBranchVariables({
    repositoryNameWithOwner: "melodic-software/ci-workflows",
    branchName: "automation/issue-12",
    expectedHeadOid: "d".repeat(40),
    headline: "fix(core): resolve issue #12",
    body: "  Body text  ",
    additions: [{ path: "src/a.ts", contents: "Y29uc3QgYSA9IDE7" }],
    deletions: [{ path: "src/b.ts" }],
  });
  assert.equal(vars.input.message.body, "Body text");
  assert.equal(vars.input.fileChanges.additions?.length, 1);
  assert.equal(vars.input.fileChanges.deletions?.length, 1);

  assert.equal(
    isExpectedHeadMismatchError('Expected branch to point to "abc" but it was "def"'),
    true,
  );
  assert.equal(isExpectedHeadMismatchError("transient network error"), false);
});
