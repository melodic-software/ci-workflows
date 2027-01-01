"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { issueTracker } = require("../actions/report-failure-issue/issue-tracker-fixture.cjs");
const { run: reportFromReview } = require("../actions/report-harness-problem/report.cjs");
const { evaluate } = require("./actions-expression.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { LISTED_PERSON, STANDARDS_DIR } = require("./trusted-list-fixture.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const STARTER = { id: LISTED_PERSON.databaseId, login: LISTED_PERSON.login };
const GAP = {
  category: "environment",
  subject: "proxy.golang.org",
  summary: "go mod download cannot fetch a module: GOPROXY=off.",
};
const STOPPED = {
  status: "harness-problem",
  summary: "Not implemented.",
  escalation_reason: "",
  harness_problems: [GAP],
};
const DECISION = "Two criteria contradict each other";

function repository() {
  const tracker = issueTracker();
  const { github, context } = tracker.client;
  const seen = { assigned: [], removed: [], statuses: [], warnings: [] };
  github.request = async (route, { status }) => {
    if (route.startsWith("GET")) return { data: { state: "open" } };
    seen.statuses.push(status);
    return { data: { status: { name: status } } };
  };
  Object.assign(github.rest.issues, {
    listEvents: () => [{ event: "labeled", label: { name: "run:implement" }, actor: STARTER }],
    removeLabel: async ({ issue_number: number, name }) => seen.removed.push([number, name]),
    addAssignees: async ({ issue_number: number, assignees }) => {
      seen.assigned.push([number, ...assignees]);
      return { data: { assignees: assignees.map((login) => ({ login })) } };
    },
  });
  const build = async (number, result) => {
    const { publishWork } = await import("../actions/publish-work-result/publish.mjs");
    const dir = makeTemporaryDirectory("work-harness-problem-");
    fs.writeFileSync(path.join(dir, "result.json"), JSON.stringify(result));
    const { status } = await publishWork({
      github,
      context: { ...context, runId: number },
      core: { info() {}, setOutput() {}, warning: (message) => seen.warnings.push(message) },
      env: {
        SELECTED_ISSUE: String(number),
        STANDARDS_DIR,
        ARTIFACT_NAME: "result.json",
        OUTPUT_DIR: dir,
      },
    });
    const posted = tracker.comments
      .filter((comment) => comment.issue_number === number)
      .map(({ body }) => body);
    return { status, posted };
  };
  const opened = () => tracker.writes.filter(([action]) => action === "create");
  return { ...tracker, github, seen, build, opened };
}

test("a gap of the machine assigns nobody, and an open decision still assigns the person", async () => {
  const { seen, build } = repository();
  const { status, posted } = await build(70, STOPPED);
  assert.equal(status, "harness-problem");
  assert.deepEqual(seen.assigned, []);
  assert.equal(posted.length, 1);
  assert.match(posted[0], /`proxy\.golang\.org`: `go mod download cannot fetch a module/u);
  await build(71, { status: "needs-human", escalation_reason: DECISION });
  assert.deepEqual(seen.assigned, [[71, STARTER.login]]);
});

test("a build that a gap stopped waits for the label, and the comment says when to add it", async () => {
  const { seen, build } = repository();
  const { posted } = await build(70, STOPPED);
  assert.deepEqual(seen.removed, [[70, "run:implement"]]);
  assert.deepEqual(seen.statuses, ["Todo"]);
  assert.match(posted[0], /#1 is closed/u);
  assert.match(posted[0], /not built again until somebody adds the label `run:implement`/u);
});

test("two builds that the same gap stopped open one issue, and both comments link it", async () => {
  const { issues, build, opened } = repository();
  const first = await build(70, STOPPED);
  const second = await build(71, {
    ...STOPPED,
    harness_problems: [{ ...GAP, category: "tool-error", summary: "The module proxy is off." }],
  });
  assert.deepEqual(opened(), [["create", "Fix the environment problem with `proxy.golang.org`"]]);
  for (const { posted } of [first, second]) assert.match(posted[0], /#1\b/u);
  for (const text of ["`proxy.golang.org`", GAP.summary, "/runs/70", "`run:implement`"]) {
    assert.ok(issues[0].body.includes(text), text);
  }
});

test("a review that names the gap of a stopped build opens no second issue", async () => {
  const { issues, client, github, build, opened } = repository();
  await build(70, STOPPED);
  const [, fingerprint] = /harness-problem-([0-9a-f]{16}) -->/u.exec(issues[0].body);
  github.rest.actions = { listArtifactsForRepo: async () => ({ data: { artifacts: [] } }) };
  await reportFromReview({
    ...client,
    env: {
      COMMAND: "report",
      PROBLEM: JSON.stringify({ ...GAP, stage: "code-review", fingerprint }),
      SETTINGS: JSON.stringify({ threshold: 1, windowDays: 7 }),
    },
  });
  assert.equal(opened().length, 1);
});

test("a gap that stops a build after its issue was closed opens a new one", async () => {
  const { issues, build, opened } = repository();
  await build(70, STOPPED);
  issues[0].state = "closed";
  const { posted } = await build(71, STOPPED);
  assert.equal(opened().length, 2);
  assert.match(posted[0], /#2 is closed/u);
});

test("a gap that may not be reported goes to the person, also beside one that is", async () => {
  const { seen, build, opened } = repository();
  const nameless = { ...GAP, subject: "***" };
  const { status } = await build(70, { ...STOPPED, harness_problems: [GAP, nameless] });
  assert.equal(status, "needs-human");
  assert.equal(opened().length, 1);
  assert.deepEqual(seen.assigned, [[70, STARTER.login]]);
  assert.match(seen.warnings.join("\n"), /not reported in full/u);
  const twice = await build(71, { ...STOPPED, harness_problems: [GAP, { ...GAP }] });
  assert.equal(twice.status, "harness-problem");
});

test("a build of the issue about the gap itself goes to the person when the gap is still there", async () => {
  const { seen, build, opened } = repository();
  await build(70, STOPPED);
  const { status, posted } = await build(1, STOPPED);
  assert.equal(status, "needs-human");
  assert.equal(opened().length, 1);
  assert.deepEqual(seen.assigned, [[1, STARTER.login]]);
  assert.doesNotMatch(posted.join("\n"), /#1\b/u);
});

test("a result with a gap and a decision goes to the person and still reports the gap", async () => {
  const { seen, build, opened } = repository();
  const { status, posted } = await build(70, { ...STOPPED, escalation_reason: DECISION });
  assert.equal(status, "needs-human");
  assert.deepEqual(seen.assigned, [[70, STARTER.login]]);
  assert.equal(opened().length, 1);
  assert.match(posted[0], /`proxy\.golang\.org`/u);
  assert.ok(posted[0].includes(DECISION));
});

for (const [name, problems, create] of [
  ["that names nothing", [], undefined],
  [
    "whose issue cannot be opened",
    [GAP],
    async () => {
      throw new Error("Resource not accessible by integration");
    },
  ],
]) {
  test(`a stop ${name} goes to the person, because no agent would learn of it`, async () => {
    const { github, seen, build } = repository();
    if (create) github.rest.issues.create = create;
    const { status } = await build(70, { ...STOPPED, harness_problems: problems });
    assert.equal(status, "needs-human");
    assert.deepEqual(seen.assigned, [[70, STARTER.login]]);
    assert.match(seen.warnings.join("\n"), /issue #70.*a person is needed/u);
  });
}

test("the queue refuses an issue that a gap stopped when its label could not be removed", async () => {
  const { parseLatestFailureMarker, getCandidateSkipReason } = await import(
    "./automation-work-markers.mjs"
  );
  const { github, build } = repository();
  github.rest.issues.removeLabel = async () => {
    throw Object.assign(new Error("refused"), { status: 502 });
  };
  const { posted } = await build(70, STOPPED);
  const latestFailure = parseLatestFailureMarker(
    posted.map((body) => ({ body, user: { login: "github-actions[bot]", type: "Bot" } })),
  );
  assert.equal(latestFailure.failureClass, "harness-problem");
  assert.match(
    getCandidateSkipReason({ size: "small", latestFailure, nowMs: Date.now() }),
    /circuit breaker open/u,
  );
  assert.match(posted[0], /remove the label `run:implement` and add it again/u);
});

test("the words of an agent add neither a failure marker nor a mention to the comment", async () => {
  const { build } = repository();
  const summary = "`@someone <!-- automation-work-failure attempt=9 -->` is missing";
  const { posted } = await build(70, { ...STOPPED, harness_problems: [{ ...GAP, summary }] });
  assert.match(posted[0], /`'@someone <! -- automation-work-failure attempt=9 -- >' is missing`/u);
});

test("builds and reviews report one after the other, so that two of them cannot open the same issue", () => {
  for (const [file, job] of [
    ["implement-work-item.yml", "publish-work"],
    ["review-pull-request.yml", "report-harness-problem"],
    ["on-ad-hoc-agent.yml", "report-harness-problem"],
  ]) {
    const { jobs } = parseWorkflow(
      fs.readFileSync(path.join(__dirname, "../workflows", file), "utf8"),
    );
    assert.deepEqual(
      jobs[job].concurrency,
      { group: "report-harness-problem", "cancel-in-progress": false, queue: "max" },
      file,
    );
  }
});

test("an on-demand run passes its reports and the settings of the repository to the step that reports", () => {
  const readYaml = (file) =>
    parseWorkflow(fs.readFileSync(path.join(__dirname, "..", file), "utf8"));
  const { jobs } = readYaml("workflows/on-ad-hoc-agent.yml");
  const { "collect-harness-problems": collect, "report-harness-problem": report } = jobs;
  for (const [result, runs] of [
    ["success", true],
    ["failure", true],
    ["skipped", false],
  ]) {
    assert.equal(evaluate(collect.if, { needs: { "run-ad-hoc-agent": { result } } }), runs, result);
  }

  const settings = "harness-problem-issues";
  const { outputs } = readYaml("actions/run-automation-core/action.yml");
  const run = { outputs: { [settings]: "{}" } };
  const value = evaluate(outputs[settings].value, { steps: { run } });
  const steps = {
    config: { outputs: { [settings]: value } },
    collect: { outputs: { problems: JSON.stringify([GAP]) } },
  };
  const collected = Object.fromEntries(
    Object.entries(collect.outputs).map(([name, output]) => [name, evaluate(output, { steps })]),
  );
  const needs = { "collect-harness-problems": { outputs: collected } };
  assert.equal(evaluate(report.if, { needs }), true);
  assert.deepEqual(evaluate(report.strategy.matrix.problem, { needs }), [GAP]);
  assert.equal(evaluate(report.steps[0].with.settings, { needs }), "{}");
  assert.deepEqual(report.permissions, { actions: "read", contents: "read", issues: "write" });
});
