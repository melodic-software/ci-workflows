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

const REPO = "melodic-software/example";
const REPO_ID = "1000000001";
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
    base: { ref: "main", sha: SHA_B, repo: { default_branch: "main" } },
    head: { sha: SHA_A, repo: { full_name: REPO, id: Number(REPO_ID) } },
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
  const res = validateDispatchedPullRequest(
    openPr({
      user: MEMBER,
      head: { sha: SHA_A, ref: "feat/demo", repo: { full_name: REPO, id: Number(REPO_ID) } },
    }),
    { repository: REPO, repositoryId: REPO_ID, prNumber: "42", inputHeadSha: SHA_A },
  );
  assert.deepEqual(res, {
    proceed: true,
    reason: "dispatch",
    prNumber: "42",
    headSha: SHA_A,
    prAuthor: "kyle-sexton",
    headRef: "feat/demo",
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
  for (const [overrides, reason] of [
    [{ state: "closed" }, "pull-request-not-open"],
    [{ draft: true }, "draft-pr"],
    [{ labels: [{ name: "Do-Not-Merge" }] }, "hold-label-present"],
    [{ head: { sha: SHA_A, repo: { full_name: "fork/repo", id: 999 } } }, "cross-repository-pr"],
    [{ head: { sha: SHA_B, repo: { full_name: REPO, id: Number(REPO_ID) } } }, "head-sha-mismatch"],
  ]) {
    assert.equal(
      validateDispatchedPullRequest(openPr(overrides), {
        repository: REPO,
        repositoryId: REPO_ID,
        prNumber: "42",
        inputHeadSha: SHA_A,
      }).reason,
      reason,
    );
  }
});

test("a version bump of a bot waits for its checks, and a person can still start its review", () => {
  const RELEASE_BOT = { id: 2, login: "melodic-release[bot]" };
  const reasonOf = ({
    action = "opened",
    user = RELEASE_BOT,
    ref = "version-bump/biome",
    ...rest
  }) =>
    evaluateReviewTrigger({
      eventName: "pull_request",
      repository: REPO,
      repositoryId: REPO_ID,
      trustedIds: new Set([MEMBER.id, RELEASE_BOT.id]),
      payload: {
        action,
        sender: action === "unlabeled" ? MEMBER : user,
        label: { name: "needs-human" },
        changes: { base: {} },
        pull_request: openPr({
          user,
          head: { sha: SHA_A, ref, repo: { full_name: REPO, id: Number(REPO_ID) } },
        }),
      },
      ...rest,
    }).reason;
  for (const action of ["opened", "synchronize", "reopened", "edited"]) {
    assert.equal(reasonOf({ action }), "version-bump-waits-for-checks", action);
  }
  assert.equal(reasonOf({ action: "unlabeled" }), "ok");
  assert.equal(reasonOf({ user: MEMBER }), "ok");
  assert.equal(reasonOf({ ref: "fix/demo" }), "ok");
  assert.equal(reasonOf({ allowWorkflowRun: false }), "ok");
});

const EXEMPT_DOCS = JSON.stringify({ exemptPathsPattern: "docs/.+|a\\.lock" });
const NEEDS_REVIEW = {
  proceed: true,
  reason: "standards-sync-needs-review",
  prNumber: "42",
  headSha: SHA_A,
  prAuthor: "melodic-standards-sync[bot]",
  headRef: "chore/standards-sync",
  needsHeadLookup: false,
  needsPullRequestCheck: false,
};
const NOT_REVIEWED = { proceed: false, reason: "standards-sync-bot-pr" };

function syncOptions({
  author = SYNC_BOT,
  sender = author,
  ref = "chore/standards-sync",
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
      sender,
      pull_request: openPr({
        user: author,
        head: { sha: SHA_A, ref, repo: { full_name: REPO, id: Number(REPO_ID) } },
        ...pr,
      }),
    },
  };
}

