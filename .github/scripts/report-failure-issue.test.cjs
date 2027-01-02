"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const { run } = require("../actions/report-failure-issue/report.cjs");

require("./use-text-rules-fixture.cjs");

const context = { repo: { owner: "o", repo: "r" }, serverUrl: "https://github.com", runId: 42 };
const RUN = "https://github.com/o/r/actions/runs/42";

function fake(listed) {
  const issues = listed.map((issue) => ({ user: { type: "Bot" }, ...issue }));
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
  STANDARDS_DIR: process.env.STANDARDS_DIR,
  ISSUE_KEY: KEY,
  FAILED: "true",
  BODY: "",
  LABELS: "",
  ...over,
});

const PARITY = {
  ISSUE_TITLE: "Reconcile Windows and WSL pins for uv",
  ISSUE_MARKER: "parity:uv/astral-sh.uv",
};

async function report(issues, over) {
  const f = fake(issues);
  const result = await run({ ...f, context, env: env(over) });
  return { ...f, result };
}

test("a failure with no open issue opens one with the labels and run link", async () => {
  const f = await report([{ number: 3, title: "other" }], {
    BODY: "Bump failed.",
    LABELS: "package-sync, ci",
  });
  assert.deepEqual(f.result, { action: "opened", issue: 7 });
  const [, args] = f.calls.find(([n]) => n === "create");
  assert.equal(args.title, KEY);
  assert.equal(args.type, "Task");
  assert.deepEqual(args.labels, ["package-sync", "ci"]);
  assert.match(
    args.body,
    /^## Summary\n\nThe check behind "Version bump failed" has nothing to report any more\.\n\n## Motivation\n\nUntil then, the problem that the check reports stays open\.\n\n## Context\n\nBump failed\.\n\nFailed run: https:\/\/github\.com\/o\/r\/actions\/runs\/42\n\n/u,
  );
  assert.equal(f.calls.find(([n]) => n === "list")[1].labels, "package-sync");
  assert.deepEqual(f.outputs, { issue: "7", action: "opened" });
});

test("a failure still opens an issue, or comments on it, when the rules could not be downloaded", async () => {
  const opened = await report([], { BODY: "Bump failed.", STANDARDS_DIR: "" });
  assert.deepEqual(opened.result, { action: "opened", issue: 7 });
  assert.match(
    opened.calls.find(([name]) => name === "create")[1].body,
    /^## Summary\n\nThe check/u,
  );
  const commented = await report([{ number: 5, title: KEY }], { STANDARDS_DIR: "" });
  assert.deepEqual(commented.result, { action: "commented", issue: 5 });
});

test("a failure still opens an issue when the rules lack an id", async (t) => {
  const { makeTextRulesCheckout } = await import("#automation-core/text-rules/fixture");
  const { standardsDir, remove } = makeTextRulesCheckout(({ policy }) => {
    policy.body.sectionIds = {};
  });
  t.after(remove);
  const logged = t.mock.method(console, "error", () => {}).mock;
  const { result } = await report([], { BODY: "Bump failed.", STANDARDS_DIR: standardsDir });
  assert.deepEqual(result, { action: "opened", issue: 7 });
  assert.equal(logged.calls.length, 1);
});

test("a failure with the issue open comments and opens no second one", async () => {
  const f = await report([{ number: 5, title: KEY }]);
  assert.deepEqual(f.result, { action: "commented", issue: 5 });
  assert.deepEqual(
    f.calls.filter(([n]) => n !== "list"),
    [["comment", { owner: "o", repo: "r", issue_number: 5, body: `Failed run: ${RUN}` }]],
  );
});

test("a pass closes the open issue as completed", async () => {
  const f = await report([{ number: 5, title: KEY }], { FAILED: "false" });
  assert.deepEqual(f.result, { action: "closed", issue: 5 });
  assert.deepEqual(f.calls.find(([n]) => n === "update")[1], {
    owner: "o",
    repo: "r",
    issue_number: 5,
    state: "closed",
    state_reason: "completed",
  });
});

test("a pass with no open issue does nothing", async () => {
  const f = await report([], { FAILED: "false" });
  assert.deepEqual(f.result, { action: "none", issue: undefined });
  assert.deepEqual(f.outputs, { issue: "", action: "none" });
});

