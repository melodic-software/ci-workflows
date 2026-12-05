"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const { run } = require("../actions/report-failure-issue/report.cjs");

const context = {
  repo: { owner: "o", repo: "r" },
  serverUrl: "https://github.com",
  runId: 42,
};
const RUN = "https://github.com/o/r/actions/runs/42";

function fake(issues) {
  const calls = [];
  const record = (name) => async (args) => {
    calls.push([name, args]);
    return { data: { number: 7 } };
  };
  const github = {
    paginate: async (_fn, args) => {
      calls.push(["list", args]);
      return issues;
    },
    rest: {
      issues: {
        listForRepo: () => {},
        create: record("create"),
        createComment: record("comment"),
        update: record("update"),
      },
    },
  };
  const outputs = {};
  const core = {
    setOutput: (k, v) => {
      outputs[k] = v;
    },
    warning: (m) => calls.push(["warning", m]),
  };
  return { github, core, calls, outputs };
}

const KEY = "Version bump failed";
const env = (over) => ({
  ISSUE_KEY: KEY,
  FAILED: "true",
  BODY: "",
  LABELS: "",
  ...over,
});

test("a failure with no open issue opens one with the labels and run link", async () => {
  const f = fake([{ number: 3, title: "other" }]);
  const result = await run({
    ...f,
    context,
    env: env({ BODY: "Bump failed.", LABELS: "package-sync, ci" }),
  });
  assert.deepEqual(result, { action: "opened", issue: 7 });
  const [, args] = f.calls.find(([n]) => n === "create");
  assert.equal(args.title, KEY);
  assert.deepEqual(args.labels, ["package-sync", "ci"]);
  assert.match(
    args.body,
    /^## Summary\n\nBump failed\.\n\n## Evidence\n\nFailed run: https:\/\/github\.com\/o\/r\/actions\/runs\/42\n\n/u,
  );
  assert.equal(f.calls.find(([n]) => n === "list")[1].labels, "package-sync");
  assert.deepEqual(f.outputs, { issue: "7", action: "opened" });
});

test("a failure with the issue open comments and opens no second one", async () => {
  const f = fake([{ number: 5, title: KEY }]);
  const result = await run({ ...f, context, env: env() });
  assert.deepEqual(result, { action: "commented", issue: 5 });
  assert.deepEqual(
    f.calls.filter(([n]) => n !== "list"),
    [
      [
        "comment",
        { owner: "o", repo: "r", issue_number: 5, body: `Failed run: ${RUN}` },
      ],
    ],
  );
});

test("a pass closes the open issue as completed", async () => {
  const f = fake([{ number: 5, title: KEY }]);
  const result = await run({ ...f, context, env: env({ FAILED: "false" }) });
  assert.deepEqual(result, { action: "closed", issue: 5 });
  assert.deepEqual(f.calls.filter(([n]) => n === "update")[0][1], {
    owner: "o",
    repo: "r",
    issue_number: 5,
    state: "closed",
    state_reason: "completed",
  });
});

test("a pass with no open issue does nothing", async () => {
  const f = fake([]);
  assert.deepEqual(
    await run({ ...f, context, env: env({ FAILED: "false" }) }),
    {
      action: "none",
      issue: undefined,
    },
  );
  assert.deepEqual(f.outputs, { issue: "", action: "none" });
});

test("pull requests and other titles never match", async () => {
  const f = fake([{ number: 9, title: KEY, pull_request: {} }]);
  assert.equal((await run({ ...f, context, env: env() })).action, "opened");
});

test("two open issues with the key: the first is tracked, with a warning", async () => {
  const f = fake([
    { number: 5, title: KEY },
    { number: 6, title: KEY },
  ]);
  assert.equal((await run({ ...f, context, env: env() })).issue, 5);
  assert.ok(f.calls.some(([n]) => n === "warning"));
});