test("evaluateReviewTrigger skips melodic-standards-sync[bot] on chore/standards-sync only", () => {
  const skipped = evaluateReviewTrigger(syncOptions());
  assert.equal(skipped.proceed, false);
  assert.equal(skipped.reason, "standards-sync-bot-pr");

  const wrongBranch = evaluateReviewTrigger(syncOptions({ ref: "feat/other" }));
  assert.equal(wrongBranch.proceed, true);

  const humanSender = evaluateReviewTrigger(syncOptions({ sender: MEMBER }));
  assert.equal(humanSender.proceed, true);
});

const httpError = (status) => Object.assign(new Error(`HTTP ${status}`), { status });

function fakeGitHub({ exemptions, files = [] }) {
  const routes = [];
  const request = async (route) => {
    routes.push(route);
    const url = new URL(route, "https://api.example.invalid");
    if (url.pathname.includes("/contents/")) {
      if (exemptions === undefined) throw httpError(404);
      if (exemptions instanceof Error) throw exemptions;
      return new Response(exemptions);
    }
    if (files instanceof Error) throw files;
    const page = Number(url.searchParams.get("page"));
    const perPage = Number(url.searchParams.get("per_page"));
    const listed = files.slice((page - 1) * perPage, page * perPage);
    return Response.json(listed.map((file) => ({ status: "modified", ...file })));
  };
  return { request, routes };
}

test("a sync pull request stays unreviewed without an exemption file at its base commit", async () => {
  const { request, routes } = fakeGitHub({
    files: [{ filename: "src/app.ts" }, { filename: "src/new.ts", status: "added" }],
  });
  assert.deepEqual(await resolveReviewTrigger(syncOptions(), request), NOT_REVIEWED);
  assert.deepEqual(routes, [
    `/repos/${REPO}/pulls/42/files?per_page=100&page=1`,
    `/repos/${REPO}/contents/.github/standards-sync-review-exempt.json?ref=${SHA_B}`,
  ]);
});

for (const status of ["removed", "renamed", "changed"]) {
  test(`a sync pull request with a ${status} file is reviewed, with or without an exemption file`, async () => {
    const files = [{ filename: "docs/x.md" }, { filename: "docs/y.md", status }];
    for (const exemptions of [undefined, EXEMPT_DOCS]) {
      const { request } = fakeGitHub({ exemptions, files });
      assert.deepEqual(await resolveReviewTrigger(syncOptions(), request), NEEDS_REVIEW);
    }
  });
}

test("a sync pull request is reviewed when GitHub does not answer for the exemption file", async () => {
  const { request } = fakeGitHub({ exemptions: httpError(502), files: docs(1) });
  assert.deepEqual(await resolveReviewTrigger(syncOptions(), request), NEEDS_REVIEW);
});

const docs = (count) =>
  Array.from({ length: count }, (_, index) => ({ filename: `docs/${index}.md` }));

for (const [name, files, changedFiles, expected] of [
  ["every file is exempt", [{ filename: "docs/x.md" }, { filename: "a.lock" }], 2, NOT_REVIEWED],
  [
    "one file is not exempt",
    [{ filename: "docs/x.md" }, { filename: "src/app.ts" }],
    2,
    NEEDS_REVIEW,
  ],
  ["a path only contains an exempt one", [{ filename: "src/docs/x.md" }], 1, NEEDS_REVIEW],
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
      await resolveReviewTrigger(syncOptions({ changed_files: changedFiles }), request),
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
    assert.deepEqual(await resolveReviewTrigger(syncOptions(), request), NEEDS_REVIEW);
    const warnings = stdout.mock.calls
      .map((call) => String(call.arguments[0]))
      .filter((line) => line.startsWith("::warning "));
    assert.equal(warnings.length, 1);
    assert.ok(
      warnings[0].includes(
        'a non-empty string that JavaScript accepts as new RegExp(pattern, "u")',
      ),
    );
    assert.equal(routes.length, 2);
  });
}

