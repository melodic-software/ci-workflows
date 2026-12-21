import assert from "node:assert/strict";
import test from "node:test";
import {
  BoundaryParseError,
  buildCreateCommitOnBranchVariables,
  CODEX_BOT_USER_ID,
  CODEX_BOT_USER_LOGIN,
  CREATE_COMMIT_ON_BRANCH_MUTATION,
  DEPENDABOT_USER_LOGIN,
  ENABLE_PR_AUTO_MERGE_MUTATION,
  EXECUTABLE_MODE,
  findLatestStickyPrVerdictComment,
  GITLINK_MODE,
  isCodexBotActor,
  isDependabotActor,
  isExpectedHeadMismatchError,
  isKnownBotAccount,
  isWebFlowBotActor,
  PR_FILES_GRAPHQL_QUERY,
  PR_METADATA_GRAPHQL_QUERY,
  paginatePullCommits,
  paginatePullFiles,
  parseGitHubPrSnapshot,
  parseGitRawCachedDiff,
  REGULAR_MODE,
  RESTRICTED_EXACT_PATHS,
  SYMLINK_MODE,
  toChangeRef,
  validateStagedEntries,
  WEB_FLOW_USER_LOGIN,
} from "./index.ts";

test("bot identity helpers recognize canonical GitHub bot accounts", () => {
  assert.equal(isCodexBotActor({ id: CODEX_BOT_USER_ID }), true);
  assert.equal(isCodexBotActor({ login: CODEX_BOT_USER_LOGIN }), true);
  assert.equal(isDependabotActor({ login: DEPENDABOT_USER_LOGIN }), true);
  assert.equal(isWebFlowBotActor({ login: WEB_FLOW_USER_LOGIN }), true);
  assert.equal(isKnownBotAccount("github-actions[bot]"), true);
  assert.equal(isKnownBotAccount("ordinary-user"), false);
});

test("PR reader normalizes PrSnapshotIR and reads canonical verdict markers", () => {
  const snapshot = parseGitHubPrSnapshot({
    number: 88,
    headRefOid: "deadbeef1234",
    baseRefName: "main",
    state: "OPEN",
    isDraft: false,
    mergeable: "MERGEABLE",
    reviewDecision: "APPROVED",
    checks: [{ name: "ci", kind: "check", state: "SUCCESS" }],
    unresolvedThreads: [
      { id: "t1", resolved: false, outdated: false, path: "a.ts" },
    ],
    hadPreviousPassingCi: true,
    ownerGatePending: false,
  });

  assert.equal(snapshot.number, 88);
  assert.equal(snapshot.headSha, "deadbeef1234");
  assert.equal(snapshot.unresolvedThreads.length, 1);

  assert.match(PR_METADATA_GRAPHQL_QUERY, /\bisInMergeQueue\b/u);
  assert.match(
    PR_METADATA_GRAPHQL_QUERY,
    /autoMergeRequest\s*\{\s*mergeMethod\s*\}/u,
  );
  assert.match(
    ENABLE_PR_AUTO_MERGE_MUTATION,
    /\$expectedHeadOid:\s*GitObjectID/u,
  );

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
  assert.deepEqual(queuedSnapshot.autoMergeRequest, {
    enabled: true,
    mergeMethod: "REBASE",
  });

  const changeRef = toChangeRef({
    owner: "example-org",
    repo: "example-repo",
    number: 88,
    headSha: "deadbeef1234",
  });
  assert.equal(changeRef.provider, "github");
  assert.equal(changeRef.id, "88");

  assert.throws(
    () => parseGitHubPrSnapshot({ number: -1 }),
    BoundaryParseError,
  );

  const comments = [
    {
      id: "c1",
      authorLogin: "evil-user",
      body: "<!-- automation-review-pull-request -->\n<!-- automation-review-pull-request:v1 sha=deadbeef1234 outcome=pass -->",
      createdAt: "2026-12-13T00:00:00Z",
    },
    {
      id: "c2",
      authorLogin: "github-actions[bot]",
      body: "<!-- automation-review-pull-request -->\n<!-- automation-review-pull-request:v1 sha=deadbeef1234 outcome=pass code=pass -->",
      createdAt: "2026-12-13T01:00:00Z",
    },
  ];
  const latest = findLatestStickyPrVerdictComment(comments);
  assert.equal(latest?.comment.id, "c2");
  assert.equal(latest?.marker.source, "automation");
  assert.equal(latest?.headSha, "deadbeef1234");

  const lanesVerdict = findLatestStickyPrVerdictComment([
    ...comments,
    {
      id: "c3",
      authorLogin: "melodic-automation-lanes[bot]",
      body: "<!-- automation-review-pull-request -->\n<!-- automation-review-pull-request:v1 sha=deadbeef1234 outcome=hold -->",
      createdAt: "2026-12-13T02:00:00Z",
    },
    {
      id: "c4",
      authorLogin: "melodic-automation-lanes",
      body: "<!-- automation-review-pull-request -->\n<!-- automation-review-pull-request:v1 sha=deadbeef1234 outcome=pass -->",
      createdAt: "2026-12-13T03:00:00Z",
    },
    {
      id: "c5",
      authorLogin: "other[bot]",
      body: "<!-- automation-review-pull-request -->\n<!-- automation-review-pull-request:v1 sha=deadbeef1234 outcome=pass -->",
      createdAt: "2026-12-13T04:00:00Z",
    },
  ]);
  assert.equal(lanesVerdict?.comment.id, "c3");
  assert.equal(lanesVerdict?.marker.meta.outcome, "hold");
});

