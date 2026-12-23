import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import process from "node:process";
import { test } from "node:test";
import {
  evaluateReviewTrigger,
  main,
  resolveReviewTrigger,
  validateDispatchedPullRequest,
} from "./resolve.mjs";

const REPO = "melodic-software/claude-code-plugins";
const REPO_ID = "1277265216";
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const MEMBER = { id: 1, login: "kyle-sexton" };
const SYNC_BOT = { id: 300666570, login: "melodic-standards-sync[bot]" };
const TRUSTED_IDS = new Set([MEMBER.id, SYNC_BOT.id]);

function openPr(overrides = {}) {
  return {
    number: 42,
    state: "open",
    draft: false,
    labels: [],
    head: {
      sha: SHA_A,
      repo: { full_name: REPO, id: Number(REPO_ID) },
    },
    ...overrides,
  };
}

test("workflow_dispatch always requests live PR check even when inputHeadSha is valid", () => {
  const res = evaluateReviewTrigger({
    eventName: "workflow_dispatch",
    ref: "refs/heads/main",
    repository: REPO,
    repositoryId: REPO_ID,
    verifyProceed: "true",
    inputPrNumber: "42",
    inputHeadSha: SHA_A,
  });
  assert.equal(res.proceed, true);
  assert.equal(res.needsPullRequestCheck, true);
  assert.equal(res.headSha, SHA_A);
});

test("workflow_dispatch refuses malformed non-empty inputHeadSha", () => {
  const res = evaluateReviewTrigger({
    eventName: "workflow_dispatch",
    ref: "refs/heads/main",
    repository: REPO,
    repositoryId: REPO_ID,
    verifyProceed: "true",
    inputPrNumber: "42",
    inputHeadSha: "not-a-sha",
  });
  assert.equal(res.proceed, false);
  assert.equal(res.reason, "invalid-head-sha");
});

test("validateDispatchedPullRequest accepts an open, non-draft, unheld, same-repo PR at matching head", () => {
  const res = validateDispatchedPullRequest(openPr(), {
    repository: REPO,
    repositoryId: REPO_ID,
    prNumber: "42",
    inputHeadSha: SHA_A,
  });
  assert.deepEqual(res, {
    proceed: true,
    reason: "dispatch",
    prNumber: "42",
    headSha: SHA_A,
  });
});

test("validateDispatchedPullRequest resolves head SHA when inputHeadSha is omitted", () => {
  const res = validateDispatchedPullRequest(openPr(), {
    repository: REPO,
    repositoryId: REPO_ID,
    prNumber: "42",
    inputHeadSha: "",
  });
  assert.equal(res.proceed, true);
  assert.equal(res.headSha, SHA_A);
});

test("validateDispatchedPullRequest rejects closed, draft, held, cross-repo, and stale-SHA PRs", () => {
  assert.equal(
    validateDispatchedPullRequest(openPr({ state: "closed" }), {
      repository: REPO,
      repositoryId: REPO_ID,
      prNumber: "42",
      inputHeadSha: SHA_A,
    }).reason,
    "pull-request-not-open",
  );
  assert.equal(
    validateDispatchedPullRequest(openPr({ draft: true }), {
      repository: REPO,
      repositoryId: REPO_ID,
      prNumber: "42",
      inputHeadSha: SHA_A,
    }).reason,
    "draft-pr",
  );
  assert.equal(
    validateDispatchedPullRequest(
      openPr({ labels: [{ name: "Do-Not-Merge" }] }),
      {
        repository: REPO,
        repositoryId: REPO_ID,
        prNumber: "42",
        inputHeadSha: SHA_A,
      },
    ).reason,
    "hold-label-present",
  );
  assert.equal(
    validateDispatchedPullRequest(
      openPr({
        head: { sha: SHA_A, repo: { full_name: "fork/repo", id: 999 } },
      }),
      {
        repository: REPO,
        repositoryId: REPO_ID,
        prNumber: "42",
        inputHeadSha: SHA_A,
      },
    ).reason,
    "cross-repository-pr",
  );
  assert.equal(
    validateDispatchedPullRequest(
      openPr({
        head: { sha: SHA_B, repo: { full_name: REPO, id: Number(REPO_ID) } },
      }),
      {
        repository: REPO,
        repositoryId: REPO_ID,
        prNumber: "42",
        inputHeadSha: SHA_A,
      },
    ).reason,
    "head-sha-mismatch",
  );
});

