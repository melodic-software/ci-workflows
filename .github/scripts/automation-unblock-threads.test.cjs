"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const HEAD = "a".repeat(40);
const CODEX = { __typename: "Bot", login: "chatgpt-codex-connector" };
const CLAUDE = { __typename: "Bot", login: "claude" };
const LANES_BOT = { __typename: "Bot", login: "melodic-automation-lanes" };
const OWNER = { __typename: "User", login: "owner" };

const comment = (overrides = {}) => ({
  author: CODEX,
  body: "![P2 Badge](https://example.test/P2) Check the null case",
  lastEditedAt: null,
  editor: null,
  userContentEdits: { totalCount: 0, nodes: [] },
  ...overrides,
});

/** A comment whose history names `editors`, the latest one first. */
const editedBy = (...editors) => ({
  lastEditedAt: "2026-12-10T02:00:00Z",
  editor: editors[0],
  userContentEdits: {
    totalCount: editors.length,
    nodes: editors.map((editor) => ({ editor })),
  },
});

const commentsOf = (...nodes) => ({ totalCount: nodes.length, nodes });

/** A thread the lane may close, as GitHub returns it. */
const closable = (overrides = {}) => ({
  id: "PRRT_1",
  isResolved: false,
  isOutdated: true,
  resolvedBy: null,
  pullRequest: {
    number: 7,
    headRefOid: HEAD,
    author: OWNER,
    authorAssociation: "MEMBER",
    repository: { nameWithOwner: "acme/demo" },
  },
  comments: commentsOf(comment()),
  ...overrides,
});

const READ_FIELDS = new Set(
  [...JSON.stringify(closable()).matchAll(/"(\w+)":/gu)].map(
    ([, name]) => name,
  ),
);

/** Runs the real step over `threads`, keyed by id as GitHub would return them. */
async function resolve(
  threads,
  resolveThread = () => true,
  reviewers = ["chatgpt-codex-connector", "claude"],
) {
  const { resolveAllowlistedThreads } = await import(
    pathToFileURL(path.join(__dirname, "automation-unblock-ops.mjs")).href
  );
  const contextFile = path.join(
    makeTemporaryDirectory("unblock-threads-"),
    "context.json",
  );
  fs.writeFileSync(
    contextFile,
    JSON.stringify({ configuredReviewerBots: reviewers }),
  );
  const closed = [];
  const logged = [];
  const warnings = [];
  const outputs = {};
  await resolveAllowlistedThreads({
    github: {
      graphql: async (query, { threadId }) => {
        if (!query.startsWith("mutation")) {
          for (const name of READ_FIELDS) {
            assert.match(query, new RegExp(`\\b${name}\\b`, "u"));
          }
          if (threads[threadId] instanceof Error) throw threads[threadId];
          return { node: threads[threadId] };
        }
        assert.ok(query.includes("resolveReviewThread("));
        const isResolved = resolveThread(threadId);
        closed.push(threadId);
        return {
          resolveReviewThread: { thread: { id: threadId, isResolved } },
        };
      },
    },
    context: { repo: { owner: "acme", repo: "demo" } },
    core: {
      info: (message) => logged.push(message),
      warning: (message) => warnings.push(message),
      setOutput: (name, value) => {
        outputs[name] = value;
      },
    },
    env: {
      PR_NUMBER: "7",
      EXPECTED_HEAD_SHA: HEAD,
      UNBLOCK_CONTEXT_FILE: contextFile,
      VALIDATED_THREADS_JSON: JSON.stringify(
        Object.keys(threads).map((id) => ({ id, reply: `Reply for ${id}` })),
      ),
    },
  });
  return {
    closed,
    logged,
    warnings,
    count: outputs["resolved-thread-count"],
    failed: outputs["failed-thread-count"],
    resolved: JSON.parse(outputs["resolved-threads-json"]),
  };
}

for (const [name, thread] of [
  ["an outdated reviewer bot thread", closable()],
  [
    "a thread another reviewer bot replied to",
    closable({
      comments: commentsOf(comment(), comment({ author: CLAUDE })),
    }),
  ],
  [
    "a thread whose comment its author edited",
    closable({
      comments: commentsOf(comment(editedBy(CODEX, CODEX))),
    }),
  ],
]) {
  test(`unblock closes ${name}`, async () => {
    const run = await resolve({ PRRT_1: thread });
    assert.deepEqual(run.closed, ["PRRT_1"]);
    assert.equal(run.count, "1");
    assert.deepEqual(run.resolved, [
      { id: "PRRT_1", reply: "Reply for PRRT_1" },
    ]);
  });
}

