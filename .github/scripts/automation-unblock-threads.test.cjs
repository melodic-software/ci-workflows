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
const LANES_BOT = { __typename: "Bot", login: "melodic-automation-lanes" };
const OWNER = { __typename: "User", login: "owner" };

const comment = (overrides = {}) => ({
  author: CODEX,
  body: "![P2 Badge](https://example.test/P2) Check the null case",
  lastEditedAt: null,
  editor: null,
  ...overrides,
});

const commentsOf = (...nodes) => ({ totalCount: nodes.length, nodes });

/** A thread the lane may close, as GitHub returns it. */
const closable = (overrides = {}) => ({
  id: "PRRT_1",
  isResolved: false,
  isOutdated: true,
  pullRequest: {
    number: 7,
    headRefOid: HEAD,
    repository: { nameWithOwner: "acme/demo" },
  },
  comments: commentsOf(comment()),
  ...overrides,
});

/** Runs the real step over `threads`, keyed by id as GitHub would return them. */
async function resolve(threads, resolveThread = () => true) {
  const { resolveAllowlistedThreads } = await import(
    pathToFileURL(path.join(__dirname, "automation-unblock-ops.mjs")).href
  );
  const contextFile = path.join(
    makeTemporaryDirectory("unblock-threads-"),
    "context.json",
  );
  fs.writeFileSync(
    contextFile,
    JSON.stringify({ configuredReviewerBots: ["chatgpt-codex-connector"] }),
  );
  const closed = [];
  const warnings = [];
  const outputs = {};
  await resolveAllowlistedThreads({
    github: {
      graphql: async (query, { threadId }) => {
        if (!query.startsWith("mutation")) {
          if (threads[threadId] instanceof Error) throw threads[threadId];
          return { node: threads[threadId] };
        }
        closed.push(threadId);
        return {
          resolveReviewThread: {
            thread: { id: threadId, isResolved: resolveThread(threadId) },
          },
        };
      },
    },
    context: { repo: { owner: "acme", repo: "demo" } },
    core: {
      info() {},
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
    warnings,
    count: outputs["resolved-thread-count"],
    resolved: JSON.parse(outputs["resolved-threads-json"]),
  };
}

for (const [name, thread] of [
  ["an outdated reviewer bot thread", closable()],
  [
    "a thread our own bot replied to",
    closable({
      comments: commentsOf(comment(), comment({ author: LANES_BOT })),
    }),
  ],
  [
    "a thread whose comment its author edited",
    closable({
      comments: commentsOf(
        comment({ editor: CODEX, lastEditedAt: "2026-12-10T02:00:00Z" }),
      ),
    }),
  ],
  [
    "a thread that says the problem is not critical",
    closable({
      comments: commentsOf(comment({ body: "Severity: not critical" })),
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
    "our own bot started",
    closable({ comments: commentsOf(comment({ author: LANES_BOT })) }),
  ],
  [
    "another account edited",
    closable({
      comments: commentsOf(
        comment({ editor: OWNER, lastEditedAt: "2026-12-10T02:00:00Z" }),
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

test("unblock hands on only the threads GitHub reports closed", async () => {
  const run = await resolve(
    { PRRT_1: closable(), PRRT_2: closable() },
    (id) => id === "PRRT_2",
  );
  assert.equal(run.count, "1");
  assert.deepEqual(
    run.resolved.map(({ id }) => id),
    ["PRRT_2"],
  );
  assert.equal(run.warnings.length, 1);
});

test("push-unblock closes threads with or without a patch, on one token", () => {
  const { jobs } = parseWorkflow(
    fs.readFileSync(
      path.join(__dirname, "../workflows/unblock-pull-request.yml"),
      "utf8",
    ),
  );
  const job = jobs["push-unblock"];
  assert.ok(!job.if.includes("patch-artifact"));
  assert.ok(job.if.includes("structured-output-artifact != ''"));

  const order = ["validate-threads", "mint", "push", "resolve-threads"];
  const ids = job.steps.map(({ id }) => id);
  assert.deepEqual(
    ids.filter((id) => order.includes(id)),
    order,
  );
  const step = (id) => job.steps.find((candidate) => candidate.id === id);

  const hasPatch = "needs.unblock-pr.outputs.patch-artifact != ''";
  const threads = "steps.validate-threads.outputs.validated-threads-json";
  const hasThreads = `${threads} != '' && ${threads} != '[]'`;
  assert.equal(step("push").if, `\${{ ${hasPatch} }}`);
  assert.equal(
    step("validate-threads").env.AUTOMATION_UNBLOCK_HAS_PATCH,
    `\${{ ${hasPatch} }}`,
  );
  assert.equal(
    step("mint").if,
    `\${{ (${hasPatch} || (${hasThreads})) && inputs.broker-url != '' && inputs.broker-audience != '' }}`,
  );
  assert.equal(
    step("resolve-threads").if,
    `\${{ ${hasThreads} && (needs.unblock-pr.outputs.patch-artifact == '' || steps.push.outputs.pushed == 'true') }}`,
  );
  assert.equal(
    step("resolve-threads").env.EXPECTED_HEAD_SHA,
    `\${{ steps.push.outputs.head-sha || needs.resolve-unblock.outputs.head-sha }}`,
  );
});
