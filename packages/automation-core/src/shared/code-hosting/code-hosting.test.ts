import assert from "node:assert/strict";
import test from "node:test";
import {
  BoundaryParseError,
  CODEX_BOT_USER_ID,
  CODEX_BOT_USER_LOGIN,
  DEPENDABOT_USER_LOGIN,
  findLatestStickyPrVerdictComment,
  isCodexBotActor,
  isDependabotActor,
  isKnownBotAccount,
  isWebFlowBotActor,
  PR_FILES_GRAPHQL_QUERY,
  paginatePullCommits,
  paginatePullFiles,
  parseGitHubPrSnapshot,
  toChangeRef,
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

test("PR reader normalizes PrSnapshotIR and dual-reads verdict markers", () => {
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