test("evaluateReviewTrigger skips melodic-standards-sync[bot] on chore/standards-sync only", () => {
  const skipped = evaluateReviewTrigger({
    eventName: "pull_request",
    repository: REPO,
    repositoryId: REPO_ID,
    trustedIds: TRUSTED_IDS,
    payload: {
      action: "synchronize",
      sender: SYNC_BOT,
      pull_request: openPr({
        user: SYNC_BOT,
        head: {
          sha: SHA_A,
          ref: "chore/standards-sync",
          repo: { full_name: REPO, id: Number(REPO_ID) },
        },
      }),
    },
  });
  assert.equal(skipped.proceed, false);
  assert.equal(skipped.reason, "standards-sync-bot-pr");

  const wrongBranch = evaluateReviewTrigger({
    eventName: "pull_request",
    repository: REPO,
    repositoryId: REPO_ID,
    trustedIds: TRUSTED_IDS,
    payload: {
      action: "synchronize",
      sender: SYNC_BOT,
      pull_request: openPr({
        user: SYNC_BOT,
        head: {
          sha: SHA_A,
          ref: "feat/other",
          repo: { full_name: REPO, id: Number(REPO_ID) },
        },
      }),
    },
  });
  assert.equal(wrongBranch.proceed, true);

  const humanSender = evaluateReviewTrigger({
    eventName: "pull_request",
    repository: REPO,
    repositoryId: REPO_ID,
    trustedIds: TRUSTED_IDS,
    payload: {
      action: "synchronize",
      sender: MEMBER,
      pull_request: openPr({
        user: SYNC_BOT,
        head: {
          sha: SHA_A,
          ref: "chore/standards-sync",
          repo: { full_name: REPO, id: Number(REPO_ID) },
        },
      }),
    },
  });
  assert.equal(humanSender.proceed, true);
});

const EXEMPT_DOCS = JSON.stringify({ exemptPathsPattern: "docs/.+|a\\.lock" });
const NEEDS_REVIEW = {
  proceed: true,
  reason: "standards-sync-needs-review",
  prNumber: "42",
  headSha: SHA_A,
  needsHeadLookup: false,
  needsPullRequestCheck: false,
};
const NOT_REVIEWED = { proceed: false, reason: "standards-sync-bot-pr" };

function syncOptions({
  author = SYNC_BOT,
  eventName = "pull_request",
  ...pr
} = {}) {
  return {
    eventName,
    repository: REPO,
    repositoryId: REPO_ID,
    trustedIds: TRUSTED_IDS,
    payload: {
      action: "synchronize",
      sender: author,
      pull_request: openPr({
        user: author,
        base: { sha: SHA_B },
        head: {
          sha: SHA_A,
          ref: "chore/standards-sync",
          repo: { full_name: REPO, id: Number(REPO_ID) },
        },
        ...pr,
      }),
    },
  };
}

function fakeGitHub({ exemptions, files = [] }) {
  const routes = [];
  const request = async (route) => {
    routes.push(route);
    const url = new URL(route, "https://api.example.invalid");
    if (url.pathname.includes("/contents/")) {
      if (exemptions === undefined) throw new Error("HTTP 404");
      return new Response(exemptions);
    }
    if (files instanceof Error) throw files;
    const page = Number(url.searchParams.get("page"));
    const perPage = Number(url.searchParams.get("per_page"));
    return Response.json(files.slice((page - 1) * perPage, page * perPage));
  };
  return { request, routes };
}

test("a sync pull request stays unreviewed without an exemption file at its base commit", async () => {
  const { request, routes } = fakeGitHub({
    files: [{ filename: "src/app.ts" }],
  });
  assert.deepEqual(
    await resolveReviewTrigger(syncOptions(), request),
    NOT_REVIEWED,
  );
  assert.deepEqual(routes, [
    `/repos/${REPO}/contents/.github/standards-sync-review-exempt.json?ref=${SHA_B}`,
  ]);
});

