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

  const forbiddenCalls: string[] = [];
  const resForbiddenFallback = await upsertStickyComment({
    github: {
      paginate: async () => [
        {
          id: 11,
          user: { login: "github-actions[bot]", type: "Bot" },
          body: "<!-- marker --> authored by old bot",
        },
      ],
      rest: {
        issues: {
          listComments: async () => ({ data: [] }),
          updateComment: async () => {
            forbiddenCalls.push("update-403");
            const err = new Error(
              "Resource not accessible by integration",
            ) as Error & { status?: number };
            err.status = 403;
            throw err;
          },
          createComment: async () => {
            forbiddenCalls.push("create");
            return { data: { id: 55 } };
          },
        },
      },
    },
    repo: { owner: "melodic-software", repo: "ci-workflows" },
    issueNumber: 10,
    body: "<!-- marker --> fresh from new bot",
    markers: ["<!-- marker -->"],
  });
  assert.deepEqual(resForbiddenFallback, { id: 55, action: "created" });
  assert.deepEqual(forbiddenCalls, ["update-403", "create"]);

  await assert.rejects(
    () =>
      upsertIssueComment({
        github: {
          rest: {
            issues: {
              listComments: async () => ({ data: [] }),
              updateComment: async () => {
                const err = new Error("Forbidden") as Error & {
                  status?: number;
                };
                err.status = 403;
                throw err;
              },
              createComment: async () => {
                throw new Error("should not create when opt-out");
              },
            },
          },
        },
        repo: { owner: "melodic-software", repo: "ci-workflows" },
        issueNumber: 10,
        body: "fresh",
        existingCommentId: 11,
        tolerateForbidden: false,
      }),
    /Forbidden/u,
  );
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

test("upsertStickyComment passes its page cap, trust and tolerance options on", async () => {
  const calls: string[] = [];
  const release = {
    id: 7,
    user: { login: "melodic-release[bot]", type: "User" },
    body: "<!-- m -->",
  };
  const params = {
    github: {
      rest: {
        issues: {
          listComments: async ({ page }: { readonly page?: number }) => {
            calls.push(`list:${page}`);
            return { data: Array.from({ length: 100 }, () => release) };
          },
          updateComment: async () => {
            calls.push("update");
            throw Object.assign(new Error("Forbidden"), { status: 403 });
          },
          createComment: async () => {
            calls.push("create");
            return { data: { id: 8 } };
          },
        },
      },
    },
    repo: { owner: "o", repo: "r" },
    issueNumber: 1,
    body: "<!-- m -->",
    markers: ["<!-- m -->"],
    maxPages: 2,
  };
  const trusted = {
    requireBotType: false,
    extraBaseLogins: ["melodic-release"],
  };

  assert.deepEqual(await upsertStickyComment(params), {
    id: 8,
    action: "created",
  });
  assert.deepEqual(calls.splice(0), ["list:1", "list:2", "create"]);

  assert.deepEqual(
    await upsertStickyComment({ ...params, ...trusted, comments: [release] }),
    { id: 8, action: "created" },
  );
  assert.deepEqual(calls.splice(0), ["update", "create"]);

  await assert.rejects(
    upsertStickyComment({
      ...params,
      ...trusted,
      comments: [release],
      tolerateForbidden: false,
    }),
    /Forbidden/u,
  );
  assert.deepEqual(calls, ["update"]);
});
