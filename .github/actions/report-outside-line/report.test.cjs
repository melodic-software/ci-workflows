"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const { run } = require("./report.cjs");

const context = {
  repo: { owner: "o", repo: "r" },
  serverUrl: "https://github.com",
  runId: 42,
};
const TITLE = "Review the release of node outside its allowed line";
const marker = (group) =>
  `<!-- report-failure-issue: version-bump-outside-line: ${group} -->`;
const row = (over) => ({
  tool: "node",
  group: "node",
  file: ".node-version",
  policy: "bumps/policy.yaml",
  current: "24.21.0",
  outsideLinePastCooldown: "26.15.0",
  ...over,
});

function tracker(issues = []) {
  const comments = [];
  const writes = [];
  const listForRepo = () =>
    issues.filter((issue) => (issue.state ?? "open") === "open");
  const listComments = ({ issue_number: number }) =>
    comments.filter((comment) => comment.issue_number === number);
  const github = {
    hook: { after() {}, error() {} },
    paginate: async (list, args) => list(args),
    rest: {
      issues: {
        listForRepo,
        listComments,
        create: async (args) => {
          writes.push(["create", args.title]);
          issues.push({ number: issues.length + 1, ...args });
          return { data: { number: issues.length } };
        },
        createComment: async (args) => {
          writes.push(["comment", args.issue_number]);
          comments.push(args);
        },
        update: async ({ issue_number: number, state }) => {
          writes.push([state, number]);
          issues.find((issue) => issue.number === number).state = state;
        },
      },
    },
  };
  const core = { setOutput() {}, warning() {} };
  const report = async (outside, unfinished = []) => {
    writes.length = 0;
    await run({
      github,
      context,
      core,
      env: {
        OUTSIDE_LINE: JSON.stringify(outside),
        UNFINISHED_GROUPS: JSON.stringify(unfinished),
        LABELS: "recurring",
      },
    });
    return [...writes];
  };
  return { issues, comments, report };
}

test("one issue per group names every release, its pin, the fix and what is no fix", async () => {
  const { issues, report } = tracker();
  const pin = { tool: "node-image", file: "Dockerfile" };
  assert.deepEqual(await report([row(), row(pin)]), [["create", TITLE]]);
  const [{ body, labels }] = issues;
  assert.deepEqual(labels, ["recurring"]);
  assert.match(body, /- `node` 26\.15\.0, pinned in `\.node-version`/u);
  assert.match(body, /- `node-image` 26\.15\.0, pinned in `Dockerfile`/u);
  assert.match(body, /`line` in `bumps\/policy\.yaml` keeps/u);
  assert.match(body, /\n\nFix: .*move the pin by hand.*leave `line` as it is/u);
  assert.match(body, /\n\nNot a fix: removing `line`/u);
  assert.match(body, /Reported by run: https:\/\/github\.com\/o\/r\/actions/u);
  assert.doesNotMatch(body, /Failed run|next run passes/u);
});

test("an open issue gets a comment only when a new release appears", async () => {
  const { comments, report } = tracker();
  const newer = [row({ outsideLinePastCooldown: "26.16.0" })];
  await report([row()]);
  assert.deepEqual(await report([row({ current: "24.22.0" })]), []);
  assert.deepEqual(await report(newer), [["comment", 1]]);
  assert.match(comments[0].body, /26\.16\.0/u);
  assert.deepEqual(await report(newer), []);
});

test("releases that the issue or a comment already names draw no comment", async () => {
  const { issues, report } = tracker();
  const [a, b, c] = ["a", "b", "c"].map((tool) => row({ tool }));
  const newerB = row({ tool: "b", outsideLinePastCooldown: "26.16.0" });
  await report([a, b, c]);
  assert.deepEqual(await report([a, c]), []);
  assert.deepEqual(await report([c, b, a]), []);
  issues[0].body = issues[0].body.replaceAll("\n", "\r\n");
  assert.deepEqual(await report([a, b, c]), []);
  assert.deepEqual(await report([newerB]), [["comment", 1]]);
  assert.deepEqual(await report([a, newerB, c]), []);
});

test("an issue closes when a complete look at its group finds nothing", async () => {
  const { comments, report } = tracker();
  await report([row()]);
  assert.deepEqual(await report([]), [
    ["comment", 1],
    ["closed", 1],
  ]);
  assert.match(comments[0].body, /^No such release for this group any more: /u);
  assert.deepEqual(await report([]), []);
});

test("a group with a failed or deferred tool keeps its issue as it is", async () => {
  const { report } = tracker();
  await report([row()]);
  assert.deepEqual(await report([], ["node"]), []);
  const partly = [row({ outsideLinePastCooldown: "27.0.0" })];
  assert.deepEqual(await report(partly, ["node"]), []);
});

test("a group with a failed tool still gets its first issue", async () => {
  const { report } = tracker();
  assert.deepEqual(await report([row()], ["node"]), [["create", TITLE]]);
});

test("a group whose name starts another's keeps its own issue", async () => {
  const { report } = tracker([
    { number: 1, body: marker("node-image") },
    { number: 2, body: "An issue that somebody else wrote" },
    { number: 3, body: null },
  ]);
  assert.deepEqual(await report([row()], ["node-image"]), [["create", TITLE]]);
});
