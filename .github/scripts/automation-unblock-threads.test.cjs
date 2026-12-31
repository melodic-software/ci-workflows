"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { evaluate } = require("./actions-expression.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const HEAD = "a".repeat(40);
const CODEX = { __typename: "Bot", login: "chatgpt-codex-connector" };
const CLAUDE = { __typename: "Bot", login: "claude" };
const LANES_BOT = { __typename: "Bot", login: "melodic-automation-lanes" };
const OWNER = { __typename: "User", login: "owner", databaseId: 1 };
const MACHINE_ID = 4;
const TRUSTED_LIST = JSON.stringify({
  version: 1,
  actors: [
    { id: OWNER.databaseId, login: OWNER.login, kind: "human" },
    { id: MACHINE_ID, login: "machine", kind: "bot" },
  ],
});

const comment = (overrides = {}) => ({
  author: CODEX,
  body: "![P2 Badge](https://example.test/P2) Check the null case",
  lastEditedAt: null,
  editor: null,
  userContentEdits: { totalCount: 0, nodes: [] },
  ...overrides,
});

const editedBy = (...editors) => ({
  lastEditedAt: "2026-12-10T02:00:00Z",
  editor: editors[0],
  userContentEdits: { totalCount: editors.length, nodes: editors.map((editor) => ({ editor })) },
});

const commentsOf = (...nodes) => ({ totalCount: nodes.length, nodes });

const closable = (overrides = {}) => ({
  id: "PRRT_1",
  isResolved: false,
  isOutdated: true,
  resolvedBy: null,
  pullRequest: {
    number: 7,
    headRefOid: HEAD,
    author: OWNER,
    repository: { nameWithOwner: "acme/demo" },
  },
  comments: commentsOf(comment()),
  ...overrides,
});

const READ_FIELDS = new Set(
  [...JSON.stringify(closable()).matchAll(/"(\w+)":/gu)].map(([, name]) => name),
);