for (const [name, overrides, expected] of [
  ["a draft", { draft: true }, { proceed: false, reason: "draft-pr" }],
  [
    "a held pull request",
    { labels: [{ name: "do-not-merge" }] },
    { proceed: false, reason: "hold-label-present" },
  ],
  ["a pull_request_target event", { eventName: "pull_request_target" }, NOT_REVIEWED],
  [
    "a person's pull request from the sync branch",
    { author: MEMBER },
    { ...NEEDS_REVIEW, reason: "ok", prAuthor: "kyle-sexton" },
  ],
]) {
  test(`${name} never reads the exemption file`, async () => {
    const { request, routes } = fakeGitHub({
      exemptions: EXEMPT_DOCS,
      files: [{ filename: "src/app.ts" }],
    });
    assert.deepEqual(await resolveReviewTrigger(syncOptions(overrides), request), expected);
    assert.deepEqual(routes, []);
  });
}

for (const base of [
  { ref: "feat/parent", repo: { default_branch: "main" } },
  { ref: "main" },
  undefined,
]) {
  test(`a pull request into base ${JSON.stringify(base)} is not reviewed`, () => {
    const refused = { proceed: false, reason: "non-default-base" };
    assert.deepEqual(
      evaluateReviewTrigger({
        eventName: "pull_request",
        repository: REPO,
        repositoryId: REPO_ID,
        payload: { action: "opened", pull_request: openPr({ base }) },
      }),
      refused,
    );
    assert.deepEqual(
      validateDispatchedPullRequest(openPr({ base }), {
        repository: REPO,
        repositoryId: REPO_ID,
        prNumber: "42",
        inputHeadSha: SHA_A,
      }),
      refused,
    );
  });
}

const require = createRequire(import.meta.url);
const { makeTemporaryDirectory } = require("../../scripts/temporary-directories.cjs");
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
  const [eventFile, outputFile] = ["event.json", "output"].map((name) => path.join(dir, name));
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
  return {
    proceed: output.proceed,
    reason: output.reason,
    prAuthor: output["pr-author"],
    headRef: output["head-ref"],
    lines,
  };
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
  ["a listed app", { user: LANES, sender: LANES, association: "CONTRIBUTOR" }, "ok"],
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
    assert.equal(
      result.lines.some((line) => line.includes("neither an organization member")),
      reason === "untrusted-author",
    );
  });
}

test("the start of a review fails when the list cannot be read", async (t) => {
  await assert.rejects(
    run(t, { user: MEMBER, sender: MEMBER, association: "MEMBER", STANDARDS_DIR: "" }),
    /trusted-actor list cannot be read/u,
  );
});

test("a dispatched review does not need the list", async (t) => {
  t.mock.method(globalThis, "fetch", async () =>
    Response.json(
      openPr({
        user: MEMBER,
        head: {
          sha: SHA_A,
          ref: "version-bump/biome",
          repo: { full_name: REPO, id: Number(REPO_ID) },
        },
      }),
    ),
  );
  const { proceed, prAuthor, headRef } = await run(t, {
    EVENT_NAME: "workflow_dispatch",
    GITHUB_REF: "refs/heads/main",
    INPUT_PR_NUMBER: "42",
    STANDARDS_DIR: "",
    VERIFY_PROCEED: "true",
  });
  assert.equal(proceed, "true");
  assert.equal(prAuthor, "kyle-sexton");
  assert.equal(headRef, "version-bump/biome");
});

test("stop outputs clear pr-author and head-ref", async (t) => {
  const result = await run(t, { user: OUTSIDER, sender: OUTSIDER, association: "NONE" });
  assert.equal(result.proceed, "false");
  assert.equal(result.prAuthor, "");
  assert.equal(result.headRef, "");
});