test("GraphQL pagination readers fetch multi-page files and commits cleanly", async () => {
  assert.match(PR_FILES_GRAPHQL_QUERY, /\$after:\s*String/);

  const filesResult = await paginatePullFiles(async (after) => {
    if (after === null) {
      return {
        nodes: [
          {
            filename: "a.ts",
            status: "modified",
            additions: 10,
            deletions: 2,
            changes: 12,
          },
        ],
        pageInfo: { hasNextPage: true, endCursor: "cursor-1" },
      };
    }
    return {
      nodes: [
        {
          filename: "b.ts",
          status: "added",
          additions: 20,
          deletions: 0,
          changes: 20,
        },
      ],
      pageInfo: { hasNextPage: false, endCursor: null },
    };
  });
  assert.equal(filesResult.truncated, false);
  assert.equal(filesResult.items.length, 2);

  const commitsResult = await paginatePullCommits(async () => ({
    nodes: [{ sha: "abc1234", message: "feat: initial" }],
    pageInfo: { hasNextPage: false, endCursor: null },
  }));
  assert.equal(commitsResult.items[0]?.sha, "abc1234");
});

test("verified-commit helpers parse raw diffs, enforce restricted automation.json paths, and build GraphQL inputs", () => {
  assert.equal(RESTRICTED_EXACT_PATHS.has("automation.json"), true);
  assert.match(
    CREATE_COMMIT_ON_BRANCH_MUTATION,
    /createCommitOnBranch\(input: \$input\)/,
  );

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
    validateStagedEntries([
      {
        oldMode: REGULAR_MODE,
        newMode: SYMLINK_MODE,
        status: "A",
        path: "bad-link",
      },
    ]).ok,
    false,
  );
  assert.equal(
    validateStagedEntries([
      {
        oldMode: REGULAR_MODE,
        newMode: GITLINK_MODE,
        status: "A",
        path: "submodule",
      },
    ]).ok,
    false,
  );

  for (const restricted of [
    "automation.json",
    ".github/workflows/ci.yml",
    "../escape.txt",
  ]) {
    const blocked = validateStagedEntries([
      {
        oldMode: REGULAR_MODE,
        newMode: REGULAR_MODE,
        status: "M",
        path: restricted,
      },
    ]);
    assert.equal(blocked.ok, false, `Expected ${restricted} to be blocked`);
    assert.match(blocked.reason, /restricted/);
  }

  const relaxed = validateStagedEntries(
    [
      {
        oldMode: REGULAR_MODE,
        newMode: REGULAR_MODE,
        status: "M",
        path: "automation.json",
      },
    ],
    { enforceRestrictedPaths: false },
  );
  assert.equal(relaxed.ok, true);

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
    isExpectedHeadMismatchError(
      'Expected branch to point to "abc" but it was "def"',
    ),
    true,
  );
  assert.equal(isExpectedHeadMismatchError("transient network error"), false);
});
