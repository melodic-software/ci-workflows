"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { makeTemporaryDirectory } = require("../../scripts/temporary-directories.cjs");
const { issueTracker } = require("../report-failure-issue/issue-tracker-fixture.cjs");
const { resolveOutputMode, run } = require("./report.cjs");

require("../../scripts/use-text-rules-fixture.cjs");

const TITLE = "Review the release of node outside its allowed line";
const marker = (group) => `<!-- report-failure-issue: version-bump-outside-line: ${group} -->`;
const row = (over) => ({
  tool: "node",
  group: "node",
  file: ".node-version",
  policy: "bumps/policy.yaml",
  current: "24.21.0",
  outsideLinePastCooldown: "26.15.0",
  ...over,
});

function tracker(openIssues, { outputMode = "issue" } = {}) {
  const { issues, comments, writes, client } = issueTracker(openIssues);
  const outputs = {};
  client.core.setOutput = (name, value) => {
    outputs[name] = value;
  };
  const report = async (outside, unfinished = [], extraEnv = {}) => {
    writes.length = 0;
    await run({
      ...client,
      env: {
        STANDARDS_DIR: process.env.STANDARDS_DIR,
        OUTSIDE_LINE: JSON.stringify(outside),
        UNFINISHED_GROUPS: JSON.stringify(unfinished),
        LABELS: "recurring",
        OUTPUT_MODE: outputMode,
        ...extraEnv,
      },
    });
    return [...writes];
  };
  return { issues, comments, outputs, report };
}