const docs = (count) =>
  Array.from({ length: count }, (_, index) => ({
    filename: `docs/${index}.md`,
  }));

for (const [name, files, changedFiles, expected] of [
  [
    "every file is exempt",
    [{ filename: "docs/x.md" }, { filename: "a.lock" }],
    2,
    NOT_REVIEWED,
  ],
  [
    "one file is not exempt",
    [{ filename: "docs/x.md" }, { filename: "src/app.ts" }],
    2,
    NEEDS_REVIEW,
  ],
  [
    "a path only contains an exempt one",
    [{ filename: "src/docs/x.md" }],
    1,
    NEEDS_REVIEW,
  ],
  [
    "a file is renamed from outside the exempt paths",
    [
      {
        filename: "docs/x.md",
        previous_filename: "src/x.md",
        status: "renamed",
      },
    ],
    1,
    NEEDS_REVIEW,
  ],
  [
    "a file is renamed out of the exempt paths",
    [
      {
        filename: "src/x.md",
        previous_filename: "docs/x.md",
        status: "renamed",
      },
    ],
    1,
    NEEDS_REVIEW,
  ],
  ["two full pages are exempt", docs(200), 200, NOT_REVIEWED],
  [
    "the second page has a file that is not exempt",
    [...docs(100), { filename: "src/app.ts" }],
    101,
    NEEDS_REVIEW,
  ],
  ["GitHub lists only some of the files", docs(1), 2, NEEDS_REVIEW],
  ["the file list fails", new Error("HTTP 502"), 1, NEEDS_REVIEW],
]) {
  test(`sync pull request: ${name}`, async () => {
    const { request } = fakeGitHub({ exemptions: EXEMPT_DOCS, files });
    assert.deepEqual(
      await resolveReviewTrigger(
        syncOptions({ changed_files: changedFiles }),
        request,
      ),
      expected,
    );
  });
}

for (const exemptions of [
  "not json",
  "null",
  "{}",
  JSON.stringify({ exemptPathsPattern: "" }),
  JSON.stringify({ exemptPathsPattern: "(" }),
  JSON.stringify({ exemptPathsPattern: ".*)|(?:x" }),
  JSON.stringify({ exemptPathsPattern: "docs\\-x/.+" }),
]) {
  test(`a sync pull request is reviewed, with the rule to follow, when the exemption file holds ${exemptions}`, async (t) => {
    const { request, routes } = fakeGitHub({ exemptions, files: docs(1) });
    const write = process.stdout.write.bind(process.stdout);
    const stdout = t.mock.method(process.stdout, "write", write);
    assert.deepEqual(
      await resolveReviewTrigger(syncOptions(), request),
      NEEDS_REVIEW,
    );
    const warnings = stdout.mock.calls
      .map((call) => String(call.arguments[0]))
      .filter((line) => line.startsWith("::warning "));
    assert.equal(warnings.length, 1);
    assert.ok(
      warnings[0].includes(
        'a non-empty string that JavaScript accepts as new RegExp(pattern, "u")',
      ),
    );
    assert.equal(routes.length, 1);
  });
}

for (const [name, overrides, expected] of [
  ["a draft", { draft: true }, { proceed: false, reason: "draft-pr" }],
  [
    "a held pull request",
    { labels: [{ name: "do-not-merge" }] },
    { proceed: false, reason: "hold-label-present" },
  ],
  [
    "a pull_request_target event",
    { eventName: "pull_request_target" },
    NOT_REVIEWED,
  ],
  [
    "a person's pull request from the sync branch",
    { author: MEMBER },
    { ...NEEDS_REVIEW, reason: "ok" },
  ],
]) {
  test(`${name} never reads the exemption file`, async () => {
    const { request, routes } = fakeGitHub({
      exemptions: EXEMPT_DOCS,
      files: [{ filename: "src/app.ts" }],
    });
    assert.deepEqual(
      await resolveReviewTrigger(syncOptions(overrides), request),
      expected,
    );
    assert.deepEqual(routes, []);
  });
}