test("pull requests and other titles never match", async () => {
  const f = await report([{ number: 9, title: KEY, pull_request: {} }]);
  assert.equal(f.result.action, "opened");
});

test("two open issues with the key: the first is tracked, with a warning", async () => {
  const f = await report([
    { number: 5, title: KEY },
    { number: 6, title: KEY },
  ]);
  assert.equal(f.result.issue, 5);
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
    { ISSUE_TYPE: "Epic" },
  ]) {
    const f = fake([]);
    await assert.rejects(run({ ...f, context, env: env(over) }));
    assert.equal(f.calls.length, 0);
  }
});

test("embeds a hidden HTML-comment marker and matches it even after the issue is retitled", async () => {
  const f1 = await report([], { ...PARITY, LABELS: "recurring, package-sync" });
  const [, created] = f1.calls.find(([n]) => n === "create");
  assert.equal(created.title, PARITY.ISSUE_TITLE);
  assert.ok(created.body.includes("<!-- report-failure-issue: parity:uv/astral-sh.uv -->"));

  const f2 = await report(
    [
      {
        number: 11,
        title: "Completely edited title",
        body: "Earlier report\n\n<!-- report-failure-issue: parity:uv/astral-sh.uv -->",
      },
    ],
    { ...PARITY, FAILED: "false" },
  );
  assert.deepEqual(f2.result, { action: "closed", issue: 11 });
});

test("legacy fallback matches an unmarked issue titled key and ignores differently marked issues", async () => {
  const legacy = { ...PARITY, ISSUE_KEY: "[parity] uv/astral-sh.uv" };
  const otherStream = {
    number: 10,
    title: legacy.ISSUE_KEY,
    body: "Other stream\n\n<!-- report-failure-issue: other-stream -->",
  };
  const f1 = await report(
    [otherStream, { number: 12, title: legacy.ISSUE_KEY, body: "Legacy unmarked body" }],
    { ...legacy, FAILED: "false" },
  );
  assert.deepEqual(f1.result, { action: "closed", issue: 12 });

  const f2 = await report([otherStream], legacy);
  assert.equal(f2.result.action, "opened");
  assert.equal(f2.result.issue, 7);
});

test("only an issue that a bot wrote is tracked, whether its title or its marker matches", async () => {
  const marked = `Report\n\n<!-- report-failure-issue: ${KEY} -->`;
  for (const match of [
    { title: KEY, body: "Report" },
    { title: "Renamed", body: marked },
  ]) {
    const byPerson = { number: 4, user: { type: "User" }, ...match };
    const byBot = { number: 5, user: { type: "Bot" }, ...match };
    for (const [issues, over, expected, written] of [
      [[byPerson], {}, { action: "opened", issue: 7 }, ["create"]],
      [[byPerson], { FAILED: "false" }, { action: "none", issue: undefined }, []],
      [[byPerson, byBot], {}, { action: "commented", issue: 5 }, ["comment"]],
      [
        [byPerson, byBot],
        { FAILED: "false" },
        { action: "closed", issue: 5 },
        ["comment", "update"],
      ],
    ]) {
      const { result, calls } = await report(issues, over);
      assert.deepEqual(result, expected);
      assert.deepEqual(
        calls.map(([name]) => name).filter((name) => name !== "list"),
        written,
      );
    }
  }
});