const { pullRequest } = closable();
for (const [name, thread] of [
  ["that is not outdated", closable({ isOutdated: false })],
  ["that is already closed", closable({ isResolved: true })],
  ["GitHub does not return", null],
  ["GitHub refuses to return", new Error("not accessible")],
  [
    "a person replied to",
    closable({ comments: commentsOf(comment(), comment({ author: OWNER })) }),
  ],
  [
    "a person started",
    closable({ comments: commentsOf(comment({ author: OWNER })) }),
  ],
  [
    "a deleted account commented on",
    closable({ comments: commentsOf(comment(), comment({ author: null })) }),
  ],
  [
    "a person with a reviewer bot's login started",
    closable({
      comments: commentsOf(
        comment({ author: { ...CODEX, __typename: "User" } }),
      ),
    }),
  ],
  [
    "another bot replied to",
    closable({
      comments: commentsOf(
        comment(),
        comment({ author: { __typename: "Bot", login: "dependabot" } }),
      ),
    }),
  ],
  [
    "our own bot replied to",
    closable({
      comments: commentsOf(comment(), comment({ author: LANES_BOT })),
    }),
  ],
  ["someone closed before", closable({ resolvedBy: { login: "owner" } })],
  [
    "our own bot started",
    closable({ comments: commentsOf(comment({ author: LANES_BOT })) }),
  ],
  [
    "another account edited",
    closable({
      comments: commentsOf(comment(editedBy(OWNER, CODEX))),
    }),
  ],
  [
    "another account edited before its author did",
    closable({
      comments: commentsOf(comment(editedBy(CODEX, OWNER, CODEX))),
    }),
  ],
  [
    "with an edit history GitHub cut short",
    closable({
      comments: commentsOf(
        comment({
          ...editedBy(CODEX),
          userContentEdits: { totalCount: 21, nodes: [{ editor: CODEX }] },
        }),
      ),
    }),
  ],
  [
    "edited without a history",
    closable({
      comments: commentsOf(
        comment({ ...editedBy(CODEX), userContentEdits: null }),
      ),
    }),
  ],
  [
    "an unknown account edited",
    closable({
      comments: commentsOf(comment({ lastEditedAt: "2026-12-10T02:00:00Z" })),
    }),
  ],
  [
    "with comments GitHub left out",
    closable({ comments: { totalCount: 101, nodes: [comment()] } }),
  ],
  ["with no comments", closable({ comments: commentsOf() })],
  [
    "rated critical",
    closable({
      comments: commentsOf(comment({ body: "Bug\n**Severity**: CRITICAL" })),
    }),
  ],
  [
    "a reviewer bot rated P0",
    closable({
      comments: commentsOf(comment({ body: "**![P0 Badge](x) Data loss**" })),
    }),
  ],
  [
    "on another pull request",
    closable({ pullRequest: { ...pullRequest, number: 8 } }),
  ],
  [
    "in another repository",
    closable({
      pullRequest: {
        ...pullRequest,
        repository: { nameWithOwner: "acme/other" },
      },
    }),
  ],
  [
    "on a pull request with newer commits",
    closable({ pullRequest: { ...pullRequest, headRefOid: "b".repeat(40) } }),
  ],
]) {
  test(`unblock leaves open a thread ${name}`, async () => {
    const run = await resolve({ PRRT_1: thread, PRRT_2: closable() });
    assert.deepEqual(run.closed, ["PRRT_2"]);
    assert.deepEqual(
      run.resolved.map(({ id }) => id),
      ["PRRT_2"],
    );
  });
}

