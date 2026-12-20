import assert from "node:assert/strict";
import { test } from "node:test";

import {
  isTrustedAutomationBotComment,
  isTrustedAutomationBotLogin,
  normalizeBotBaseLogin,
} from "./github-bots.ts";
import {
  ensureOpenPullRequest,
  findLatestTrustedStickyComment,
  upsertIssueComment,
  upsertStickyComment,
} from "./github-comments.ts";

test("trusted automation bot login and comment helpers normalize REST and GraphQL actors", () => {
  assert.equal(normalizeBotBaseLogin("GitHub-Actions[bot] "), "github-actions");
  assert.equal(
    isTrustedAutomationBotLogin("melodic-automation-lanes[bot]"),
    true,
  );
  assert.equal(
    isTrustedAutomationBotLogin("melodic-release", ["melodic-release"]),
    true,
  );
  assert.equal(isTrustedAutomationBotLogin("random-user"), false);
  assert.equal(
    isTrustedAutomationBotComment({
      user: { login: "github-actions[bot]", type: "Bot" },
    }),
    true,
  );
  assert.equal(
    isTrustedAutomationBotComment({
      author: { login: "melodic-automation-lanes", __typename: "Bot" },
    }),
    true,
  );
  assert.equal(
    isTrustedAutomationBotComment({
      user: { login: "github-actions[bot]", type: "User" },
    }),
    false,
  );
  assert.equal(
    isTrustedAutomationBotComment(
      { user: { login: "github-actions[bot]" } },
      { requireBotType: false },
    ),
    true,
  );
});

test("upsertStickyComment ignores untrusted markers, updates latest trusted comment, and handles 404 fallback", async () => {
  const calls: string[] = [];
  const github = {
    paginate: async () => [
      {
        id: 1,
        user: { login: "attacker", type: "User" },
        body: "<!-- marker --> spoof",
      },
      {
        id: 2,
        user: { login: "github-actions[bot]", type: "Bot" },
        body: "<!-- marker --> first",
      },
      {
        id: 3,
        user: { login: "melodic-automation-lanes[bot]", type: "Bot" },
        body: "<!-- marker --> latest",
      },
    ],
    rest: {
      issues: {
        listComments: async () => ({ data: [] }),
        updateComment: async ({
          comment_id,
        }: {
          readonly comment_id: number;
        }) => {
          calls.push(`update:${comment_id}`);
        },
        createComment: async () => {
          calls.push("create");
          return { data: { id: 99 } };
        },
      },
    },
  };

  const res = await upsertStickyComment({
    github,
    repo: { owner: "melodic-software", repo: "ci-workflows" },
    issueNumber: 10,
    body: "<!-- marker --> updated",
    markers: ["<!-- marker -->"],
  });
  assert.deepEqual(res, { id: 3, action: "updated" });
  assert.deepEqual(calls, ["update:3"]);

  const matched = findLatestTrustedStickyComment({
    comments: await github.paginate(),
    markers: ["<!-- marker -->"],
  });
  assert.equal(matched?.id, 3);

  const fallbackCalls: string[] = [];
  const resFallback = await upsertIssueComment({
    github: {
      rest: {
        issues: {
          listComments: async () => ({ data: [] }),
          updateComment: async () => {
            fallbackCalls.push("update-404");
            const err = new Error("Not Found") as Error & { status?: number };
            err.status = 404;
            throw err;
          },
          createComment: async () => {
            fallbackCalls.push("create");
            return { data: { id: 42 } };
          },
        },
      },
    },
    repo: { owner: "melodic-software", repo: "ci-workflows" },
    issueNumber: 10,
    body: "fresh",
    existingCommentId: 7,
    tolerateNotFound: true,
  });
  assert.deepEqual(resFallback, { id: 42, action: "created" });
  assert.deepEqual(fallbackCalls, ["update-404", "create"]);
});

test("ensureOpenPullRequest reuses existing open PR or creates a new one", async () => {
  const existing = await ensureOpenPullRequest({
    github: {
      rest: {
        issues: {
          listComments: async () => ({ data: [] }),
          updateComment: async () => {},
          createComment: async () => ({ data: { id: 1 } }),
        },
        pulls: {
          list: async () => ({ data: [{ number: 55 }] }),
          create: async () => {
            throw new Error("should not create");
          },
        },
      },
    },
    repo: { owner: "o", repo: "r" },
    head: "chore/tidy-code",
    base: "main",
    title: "t",
    body: "b",
  });
  assert.deepEqual(existing, { number: 55, created: false });

  const created = await ensureOpenPullRequest({
    github: {
      rest: {
        issues: {
          listComments: async () => ({ data: [] }),
          updateComment: async () => {},
          createComment: async () => ({ data: { id: 1 } }),
        },
        pulls: {
          list: async () => ({ data: [] }),
          create: async () => ({ data: { number: 77 } }),
        },
      },
    },
    repo: { owner: "o", repo: "r" },
    head: "chore/tidy-code",
    base: "main",
    title: "t",
    body: "b",
  });
  assert.deepEqual(created, { number: 77, created: true });
});