test("unlabeling needs-human triggers review re-evaluation while unsupported issue_comment events are refused", () => {
  const unlabeledNeedsHuman = evaluateReviewTrigger({
    eventName: "pull_request",
    repository: REPO,
    repositoryId: REPO_ID,
    payload: {
      action: "unlabeled",
      label: { name: "needs-human" },
      sender: MEMBER,
      pull_request: openPr({ user: MEMBER, author_association: "MEMBER" }),
    },
    trustedIds: new Set([MEMBER.id]),
  });
  assert.equal(unlabeledNeedsHuman.proceed, true);
  assert.equal(unlabeledNeedsHuman.reason, "ok");

  const unsupportedCommentEvent = evaluateReviewTrigger({
    eventName: "issue_comment",
    repository: REPO,
    repositoryId: REPO_ID,
    payload: {
      action: "created",
      sender: MEMBER,
      issue: { number: 23758, pull_request: {} },
      comment: { body: "Please review this again.", author_association: "OWNER" },
    },
    trustedIds: new Set([MEMBER.id]),
  });
  assert.equal(unsupportedCommentEvent.proceed, false);
  assert.equal(unsupportedCommentEvent.reason, "unsupported-event");
});

test("no pull_request event starts a review of a closed or merged pull request", async () => {
  const unread = () => assert.fail("a closed pull request needs no API read");
  for (const [action, eventName, state] of [
    ["unlabeled", "pull_request", { state: "closed", merged: true }],
    ["unlabeled", "pull_request", { state: "closed", merged: false }],
    ["synchronize", "pull_request", { state: "closed" }],
    ["ready_for_review", "pull_request", { state: "closed" }],
    ["synchronize", "pull_request_target", { state: "closed" }],
  ]) {
    const decision = await resolveReviewTrigger(
      {
        eventName,
        repository: REPO,
        repositoryId: REPO_ID,
        payload: {
          action,
          label: { name: "needs-human" },
          sender: MEMBER,
          pull_request: openPr({ user: MEMBER, author_association: "MEMBER", ...state }),
        },
        trustedIds: TRUSTED_IDS,
        requireChecksForReady: true,
        hasPassedReview: unread,
      },
      unread,
    );
    assert.deepEqual(decision, { proceed: false, reason: "pull-request-not-open" }, action);
  }
});

test("needs-human that the review lifts itself starts no second review of the same commit", () => {
  const lanesApp = { ...LANES, login: "melodic-automation-lanes[bot]", type: "Bot" };
  const reviewAfterRelease = (sender, labelName) =>
    evaluateReviewTrigger({
      eventName: "pull_request",
      repository: REPO,
      repositoryId: REPO_ID,
      payload: {
        action: "unlabeled",
        label: { name: labelName },
        sender,
        pull_request: openPr({ user: MEMBER, author_association: "MEMBER" }),
      },
      trustedIds: new Set([MEMBER.id, LANES.id]),
    });
  assert.deepEqual(reviewAfterRelease(lanesApp, "needs-human"), {
    proceed: false,
    reason: "unrelated-unlabel",
  });
  assert.equal(reviewAfterRelease({ ...lanesApp, type: "User" }, "needs-human").proceed, true);
  assert.equal(reviewAfterRelease(lanesApp, "do-not-merge").proceed, true);
});

test("adding a label starts no review", () => {
  const decision = evaluateReviewTrigger({
    eventName: "pull_request",
    repository: REPO,
    repositoryId: REPO_ID,
    payload: {
      action: "labeled",
      label: { name: "needs-human" },
      sender: MEMBER,
      pull_request: openPr({ user: MEMBER, author_association: "MEMBER" }),
    },
    trustedIds: new Set([MEMBER.id]),
  });
  assert.deepEqual(decision, { proceed: false, reason: "label-added" });
});