const require = createRequire(import.meta.url);
const {
  makeTemporaryDirectory,
} = require("../../scripts/temporary-directories.cjs");
const {
  LANES_BOT,
  LISTED_PERSON,
  STANDARDS_DIR,
} = require("../../scripts/trusted-list-fixture.cjs");
const LISTED = { id: LISTED_PERSON.databaseId };
const LANES = { id: LANES_BOT.databaseId };
const OUTSIDER = { id: 99, login: "someone" };

async function run(t, { sender, user, association, ...env }) {
  const dir = makeTemporaryDirectory("review-trigger-");
  const [eventFile, outputFile] = ["event.json", "output"].map((name) =>
    path.join(dir, name),
  );
  writeFileSync(
    eventFile,
    JSON.stringify({
      action: "synchronize",
      sender,
      pull_request: openPr({ user, author_association: association }),
    }),
  );
  const lines = [];
  t.mock.method(process.stdout, "write", (text) => lines.push(text) > 0);
  try {
    await main({
      EVENT_NAME: "pull_request",
      GITHUB_EVENT_PATH: eventFile,
      GITHUB_OUTPUT: outputFile,
      GITHUB_REPOSITORY: REPO,
      GITHUB_REPOSITORY_ID: REPO_ID,
      STANDARDS_DIR,
      ...env,
    });
  } finally {
    t.mock.restoreAll();
  }
  const output = Object.fromEntries(
    readFileSync(outputFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => line.split("=")),
  );
  return { proceed: output.proceed, reason: output.reason, lines };
}

for (const [name, pull, reason] of [
  [
    "a member who is not on the list",
    { user: MEMBER, sender: MEMBER, association: "MEMBER" },
    "ok",
  ],
  [
    "a listed person who is not a member",
    { user: LISTED, sender: LISTED, association: "CONTRIBUTOR" },
    "ok",
  ],
  [
    "a listed app",
    { user: LANES, sender: LANES, association: "CONTRIBUTOR" },
    "ok",
  ],
  [
    "a listed app that pushes to a member's pull request",
    { user: MEMBER, sender: LANES, association: "MEMBER" },
    "ok",
  ],
  [
    "an outside collaborator",
    { user: OUTSIDER, sender: OUTSIDER, association: "COLLABORATOR" },
    "untrusted-author",
  ],
  [
    "an app that is not listed",
    { user: OUTSIDER, sender: OUTSIDER, association: "NONE" },
    "untrusted-author",
  ],
  [
    "an outsider whose pull request a listed app updates",
    { user: OUTSIDER, sender: LANES, association: "COLLABORATOR" },
    "untrusted-author",
  ],
  [
    "an app that is not listed and pushes to a member's pull request",
    { user: MEMBER, sender: OUTSIDER, association: "MEMBER" },
    "untrusted-sender",
  ],
]) {
  test(`a review ${reason === "ok" ? "starts" : "does not start"} for ${name}`, async (t) => {
    const result = await run(t, pull);
    assert.equal(result.reason, reason);
    assert.equal(result.proceed, String(reason === "ok"));
    assert.deepEqual(
      result.lines.map((line) => /account id (\d+)/u.exec(line)?.[1]),
      reason === "ok" ? [] : [String(OUTSIDER.id)],
    );
  });
}

test("the start of a review fails when the list cannot be read", async (t) => {
  await assert.rejects(
    run(t, {
      user: MEMBER,
      sender: MEMBER,
      association: "MEMBER",
      STANDARDS_DIR: "",
    }),
    /trusted-actor list cannot be read/u,
  );
});

test("a dispatched review does not need the list", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json(openPr()));
  const { proceed } = await run(t, {
    EVENT_NAME: "workflow_dispatch",
    GITHUB_REF: "refs/heads/main",
    INPUT_PR_NUMBER: "42",
    STANDARDS_DIR: "",
    VERIFY_PROCEED: "true",
  });
  assert.equal(proceed, "true");
});