const bot = (login) => ({ __typename: "Bot", login });
for (const [name, author, authorAssociation, closes] of [
  ["an owner", OWNER, "OWNER", true],
  ["a member", OWNER, "MEMBER", true],
  ["a collaborator", OWNER, "COLLABORATOR", false],
  ["someone who contributed before", OWNER, "CONTRIBUTOR", false],
  ["someone new", OWNER, "NONE", false],
  ["our lanes", LANES_BOT, "CONTRIBUTOR", false],
  ["the sync bot", bot("melodic-release"), "CONTRIBUTOR", false],
  ["Dependabot", bot("dependabot"), "CONTRIBUTOR", false],
  ["a bot that is a member", LANES_BOT, "MEMBER", false],
  ["a deleted account", null, "NONE", false],
  ["an author GitHub does not name", undefined, undefined, false],
]) {
  test(`unblock ${closes ? "closes" : "leaves open"} threads on a pull request by ${name}`, async () => {
    const run = await resolve({
      PRRT_1: closable({
        pullRequest: { ...pullRequest, author, authorAssociation },
      }),
    });
    assert.deepEqual(run.closed, closes ? ["PRRT_1"] : []);
    assert.equal(run.failed, "0");
    assert.equal(
      run.logged.some((line) => line.includes("not opened by an owner")),
      !closes,
    );
  });
}

for (const body of [
  "**CRITICAL — the token is logged**",
  "**CRITICAL: the token is logged**",
  "**Critical (blocking): the token is logged**",
  "**Blocking: the token is logged**",
  "This is a blocker.",
  "[CRITICAL] the token is logged",
  "_Critical_: the token is logged",
  "Two blockers remain",
  "🛑 The token is logged",
  "P0: the token is logged",
  "🔴 The token is logged",
  "Severity: not critical",
]) {
  test(`unblock leaves open a thread that says ${body}`, async () => {
    const run = await resolve({
      PRRT_1: closable({ comments: commentsOf(comment({ body })) }),
      PRRT_2: closable({
        comments: commentsOf(comment(), comment({ author: CLAUDE, body })),
      }),
    });
    assert.deepEqual(run.closed, []);
    assert.equal(run.failed, "0");
  });
}

for (const [name, body, closes] of [
  ["P1", "![P1 Badge](https://example.test/P1) Check the null case", true],
  ["P3", "![P3 Badge](https://example.test/P3) Check the null case", true],
  ["important", "Check the null case\n\nSeverity: IMPORTANT", true],
  ["a suggestion", "**Severity**: suggestion\n\nCheck the null case", true],
  [
    "important up front",
    "**Important: the reason is not true.** It says",
    true,
  ],
  [
    "a suggestion up front",
    "**Suggestion (wrong reference).** It points",
    true,
  ],
  ["important only in a sentence", "It is **important: read** this", false],
  ["important in bold", "**IMPORTANT** The reason is not true", true],
  ["important with a comma", "**IMPORTANT, wrong reason.** It says", true],
  [
    "a suggestion only by someone it quotes",
    "The text calls this severity: suggestion, but it drops data",
    false,
  ],
  [
    "P2 only in a later line",
    "It drops data\n\nNot a ![P2 Badge](https://example.test/P2)",
    false,
  ],
  ["nothing", "Trust-control widening: pinning is turned off", false],
  ["P1 only in a sentence", "This is not a P1 to me", false],
]) {
  test(`unblock ${closes ? "closes" : "leaves open"} a thread rated ${name}`, async () => {
    const run = await resolve({
      PRRT_1: closable({ comments: commentsOf(comment({ body })) }),
    });
    assert.deepEqual(run.closed, closes ? ["PRRT_1"] : []);
  });
}

test("unblock leaves open our own bots' threads even when they are configured as reviewers", async () => {
  const run = await resolve(
    {
      PRRT_1: closable({
        comments: commentsOf(comment({ author: LANES_BOT })),
      }),
    },
    () => true,
    ["melodic-automation-lanes"],
  );
  assert.deepEqual(run.closed, []);
});

test("unblock closes the next thread when closing one fails", async () => {
  const run = await resolve(
    { PRRT_1: closable(), PRRT_2: closable() },
    (id) => {
      if (id === "PRRT_1") throw new Error("not accessible");
      return true;
    },
  );
  assert.deepEqual(run.closed, ["PRRT_2"]);
  assert.equal(run.failed, "1");
  assert.equal(run.warnings.length, 1);
});

test("unblock hands on only the threads GitHub reports closed", async () => {
  const run = await resolve(
    { PRRT_1: closable(), PRRT_2: closable() },
    (id) => id === "PRRT_2",
  );
  assert.equal(run.count, "1");
  assert.equal(run.failed, "1");
  assert.deepEqual(
    run.resolved.map(({ id }) => id),
    ["PRRT_2"],
  );
  assert.equal(run.warnings.length, 1);
});