test("sanitizes col-0 bare issue refs and preserves caller-supplied ## headings", async () => {
  const f1 = await report([], { BODY: "#42 failed during sync." });
  const [, created1] = f1.calls.find(([n]) => n === "create");
  assert.match(created1.body, /\n## Context\n\nIssue #42 failed during sync\.\n\nFailed run: /u);
  assert.doesNotMatch(created1.body, /^#42\b/mu);

  const f2 = await report([], { BODY: "## Summary\n\nCustom structured report.\n\n#99 details." });
  const [, created2] = f2.calls.find(([n]) => n === "create");
  assert.equal((created2.body.match(/^## Summary$/gmu) || []).length, 1);
  assert.match(created2.body, /Issue #99 details\./u);
  assert.match(created2.body, /\n## Context\n\nFailed run: /u);
});

test("the summary and the motivation of the caller open the issue, unless its text has the sections already", async () => {
  const bodyOf = async (over) => {
    const { calls } = await report([], {
      ISSUE_SUMMARY: "Every pin is current.",
      ISSUE_MOTIVATION: "Old pins miss fixes.",
      ...over,
    });
    return calls.find(([n]) => n === "create")[1].body;
  };
  assert.match(
    await bodyOf({ BODY: "Bump failed." }),
    /^## Summary\n\nEvery pin is current\.\n\n## Motivation\n\nOld pins miss fixes\.\n\n/u,
  );
  const complete =
    "## Summary\n\nThe bump works.\n\n## Motivation\n\nPins wait.\n\n## Context\n\nBump failed.";
  assert.ok((await bodyOf({ BODY: complete })).startsWith(`${complete}\n\nFailed run: ${RUN}\n\n`));
});

const MARKED = `Old report\n\n<!-- report-failure-issue: ${PARITY.ISSUE_MARKER} -->`;
const markerOnly = { ...PARITY, MARKER_ONLY: "true", LABELS: "recurring" };

test("marker-only never matches an unmarked issue by its title", async () => {
  const unrelated = { number: 4, title: KEY, labels: ["recurring"], user: { type: "Bot" } };
  const passed = await report([unrelated], { ...markerOnly, FAILED: "false" });
  assert.deepEqual(passed.result, { action: "none", issue: undefined });
  const failed = await report([unrelated], markerOnly);
  assert.deepEqual(failed.result, { action: "opened", issue: 7 });
});

test("marker-only never matches a marker that a person pasted", async () => {
  const pasted = { number: 4, title: KEY, body: MARKED, user: { type: "User" } };
  const { result } = await report([pasted], { ...markerOnly, FAILED: "false" });
  assert.equal(result.action, "none");
});

test("marker-only finds an issue without its labels and replaces its body", async () => {
  const issue = { number: 5, title: "Renamed", labels: [], body: MARKED, user: { type: "Bot" } };
  const f = await report([issue], { ...markerOnly, BODY: "New report." });
  assert.deepEqual(f.result, { action: "updated", issue: 5 });
  assert.equal(f.calls.find(([n]) => n === "list")[1].labels, undefined);
  const writes = f.calls.filter(([n]) => n !== "list");
  assert.deepEqual(
    writes.map(([n]) => n),
    ["update"],
  );
  const [[, { body, state, title }]] = writes;
  assert.match(body, /\n## Context\n\nNew report\.\n\nFailed run: /u);
  assert.ok(body.includes(RUN));
  assert.ok(body.endsWith(`<!-- report-failure-issue: ${PARITY.ISSUE_MARKER} -->`));
  assert.ok(!body.includes("Old report"));
  assert.deepEqual([state, title], [undefined, undefined]);
});

test("an issue that the caller already found is written without a search", async () => {
  const other = { number: 6, title: KEY, body: MARKED, user: { type: "Bot" } };
  for (const [issue, over, expected] of [
    [{ number: 5 }, { FAILED: "false" }, { action: "closed", issue: 5 }],
    [{ number: 5 }, {}, { action: "updated", issue: 5 }],
    [null, { FAILED: "false" }, { action: "none", issue: undefined }],
    [null, {}, { action: "opened", issue: 7 }],
  ]) {
    const f = fake([other]);
    const result = await run({ ...f, context, issue, env: env({ ...markerOnly, ...over }) });
    assert.deepEqual(result, expected);
    assert.deepEqual(
      f.calls.filter(([name]) => name === "list"),
      [],
    );
  }
});

test("marker-only refuses any other value before an API call", async () => {
  const f = fake([]);
  await assert.rejects(
    run({ ...f, context, env: env({ MARKER_ONLY: "yes" }) }),
    /MARKER_ONLY must be "true" or "false"/u,
  );
  assert.equal(f.calls.length, 0);
});

test("honors an explicit native issue-type input on issue creation", async () => {
  for (const issueType of ["Task", "Bug", "Feature"]) {
    const f = await report([], { ISSUE_TYPE: issueType });
    const [, args] = f.calls.find(([n]) => n === "create");
    assert.equal(args.type, issueType);
  }
});
