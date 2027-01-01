"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { evaluate } = require("./actions-expression.cjs");
const {
  MEMBER,
  OUTSIDER,
  at,
  orderedBy,
  readyIssue,
  runStep,
} = require("./automation-work-fixtures.cjs");
const { LANES_BOT, LISTED_PERSON } = require("./trusted-list-fixture.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const LABEL = { name: "run:implement" };
const BY_LABEL_EVENT = { EXPLICIT_ISSUE: "7", IS_MANUAL_DISPATCH: "false" };
const SWEEP = {};
const BOT = { __typename: "Bot", login: "github-actions" };

const { jobs } = parseWorkflow(
  fs.readFileSync(path.join(__dirname, "../workflows/implement-work-item.yml"), "utf8"),
);

const ordered = (overrides = {}) =>
  readyIssue({
    author: MEMBER,
    authorAssociation: "MEMBER",
    events: [orderedBy(LISTED_PERSON, 1)],
    ...overrides,
  });
const sized = (size) => ({ fieldValues: [{ name: size, field: { name: "Size" } }] });
const failed = (fields) => ({
  comments: [{ author: BOT, createdAt: at(2), body: `<!-- automation-work-failure ${fields} -->` }],
});

const queue = (issue, options, env = BY_LABEL_EVENT) =>
  runStep("automation-work-queue.mjs", "fetchCandidateQueue", issue, options, env);

function endsRed({ outputs }) {
  const [step] = Object.values(jobs["select-work-slot"].steps).filter(
    ({ with: inputs }) => inputs?.operation === "work:fetch-queue",
  );
  const selected = evaluate(jobs["select-work-slot"].outputs["stopped-orders"], {
    steps: { [step.id]: { outputs } },
  });
  const job = jobs["report-stopped-orders"];
  const needs = { "select-work-slot": { outputs: { "stopped-orders": selected } } };
  if (!evaluate(job.if, { needs })) return false;
  const [{ run, env }] = job.steps;
  assert.equal(evaluate(env.STOPPED_ORDERS, { needs }), selected);
  const { status, stdout } = spawnSync("bash", ["-e", "-c", run], {
    env: { PATH: process.env.PATH, STOPPED_ORDERS: selected },
    encoding: "utf8",
  });
  assert.match(stdout, /^::error::.*#7/u);
  return status !== 0;
}

for (const [name, overrides, code, says] of [
  ["has the size large", sized("large"), "size-exceeds-cap", /Split it into smaller issues/u],
  ["is closed", { state: "CLOSED" }, "item-closed", /Reopen the issue/u],
  [
    "has a hold label",
    { labels: [LABEL, { name: "needs-human" }] },
    "human-hold",
    /remove the label that holds it/u,
  ],
  [
    "has a blocked label and no open blocker",
    { labels: [LABEL, { name: "status:blocked" }] },
    "blocked-label",
    /remove the label `blocked` or `status:blocked`/u,
  ],
  [
    "failed as often as it may",
    failed("class=infrastructure attempt=2"),
    "failure-circuit-breaker",
    /Read the comments about the failed builds/u,
  ],
  [
    "used up its turns",
    failed("class=max-turns attempt=1"),
    "failure-circuit-breaker",
    /split the work into smaller issues/u,
  ],
  [
    "comes from an outsider and that only our own App gave",
    { author: OUTSIDER, authorAssociation: "NONE", events: [orderedBy(LANES_BOT, 1)] },
    "held-for-person",
    /If it may be built, a person on that list orders it again/u,
  ],
  [
    "an account outside the list gave",
    { events: [orderedBy(OUTSIDER, 1)] },
    "untrusted-order",
    /A person on that list orders the build again/u,
  ],
]) {
  test(`an order that ${name} gets one comment with the next step, and the run ends red`, async () => {
    const options = { posted: [] };
    const run = await queue(ordered(overrides), options);
    assert.deepEqual(run.candidates, []);
    assert.equal(options.posted.length, 1);
    const [{ number, body }] = options.posted;
    assert.equal(number, 7);
    assert.ok(body.startsWith(`<!-- automation-work-stopped reason=${code} -->\n`), body);
    assert.match(body, says);
    assert.match(body, /remove the label `run:implement` and add it again\./u);
    assert.equal(endsRed(run), true);
  });
}

for (const env of [BY_LABEL_EVENT, SWEEP]) {
  test(`a second run for the same order posts nothing and is still red (${env === SWEEP ? "sweep" : "label"})`, async () => {
    const options = { posted: [] };
    await queue(ordered(sized("large")), options);
    const second = await queue(ordered(sized("large")), options, env);
    assert.equal(options.posted.length, 1);
    assert.equal(endsRed(second), true);
  });
}

test("the label set again is a new order, and another reason is a new comment", async () => {
  const options = { posted: [] };
  await queue(ordered(sized("large")), options);
  await queue(ordered({ ...sized("large"), events: [orderedBy(LISTED_PERSON, 6)] }), options);
  assert.equal(options.posted.length, 2);
  await queue(ordered({ labels: [LABEL, { name: "needs-human" }] }), options);
  assert.equal(options.posted.length, 3);
});

test("an order that is being built is not stopped, whatever changed on the issue", async () => {
  const pull = {
    number: 40,
    node_id: "PR_40",
    linked: [["acme/demo", 7]],
    head: { ref: "automation/issue-7", repo: { full_name: "acme/demo" } },
    user: { login: LANES_BOT.login, type: LANES_BOT.__typename },
  };
  const held = { labels: [LABEL, { name: "needs-human" }] };
  for (const claim of [{ builds: [7] }, { pulls: [pull] }]) {
    for (const overrides of [sized("large"), held]) {
      const options = { posted: [], ...claim };
      const run = await queue(ordered(overrides), options, SWEEP);
      assert.deepEqual([run.candidates, options.posted], [[], []]);
      assert.equal(endsRed(run), false);
    }
  }
  const options = { posted: [], builds: [8] };
  assert.equal(endsRed(await queue(ordered(sized("large")), options, SWEEP)), true);
});

test("the next step names the status field of the repository", async () => {
  const { SKIP_REASONS } = await import("#automation-core/work-tracking");
  const { buildStoppedOrderComment } = await import(
    "../actions/publish-work-result/work-status.mjs"
  );
  const code = "missing-ready-status";
  const body = buildStoppedOrderComment({ code, ...SKIP_REASONS[code], statusField: "Sta`ge" });
  assert.match(body, /Set `Sta ge` to `agent-ready`/u);
});

test("a person's comment with the marker does not silence the report", async () => {
  const body = "<!-- automation-work-stopped reason=size-exceeds-cap -->";
  const options = { posted: [] };
  const comments = [{ author: OUTSIDER, createdAt: at(2), body }];
  await queue(ordered({ ...sized("large"), comments }), options);
  assert.equal(options.posted.length, 1);
});

test("the report of a stopped order is not a failed attempt", async () => {
  const options = { posted: [] };
  await queue(ordered(sized("large")), options);
  const { parseFailureMarkers } = await import("./work-failure-markers.mjs");
  assert.equal(options.posted.length, 1);
  assert.deepEqual(parseFailureMarkers(options.posted.map(({ body }) => body)), []);
});

for (const [name, overrides] of [
  ["is blocked by another issue", { blockedBy: { nodes: [{ number: 99, state: "OPEN" }] } }],
  [
    "is blocked by another issue and labeled so",
    { blockedBy: { nodes: [{ number: 99, state: "OPEN" }] }, labels: [LABEL, { name: "blocked" }] },
  ],
  ["has open sub-issues", { subIssuesSummary: { total: 3, completed: 1 } }],
  [
    "cools down after a failure",
    failed("class=infrastructure attempt=1 next-after=2026-12-10T06:00:00Z"),
  ],
]) {
  test(`an order that ${name} gets no comment and the run stays green`, async () => {
    for (const env of [BY_LABEL_EVENT, SWEEP]) {
      const options = { posted: [] };
      const run = await queue(ordered(overrides), options, env);
      assert.deepEqual(run.candidates, []);
      assert.deepEqual(options.posted, []);
      assert.equal(endsRed(run), false);
    }
  });
}

test("an order that waits for a free slot gets no comment and the run stays green", async () => {
  const pull = {
    number: 40,
    node_id: "PR_40",
    linked: [["acme/demo", 3]],
    head: { ref: "automation/issue-3", repo: { full_name: "acme/demo" } },
    user: { login: LANES_BOT.login, type: LANES_BOT.__typename },
  };
  const options = { posted: [], pulls: [pull] };
  const run = await queue(ordered(), options, { ...BY_LABEL_EVENT, MAX_CONCURRENT: "1" });
  const { WORK_SIMPLIFY_COMMANDS } = await import(
    "../actions/run-automation-core/commands/work-simplify.ts"
  );
  const { SKIP_REASONS } = await import("#automation-core/work-tracking");
  const { allocateWipSlots } = await import("#automation-core");
  const { outputs } = new Map(WORK_SIMPLIFY_COMMANDS).get("allocate-wip-slots")({ payload: run });
  assert.equal(outputs["selected-issue"], "");
  const { skipped } = allocateWipSlots({
    candidates: run.candidates.map((candidate) => ({ ...candidate, workItemId: "7" })),
    openPullRequests: run.openPullRequests,
    maxOpenWorkPullRequests: run.maxConcurrent,
  });
  assert.equal(SKIP_REASONS[skipped[7]].kind, "waits");
  assert.deepEqual(options.posted, []);
  assert.equal(endsRed(run), false);
});

test("a stopped order does not keep the next one from being built", async () => {
  const options = { posted: [], others: [ordered({ number: 8 })] };
  const run = await queue(ordered(sized("large")), options, SWEEP);
  assert.deepEqual(
    run.candidates.map(({ number }) => number),
    [8],
  );
  assert.deepEqual(
    options.posted.map(({ number }) => number),
    [7],
  );
  assert.equal(endsRed(run), true);
});

test("a refused comment leaves a warning, and the run still ends red", async () => {
  const run = await queue(ordered(sized("large")), { refuseComment: true });
  assert.match(run.messages.join("\n"), /Could not say on issue #7 why it does not start/u);
  assert.equal(endsRed(run), true);
});

test("every reason has a kind, and every stopped reason a next step in its comment", async () => {
  const { SKIP_REASONS } = await import("#automation-core/work-tracking");
  const { skipOrder } = await import("./automation-work-stopped-orders.mjs");
  for (const [code, { kind, why, nextStep }] of Object.entries(SKIP_REASONS)) {
    const posted = [];
    const github = {
      paginate: async () => [],
      rest: { issues: { createComment: async ({ body }) => posted.push(body) } },
    };
    const context = { repo: { owner: "acme", repo: "demo" }, runId: 1 };
    const statusField = "Stage";
    const stoppedOrders = [];
    const policyConfig = { statusField };
    const order = { github, context, stoppedOrders, claimedIds: new Set(), policyConfig };
    await skipOrder(order, 7, code);
    const isStopped = kind === "stopped";
    assert.deepEqual(stoppedOrders, isStopped ? [`#7 (${code})`] : [], code);
    assert.equal(posted.length, isStopped ? 1 : 0, code);
    if (!isStopped) continue;
    const shownStep = nextStep.replace("{status-field}", statusField);
    assert.ok(posted[0].includes(why) && posted[0].includes(shownStep), code);
  }
});