test("threads are closed in a job of their own that has no code and runs no agent", () => {
  const { jobs } = parseWorkflow(
    fs.readFileSync(
      path.join(__dirname, "../workflows/unblock-pull-request.yml"),
      "utf8",
    ),
  );
  const job = jobs["close-threads"];
  const hasPatch = "needs.unblock-pr.outputs.patch-artifact != ''";
  assert.deepEqual(job.needs, [
    "resolve-unblock",
    "unblock-pr",
    "push-unblock",
  ]);
  assert.equal(
    job.if,
    `\${{ always() && !cancelled() && needs.resolve-unblock.outputs.eligible == 'true' && needs.unblock-pr.outputs.outcome == 'success' && needs.unblock-pr.outputs.structured-output-artifact != '' && (needs.unblock-pr.outputs.patch-artifact == '' || needs.push-unblock.outputs.pushed == 'true') }}`,
  );
  assert.deepEqual(job.permissions, { contents: "read", "id-token": "write" });

  assert.deepEqual(
    job.steps.map(({ id, uses }) => id ?? uses.split("@")[0]),
    [
      "$/.github/actions/setup-pinned-node",
      "actions/download-artifact",
      "actions/download-artifact",
      "validate-threads",
      "mint",
      "resolve-threads",
      "$/.github/actions/delete-lane-token",
    ],
  );
  for (const { with: inputs } of job.steps) {
    assert.ok(!JSON.stringify(inputs).includes("patch-artifact"));
  }

  const step = (id) => job.steps.find((candidate) => candidate.id === id);
  const threads = "steps.validate-threads.outputs.validated-threads-json";
  const hasThreads = `${threads} != '' && ${threads} != '[]'`;
  assert.equal(
    step("mint").if,
    `\${{ ${hasThreads} && inputs.broker-url != '' && inputs.broker-audience != '' }}`,
  );
  const push = jobs["push-unblock"].steps.find(({ id }) => id === "mint");
  assert.deepEqual(step("mint").with, push.with);
  assert.equal(step("resolve-threads").if, `\${{ ${hasThreads} }}`);
  assert.equal(
    job.steps.at(-1).if,
    `\${{ always() && steps.mint.outputs.token != '' }}`,
  );
  assert.equal(
    step("validate-threads").env.AUTOMATION_UNBLOCK_HAS_PATCH,
    `\${{ ${hasPatch} }}`,
  );
  const { env } = step("resolve-threads");
  assert.equal(env.PR_NUMBER, `\${{ inputs.pr-number }}`);
  assert.equal(
    env.UNBLOCK_CONTEXT_FILE,
    step("validate-threads").env.AUTOMATION_UNBLOCK_CONTEXT_FILE,
  );
  assert.equal(
    env.EXPECTED_HEAD_SHA,
    `\${{ needs.push-unblock.outputs.head-sha || needs.resolve-unblock.outputs.head-sha }}`,
  );
});

test("the push job only pushes, and the comment hears from the closing job", () => {
  const { jobs } = parseWorkflow(
    fs.readFileSync(
      path.join(__dirname, "../workflows/unblock-pull-request.yml"),
      "utf8",
    ),
  );
  const push = JSON.stringify(jobs["push-unblock"]);
  assert.ok(!push.includes("threads"));
  assert.ok(!push.includes("context-artifact"));

  const publish = jobs["publish-unblock"];
  assert.ok(publish.needs.includes("close-threads"));
  const text = JSON.stringify(publish);
  assert.ok(!/push-unblock\.outputs\.resolved/u.test(text));
  const declared = Object.keys(jobs["close-threads"].outputs);
  const read = [...text.matchAll(/needs\.close-threads\.outputs\.([a-z-]+)/gu)];
  assert.ok(read.length > 0);
  for (const [, name] of read) assert.ok(declared.includes(name), name);
  assert.equal(
    publish.steps.find(({ id }) => id === "stage-publish").env.CLOSING_FAILED,
    `\${{ needs.close-threads.result == 'failure' || needs.close-threads.result == 'cancelled' || needs.close-threads.outputs.failed-thread-count != '0' && needs.close-threads.outputs.failed-thread-count != '' }}`,
  );
});