test("one issue per group names every release, its pin, the fix and what is no fix", async () => {
  const { issues, report } = tracker();
  const pin = { tool: "node-image", file: "Dockerfile" };
  assert.deepEqual(await report([row(), row(pin)]), [["create", TITLE]]);
  const [{ body, labels }] = issues;
  assert.deepEqual(labels, ["recurring"]);
  assert.match(
    body,
    /^## Summary\n\nEach release of node outside its allowed line is reviewed\.\n\n## Motivation\n/u,
  );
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

test("a person who names a new release does not replace the comment about it", async () => {
  const { comments, report } = tracker();
  await report([row()]);
  comments.push({
    issue_number: 1,
    user: { type: "User" },
    body: "- `node` 26.16.0, pinned in `.node-version`",
  });
  assert.deepEqual(await report([row({ outsideLinePastCooldown: "26.16.0" })]), [["comment", 1]]);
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
  const byBot = { user: { type: "Bot" }, labels: ["recurring"] };
  const { report, outputs } = tracker([
    { ...byBot, number: 1, body: marker("node-image") },
    { ...byBot, number: 2, body: "An issue of another automation" },
    { ...byBot, number: 3, body: null },
  ]);
  assert.deepEqual(await report([row()], ["node-image"]), [["create", TITLE]]);
  assert.equal(outputs["output-mode"], "issue");
  assert.equal(outputs["outside-line-count"], "1");
  assert.equal(outputs["digest-written"], "false");
  const closesOther = [
    ["comment", 1],
    ["closed", 1],
  ];
  assert.deepEqual(await report([row()]), closesOther, "the search did see the other group");
});

test("an issue that a person wrote neither replaces the group's own issue nor closes", async () => {
  const { report } = tracker([
    { number: 1, user: { type: "User" }, labels: ["recurring"], body: marker("node") },
  ]);
  assert.deepEqual(await report([]), []);
  assert.deepEqual(await report([row()]), [["create", TITLE]]);
  assert.deepEqual(await report([]), [
    ["comment", 2],
    ["closed", 2],
  ]);
});

test("default digest mode writes Markdown + JSON telemetry to GITHUB_STEP_SUMMARY with zero GitHub issue calls", async () => {
  const summaryFile = path.join(makeTemporaryDirectory("outside-line-digest-"), "summary.md");
  const outputs = {};
  const throwingGithub = {
    hook: {
      after() {
        throw new Error("github hook must not be called in digest mode");
      },
      error() {
        throw new Error("github hook must not be called in digest mode");
      },
    },
    paginate() {
      throw new Error("github.paginate must not be called in digest mode");
    },
    rest: {
      issues: {
        listForRepo() {
          throw new Error("listForRepo must not be called in digest mode");
        },
        create() {
          throw new Error("create must not be called in digest mode");
        },
        createComment() {
          throw new Error("createComment must not be called in digest mode");
        },
        update() {
          throw new Error("update must not be called in digest mode");
        },
      },
    },
  };
  const core = {
    setOutput(name, value) {
      outputs[name] = value;
    },
    warning() {},
  };

  await run({
    github: throwingGithub,
    context: { repo: { owner: "o", repo: "r" } },
    core,
    env: {
      OUTSIDE_LINE: JSON.stringify([row(), row({ tool: "node-image", file: "Dockerfile" })]),
      UNFINISHED_GROUPS: JSON.stringify(["node"]),
      LABELS: "recurring",
      GITHUB_STEP_SUMMARY: summaryFile,
    },
  });

  assert.deepEqual(outputs, {
    "output-mode": "digest",
    "outside-line-count": "2",
    "digest-written": "true",
  });
  const written = fs.readFileSync(summaryFile, "utf8");
  assert.match(written, /^### Version Bump Outside-Line Digest/mu);
  assert.match(
    written,
    /\| `node` \| `node` \| `24\.21\.0` \| `26\.15\.0` \| `\.node-version` \| `bumps\/policy\.yaml` \| yes \|/u,
  );
  assert.match(
    written,
    /\| `node` \| `node-image` \| `24\.21\.0` \| `26\.15\.0` \| `Dockerfile` \| `bumps\/policy\.yaml` \| yes \|/u,
  );
  const jsonMatch = /```json\n([\s\S]+?)\n```/u.exec(written);
  assert.ok(jsonMatch, `expected fenced JSON telemetry in summary:\n${written}`);
  const parsed = JSON.parse(jsonMatch[1]);
  assert.equal(parsed.kind, "version-bump-outside-line-digest");
  assert.equal(parsed.outputMode, "digest");
  assert.equal(parsed.outsideLineCount, 2);
  assert.equal(parsed.groupCount, 1);
  assert.deepEqual(parsed.unfinishedGroups, ["node"]);
  assert.equal(parsed.items.length, 2);
});

test("digest mode uses core.summary when available and handles empty outside-line lists", async () => {
  const chunks = [];
  const outputs = {};
  const core = {
    setOutput(name, value) {
      outputs[name] = value;
    },
    summary: {
      addRaw(text) {
        chunks.push(text);
        return this;
      },
      async write() {},
    },
  };
  await run({
    github: null,
    context: { repo: { owner: "o", repo: "r" } },
    core,
    env: { OUTSIDE_LINE: "[]", UNFINISHED_GROUPS: "[]", OUTPUT_MODE: "digest" },
  });
  assert.deepEqual(outputs, {
    "output-mode": "digest",
    "outside-line-count": "0",
    "digest-written": "true",
  });
  const text = chunks.join("");
  assert.match(text, /No releases outside their allowed policy line past cooldown\./u);
  const parsed = JSON.parse(/```json\n([\s\S]+?)\n```/u.exec(text)[1]);
  assert.equal(parsed.outsideLineCount, 0);
  assert.deepEqual(parsed.items, []);
});

test("invalid output-mode is rejected cleanly", async () => {
  assert.throws(() => resolveOutputMode("email"), /Invalid output-mode "email"/u);
  await assert.rejects(
    () =>
      run({
        github: null,
        context: { repo: { owner: "o", repo: "r" } },
        core: { setOutput() {} },
        env: { OUTSIDE_LINE: "[]", UNFINISHED_GROUPS: "[]", OUTPUT_MODE: "slack" },
      }),
    /Invalid output-mode "slack"/u,
  );
});