test("allowWorkflowRun: false fails closed on workflow_run without calling the API", async () => {
  let called = false;
  await assert.rejects(
    resolveReviewTrigger(
      {
        eventName: "workflow_run",
        allowWorkflowRun: false,
        repository: REPO,
        repositoryId: REPO_ID,
        payload: { workflow_run: { event: "pull_request", conclusion: "success" } },
      },
      async () => {
        called = true;
        throw new Error("should not call API");
      },
    ),
    /Inline resolve-trigger does not support workflow_run without actions: read/u,
  );
  assert.equal(called, false);
});

test("ready_for_review proceeds only when requireChecksForReady is true, checks passed, and head is unreviewed", async () => {
  const readyOptions = {
    eventName: "pull_request",
    requireChecksForReady: true,
    repository: REPO,
    repositoryId: REPO_ID,
    runId: 900,
    payload: {
      action: "ready_for_review",
      sender: MEMBER,
      repository: { default_branch: "main" },
      pull_request: {
        number: 42,
        state: "open",
        draft: false,
        labels: [],
        user: MEMBER,
        author_association: "MEMBER",
        base: { ref: "main" },
        head: { sha: SHA_A, ref: "feat/ready", repo: { full_name: REPO, id: REPO_ID } },
      },
    },
    trustedIds: new Set([MEMBER.id]),
  };

  const makeRequest =
    ({ checksRuns = [], comments = [], reviewRuns = [] }) =>
    async (route) => {
      if (route.includes("/workflows/pr-require-checks.yml/runs")) {
        return Response.json({ workflow_runs: checksRuns });
      }
      if (route.includes("/issues/42/comments")) {
        return Response.json(comments);
      }
      if (route.includes("/workflows/on-pull-request-review.yml/runs")) {
        return Response.json({ workflow_runs: reviewRuns });
      }
      throw new Error(`unexpected route: ${route}`);
    };

  const defaultOptOut = await resolveReviewTrigger(
    { ...readyOptions, requireChecksForReady: false },
    async () => {
      throw new Error("should not call API when requireChecksForReady is false");
    },
  );
  assert.equal(defaultOptOut.proceed, true);
  assert.equal(defaultOptOut.prNumber, "42");

  const inlineCaller = await resolveReviewTrigger(
    { ...readyOptions, allowWorkflowRun: false },
    async () => {
      throw new Error("should not call API when allowWorkflowRun is false");
    },
  );
  assert.equal(inlineCaller.proceed, true);
  assert.equal(inlineCaller.prNumber, "42");

  const noChecks = await resolveReviewTrigger(readyOptions, makeRequest({ checksRuns: [] }));
  assert.equal(noChecks.proceed, false);
  assert.equal(noChecks.reason, "checks-not-successful");

  const failedChecks = await resolveReviewTrigger(
    readyOptions,
    makeRequest({ checksRuns: [{ head_sha: SHA_A, conclusion: "failure" }] }),
  );
  assert.equal(failedChecks.proceed, false);
  assert.equal(failedChecks.reason, "checks-not-successful");

  const passedChecks = await resolveReviewTrigger(
    readyOptions,
    makeRequest({ checksRuns: [{ head_sha: SHA_A, conclusion: "success" }] }),
  );
  assert.equal(passedChecks.proceed, true);
  assert.equal(passedChecks.prNumber, "42");
  assert.equal(passedChecks.headSha, SHA_A);

  const alreadyReviewed = await resolveReviewTrigger(
    readyOptions,
    makeRequest({
      checksRuns: [{ head_sha: SHA_A, conclusion: "success" }],
      comments: [
        {
          user: { login: "melodic-automation-lanes[bot]" },
          body: `<!-- automation-review-pull-request -->\n<!-- automation-review-pull-request:v1 sha=${SHA_A} outcome=pass code=pass code_findings=0 security=pass security_findings=0 -->`,
        },
      ],
    }),
  );
  assert.equal(alreadyReviewed.proceed, false);
  assert.equal(alreadyReviewed.reason, "already-reviewed");
});