async function resolve(
  threads,
  resolveThread = () => true,
  reviewers = ["chatgpt-codex-connector", "claude"],
  trustedList = TRUSTED_LIST,
) {
  const { resolveAllowlistedThreads } = await import(
    pathToFileURL(path.join(__dirname, "automation-unblock-ops.mjs")).href
  );
  const dir = makeTemporaryDirectory("unblock-threads-");
  const contextFile = path.join(dir, "context.json");
  if (trustedList !== null) {
    const listDir = path.join(dir, "components/trusted-actors");
    fs.mkdirSync(listDir, { recursive: true });
    fs.writeFileSync(path.join(listDir, "trusted-actors.json"), trustedList);
  }
  fs.writeFileSync(contextFile, JSON.stringify({ configuredReviewerBots: reviewers }));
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
        return { resolveReviewThread: { thread: { id: threadId, isResolved } } };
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
      STANDARDS_DIR: dir,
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
    closable({ comments: commentsOf(comment(), comment({ author: CLAUDE })) }),
  ],
  [
    "a thread whose comment its author edited",
    closable({ comments: commentsOf(comment(editedBy(CODEX, CODEX))) }),
  ],
]) {
  test(`unblock closes ${name}`, async () => {
    const run = await resolve({ PRRT_1: thread });
    assert.deepEqual(run.closed, ["PRRT_1"]);
    assert.equal(run.count, "1");
    assert.deepEqual(run.resolved, [{ id: "PRRT_1", reply: "Reply for PRRT_1" }]);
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
  ["a person started", closable({ comments: commentsOf(comment({ author: OWNER })) })],
  [
    "a deleted account commented on",
    closable({ comments: commentsOf(comment(), comment({ author: null })) }),
  ],
  [
    "a person with a reviewer bot's login started",
    closable({ comments: commentsOf(comment({ author: { ...CODEX, __typename: "User" } })) }),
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
    closable({ comments: commentsOf(comment(), comment({ author: LANES_BOT })) }),
  ],
  ["someone closed before", closable({ resolvedBy: { login: "owner" } })],
  ["our own bot started", closable({ comments: commentsOf(comment({ author: LANES_BOT })) })],
  ["another account edited", closable({ comments: commentsOf(comment(editedBy(OWNER, CODEX))) })],
  [
    "another account edited before its author did",
    closable({ comments: commentsOf(comment(editedBy(CODEX, OWNER, CODEX))) }),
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
    closable({ comments: commentsOf(comment({ ...editedBy(CODEX), userContentEdits: null })) }),
  ],
  [
    "an unknown account edited",
    closable({ comments: commentsOf(comment({ lastEditedAt: "2026-12-10T02:00:00Z" })) }),
  ],
  [
    "with comments GitHub left out",
    closable({ comments: { totalCount: 101, nodes: [comment()] } }),
  ],
  ["with no comments", closable({ comments: commentsOf() })],
  [
    "rated critical",
    closable({ comments: commentsOf(comment({ body: "Bug\n**Severity**: CRITICAL" })) }),
  ],
  [
    "a reviewer bot rated P0",
    closable({ comments: commentsOf(comment({ body: "**![P0 Badge](x) Data loss**" })) }),
  ],
  ["on another pull request", closable({ pullRequest: { ...pullRequest, number: 8 } })],
  [
    "in another repository",
    closable({ pullRequest: { ...pullRequest, repository: { nameWithOwner: "acme/other" } } }),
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

const MEMBER_ID = 2;
for (const [name, author, closes] of [
  ["an owner on the trusted list", OWNER, true],
  [
    "an organization member who is not on the trusted list",
    { ...OWNER, databaseId: MEMBER_ID },
    false,
  ],
  ["someone else with the login of an owner", { ...OWNER, databaseId: 3 }, false],
  ["a machine account that the list names as a bot", { ...OWNER, databaseId: MACHINE_ID }, false],
  ["a bot with the id of an owner", { ...OWNER, __typename: "Bot" }, false],
  ["our lanes", LANES_BOT, false],
  ["the sync bot", { __typename: "Bot", login: "melodic-release" }, false],
  ["Dependabot", { __typename: "Bot", login: "dependabot" }, false],
  ["an account without an id", { ...OWNER, databaseId: null }, false],
  ["a deleted account", null, false],
]) {
  test(`unblock ${closes ? "closes" : "leaves open"} threads on a pull request by ${name}`, async () => {
    const run = await resolve({ PRRT_1: closable({ pullRequest: { ...pullRequest, author } }) });
    assert.deepEqual(run.closed, closes ? ["PRRT_1"] : []);
    assert.equal(run.failed, "0");
    assert.equal(
      run.logged.some((line) => line.includes("not opened by a trusted owner")),
      !closes,
    );
  });
}

for (const [name, list, error] of [
  ["missing", null, /ENOENT/u],
  ["not JSON", "{", /property name/u],
  ["of another shape", JSON.stringify({ version: 2, actors: [] }), /does not match its schema/u],
]) {
  test(`unblock closes nothing when the trusted list is ${name}`, async () => {
    const closed = [];
    await assert.rejects(
      resolve({ PRRT_1: closable() }, (id) => closed.push(id), undefined, list),
      error,
    );
    assert.deepEqual(closed, []);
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
      PRRT_2: closable({ comments: commentsOf(comment(), comment({ author: CLAUDE, body })) }),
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
  ["important up front", "**Important: the reason is not true.** It says", true],
  ["a suggestion up front", "**Suggestion (wrong reference).** It points", true],
  ["important only in a sentence", "It is **important: read** this", false],
  ["important in bold", "**IMPORTANT** The reason is not true", true],
  ["important with a comma", "**IMPORTANT, wrong reason.** It says", true],
  [
    "a suggestion only by someone it quotes",
    "The text calls this severity: suggestion, but it drops data",
    false,
  ],
  ["P2 only in a later line", "It drops data\n\nNot a ![P2 Badge](https://example.test/P2)", false],
  ["nothing", "Trust-control widening: pinning is turned off", false],
  ["P1 only in a sentence", "This is not a P1 to me", false],
]) {
  test(`unblock ${closes ? "closes" : "leaves open"} a thread rated ${name}`, async () => {
    const run = await resolve({ PRRT_1: closable({ comments: commentsOf(comment({ body })) }) });
    assert.deepEqual(run.closed, closes ? ["PRRT_1"] : []);
  });
}

test("unblock leaves open our own bots' threads even when they are configured as reviewers", async () => {
  const run = await resolve(
    { PRRT_1: closable({ comments: commentsOf(comment({ author: LANES_BOT })) }) },
    () => true,
    ["melodic-automation-lanes"],
  );
  assert.deepEqual(run.closed, []);
});

test("unblock closes the next thread when closing one fails", async () => {
  const run = await resolve({ PRRT_1: closable(), PRRT_2: closable() }, (id) => {
    if (id === "PRRT_1") throw new Error("not accessible");
    return true;
  });
  assert.deepEqual(run.closed, ["PRRT_2"]);
  assert.equal(run.failed, "1");
  assert.equal(run.warnings.length, 1);
});

test("unblock hands on only the threads GitHub reports closed", async () => {
  const run = await resolve({ PRRT_1: closable(), PRRT_2: closable() }, (id) => id === "PRRT_2");
  assert.equal(run.count, "1");
  assert.equal(run.failed, "1");
  assert.deepEqual(
    run.resolved.map(({ id }) => id),
    ["PRRT_2"],
  );
  assert.equal(run.warnings.length, 1);
});

const { jobs } = parseWorkflow(
  fs.readFileSync(path.join(__dirname, "../workflows/unblock-pull-request.yml"), "utf8"),
);

test("no job checks the repair on a second machine before the push", () => {
  assert.equal(jobs["verify-unblock"], undefined);
  for (const [name, { needs }] of Object.entries(jobs)) {
    assert.ok(![needs].flat().includes("verify-unblock"), name);
  }
});

test("a repair that the push refuses ends as needs-session with the reason", async () => {
  const { resolveUnblockOutcome } = await import("./automation-unblock-stage-outcome.mjs");
  const reason = "patch failed git apply --check";
  const push = { steps: { push: { outputs: { "rejected-reason": reason } } } };
  const rejected = evaluate(jobs["push-unblock"].outputs["rejected-reason"], push);
  const publish = jobs["publish-unblock"].steps.find(({ id }) => id === "publish");
  const needs = { "push-unblock": { outputs: { "rejected-reason": rejected } } };
  const options = JSON.parse(evaluate(publish.with["options-json"], { needs }));
  const outputDir = makeTemporaryDirectory("unblock-refused-");
  fs.writeFileSync(path.join(outputDir, "out.json"), JSON.stringify({ status: "fixed" }));
  const outcome = resolveUnblockOutcome(
    {
      OUTPUT_DIR: outputDir,
      ARTIFACT_NAME: "out.json",
      PUSH_REJECTED_REASON: options["push-rejected-reason"],
    },
    { hasPatch: true, pushFailed: true },
  );
  assert.equal(outcome.status, "needs-session");
  assert.equal(outcome.escalationReason, reason);
});

test("publish reports explicit closing failures and failed or cancelled thread-only pushes", () => {
  const publish = jobs["publish-unblock"].steps.find(
    ({ uses }) => uses === "$/.github/actions/publish-unblock-result",
  );
  for (const [closingFailed, result, patch, expected] of [
    ["true", "success", "unblock.patch", true],
    ["", "failure", "", true],
    ["", "cancelled", "", true],
    ["", "failure", "unblock.patch", false],
    ["", "cancelled", "unblock.patch", false],
    ["false", "success", "", false],
  ]) {
    const needs = {
      "push-unblock": { result, outputs: { "closing-failed": closingFailed } },
      "unblock-pr": { outputs: { "patch-artifact": patch } },
    };
    const options = JSON.parse(evaluate(publish.with["options-json"], { needs }));
    assert.equal(options["closing-failed"], expected, JSON.stringify(needs));
  }
  const action = parseWorkflow(
    fs.readFileSync(path.join(__dirname, "../actions/publish-unblock-result/action.yml"), "utf8"),
  );
  const stage = action.runs.steps.find(({ id }) => id === "stage-publish");
  assert.equal(stage.env.CLOSING_FAILED, `\${{ steps.opts.outputs.closing-failed }}`);
});

test("a pull request that closed during the repair ends the push and publish jobs without a failure", () => {
  for (const name of ["push-unblock", "publish-unblock"]) {
    const mint = jobs[name].steps.find(({ id }) => id === "mint");
    assert.deepEqual(JSON.parse(mint.with["options-json"]), { "closed-pr-ok": true }, name);
  }
  const { steps, outputs } = jobs["publish-unblock"];
  const publish = steps.find(({ id }) => id === "publish");
  for (const [skipStatus, published, runs, status] of [
    ["", "unblocked", true, "unblocked"],
    ["skipped-pr-closed", "", false, "skipped"],
  ]) {
    const context = {
      steps: {
        mint: { outputs: { "skip-status": skipStatus } },
        publish: { outputs: { "unblock-status": published } },
      },
    };
    assert.equal(evaluate(publish.if, context), runs);
    assert.equal(evaluate(outputs["unblock-status"], context), status);
  }
  for (const [push, expected] of [
    [{ pushed: "true", "head-sha": "new-head" }, ["true", "new-head"]],
    [{ pushed: "", "head-sha": "" }, ["false", ""]],
  ]) {
    const context = {
      needs: { "push-unblock": { outputs: push } },
      steps: {
        mint: { outputs: { "skip-status": "skipped-pr-closed" } },
        publish: { outputs: {} },
      },
    };
    const actual = [outputs.pushed, outputs["head-sha"]].map((value) => evaluate(value, context));
    assert.deepEqual(actual, expected);
  }
});

test("only a final repair with a branch reaches push and thread resolution waits for it to land", () => {
  const step = (id) => jobs["push-unblock"].steps.find((candidate) => candidate.id === id);
  const pushedHead = "b".repeat(40);
  const validated = JSON.stringify([{ id: "PRRT_1", reply: "Fixed" }]);
  const pushSteps = ["mint", "merge-queue-guard", "push"];
  const threadSteps = ["standards", "resolve-threads"];
  const guarded = [...pushSteps, ...threadSteps];
  for (const [scenario, expected, expectedHead] of [
    [{ final: "false" }, []],
    [{ headRef: "" }, []],
    [{ patch: "" }, ["mint", ...threadSteps], HEAD],
    [{ queued: true }, ["mint", "merge-queue-guard"]],
    [{ pushed: "false" }, pushSteps],
    [{ pushed: "true" }, guarded, pushedHead],
    [{ pushed: "true", threads: "[]" }, pushSteps],
    [{ pushed: "true", threads: "" }, pushSteps],
    [{ mintSkip: "skipped-pr-closed" }, ["mint"]],
    [{ patch: "", mintSkip: "skipped-pr-closed" }, ["mint"]],
  ]) {
    const {
      patch = "unblock.patch",
      final = String(patch !== ""),
      headRef = "feature",
      queued = false,
      pushed = "",
      threads = validated,
      mintSkip = "",
    } = scenario;
    const context = {
      needs: {
        "resolve-unblock": {
          outputs: { "has-broker": "true", "head-sha": HEAD, "head-ref": headRef },
        },
        "unblock-pr": { outputs: { "patch-artifact": patch, "has-structured-patch": final } },
      },
      steps: {
        mint: { outputs: { "skip-status": mintSkip } },
        "validate-threads": {
          outputs: {
            "has-thread-only-work": String(!patch && threads === validated),
            "validated-threads-json": threads,
          },
        },
        "merge-queue-guard": { outputs: { "in-merge-queue": String(queued) } },
        push: { outputs: { pushed, "head-sha": pushed === "true" ? pushedHead : "" } },
      },
    };
    assert.deepEqual(
      guarded.filter((id) => evaluate(step(id).if, context)),
      expected,
      JSON.stringify(scenario),
    );
    if (expected.includes("resolve-threads")) {
      const { env } = step("resolve-threads");
      assert.equal(evaluate(env.EXPECTED_HEAD_SHA, context), expectedHead);
      assert.equal(evaluate(env.VALIDATED_THREADS_JSON, context), validated);
    }
  }
});