test("a bad key, title, marker, or failed value fails before any API call", async () => {
  for (const over of [
    { ISSUE_KEY: "" },
    { ISSUE_KEY: "a\nb" },
    { ISSUE_KEY: "x".repeat(257) },
    { ISSUE_TITLE: "a\nb" },
    { ISSUE_MARKER: "bad --> marker" },
    { ISSUE_KEY: "bad --> key" },
    { FAILED: "yes" },
  ]) {
    const f = fake([]);
    await assert.rejects(run({ ...f, context, env: env(over) }));
    assert.equal(f.calls.length, 0);
  }
});

test("embeds a hidden HTML-comment marker and matches it even after the issue is retitled", async () => {
  const f1 = fake([]);
  await run({
    ...f1,
    context,
    env: env({
      ISSUE_TITLE: "Reconcile Windows and WSL pins for uv",
      ISSUE_MARKER: "parity:uv/astral-sh.uv",
      LABELS: "recurring, package-sync",
    }),
  });
  const [, created] = f1.calls.find(([n]) => n === "create");
  assert.equal(created.title, "Reconcile Windows and WSL pins for uv");
  assert.ok(
    created.body.includes(
      "<!-- report-failure-issue: parity:uv/astral-sh.uv -->",
    ),
  );

  const f2 = fake([
    {
      number: 11,
      title: "Completely edited title",
      body: "Earlier report\n\n<!-- report-failure-issue: parity:uv/astral-sh.uv -->",
    },
  ]);
  const res = await run({
    ...f2,
    context,
    env: env({
      ISSUE_TITLE: "Reconcile Windows and WSL pins for uv",
      ISSUE_MARKER: "parity:uv/astral-sh.uv",
      FAILED: "false",
    }),
  });
  assert.deepEqual(res, { action: "closed", issue: 11 });
});

test("legacy fallback matches an unmarked issue titled key and ignores differently marked issues", async () => {
  const f1 = fake([
    {
      number: 10,
      title: "[parity] uv/astral-sh.uv",
      body: "Other stream\n\n<!-- report-failure-issue: other-stream -->",
    },
    {
      number: 12,
      title: "[parity] uv/astral-sh.uv",
      body: "Legacy unmarked body",
    },
  ]);
  const res1 = await run({
    ...f1,
    context,
    env: env({
      ISSUE_KEY: "[parity] uv/astral-sh.uv",
      ISSUE_TITLE: "Reconcile Windows and WSL pins for uv",
      ISSUE_MARKER: "parity:uv/astral-sh.uv",
      FAILED: "false",
    }),
  });
  assert.deepEqual(res1, { action: "closed", issue: 12 });

  const f2 = fake([
    {
      number: 10,
      title: "[parity] uv/astral-sh.uv",
      body: "Other stream\n\n<!-- report-failure-issue: other-stream -->",
    },
  ]);
  const res2 = await run({
    ...f2,
    context,
    env: env({
      ISSUE_KEY: "[parity] uv/astral-sh.uv",
      ISSUE_TITLE: "Reconcile Windows and WSL pins for uv",
      ISSUE_MARKER: "parity:uv/astral-sh.uv",
    }),
  });
  assert.equal(res2.action, "opened");
  assert.equal(res2.issue, 7);
});

test("sanitizes col-0 bare issue refs and preserves caller-supplied ## headings", async () => {
  const f1 = fake([]);
  await run({
    ...f1,
    context,
    env: env({ BODY: "#42 failed during sync." }),
  });
  const [, created1] = f1.calls.find(([n]) => n === "create");
  assert.match(created1.body, /^## Summary\n\nIssue #42 failed during sync\./u);
  assert.match(created1.body, /\n## Evidence\n\nFailed run: /u);
  assert.doesNotMatch(created1.body, /^#42\b/mu);

  const f2 = fake([]);
  await run({
    ...f2,
    context,
    env: env({
      BODY: "## Summary\n\nCustom structured report.\n\n#99 details.",
    }),
  });
  const [, created2] = f2.calls.find(([n]) => n === "create");
  assert.equal((created2.body.match(/^## Summary$/gmu) || []).length, 1);
  assert.match(created2.body, /Issue #99 details\./u);
  assert.match(created2.body, /\n## Evidence\n\nFailed run: /u);
});
