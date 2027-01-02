const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const { evaluate } = require("./actions-expression.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const { jobs } = parseWorkflow(
  fs.readFileSync(path.join(__dirname, "../workflows/implement-work-item.yml"), "utf8"),
);
const load = (file) => import(pathToFileURL(path.join(__dirname, file)).href);
const dispatch = async (operation, runtime) =>
  (await load("../actions/run-github-operation/dispatch.mjs")).dispatchAutomationScript(operation, {
    context: { repo: { owner: "acme", repo: "demo" } },
    env: { SELECTED_ISSUE: "7" },
    ...runtime,
  });

const APP = "melodic-automation-lanes[bot]";
const assigned = (assignee, assigner) => ({
  event: "assigned",
  actor: { login: assignee },
  assignee: { login: assignee },
  assigner: { login: assigner },
});

function fakeGithub({ issue = {}, events = [], openPullRequests = 0, patch } = {}) {
  const writes = [];
  const warnings = [];
  const current = { state: "open", assignees: [], ...issue };
  const github = {
    request: async (route, request) => {
      if (route.startsWith("GET")) return { data: current };
      writes.push(["status", request.status]);
      return patch ? patch() : { data: { status: { name: request.status } } };
    },
    graphql: async () => ({
      repository: { issue: { closedByPullRequestsReferences: { totalCount: openPullRequests } } },
    }),
    paginate: async () => events,
    rest: {
      issues: {
        get: async () => ({ data: current }),
        listEvents: () => {},
        removeAssignees: async ({ assignees }) => {
          writes.push(["unassign", assignees]);
          return {
            data: { assignees: current.assignees.filter((a) => !assignees.includes(a.login)) },
          };
        },
      },
    },
  };
  const core = { warning: (message) => warnings.push(message) };
  return { github, core, writes, warnings };
}

test("the start sets any open issue to In progress", async () => {
  for (const status of ["Draft", "Todo", "In review", undefined]) {
    const fake = fakeGithub({ issue: { status: status && { name: status } } });
    await dispatch("work:start-issue", fake);
    assert.deepEqual(fake.writes, [["status", "In progress"]], String(status));
    assert.deepEqual(fake.warnings, []);
  }
});

test("the start removes the person the App assigned and keeps the one somebody else did", async () => {
  const fake = fakeGithub({
    issue: { assignees: [{ login: "ours" }, { login: "theirs" }, { login: "taken-over" }] },
    events: [
      assigned("ours", APP),
      assigned("theirs", "a-person"),
      assigned("taken-over", APP),
      assigned("taken-over", "a-person"),
    ],
  });
  await dispatch("work:start-issue", fake);
  assert.deepEqual(fake.writes.at(-1), ["unassign", ["ours"]]);
  assert.deepEqual(fake.warnings, []);
});

test("a removal that GitHub ignores leaves a warning", async () => {
  const issue = { assignees: [{ login: "ours" }] };
  const fake = fakeGithub({ issue, events: [assigned("ours", APP)] });
  fake.github.rest.issues.removeAssignees = async () => ({ data: issue });
  await dispatch("work:start-issue", fake);
  assert.deepEqual(fake.warnings, ["GitHub did not unassign ours from issue #7."]);
});

test("the status is the only field of its request, so no other change is lost with it", async () => {
  const fake = fakeGithub();
  const requests = [];
  const { request } = fake.github;
  fake.github.request = (route, options) => {
    requests.push([route, new Set(Object.keys(options))]);
    return request(route, options);
  };
  await dispatch("work:start-issue", fake);
  assert.deepEqual(requests.at(-1), [
    "PATCH /repos/{owner}/{repo}/issues/{issue_number}",
    new Set(["owner", "repo", "issue_number", "headers", "status"]),
  ]);
});

test("the start does not touch a closed issue", async () => {
  const fake = fakeGithub({
    issue: { state: "closed", assignees: [{ login: "ours" }] },
    events: [assigned("ours", APP)],
  });
  await dispatch("work:start-issue", fake);
  assert.deepEqual(fake.writes, []);
});

for (const [name, patch] of [
  [
    "a refused request",
    () => {
      throw new Error("Resource not accessible by integration");
    },
  ],
  ["an answer without status", () => ({ data: {} })],
]) {
  test(`${name} leaves a warning and the start goes on`, async () => {
    const fake = fakeGithub({
      patch,
      issue: { assignees: [{ login: "ours" }] },
      events: [assigned("ours", APP)],
    });
    await dispatch("work:start-issue", fake);
    assert.equal(fake.warnings.length, 1);
    assert.match(fake.warnings[0], /Could not set the status In progress on issue #7/u);
    assert.deepEqual(fake.writes.at(-1), ["unassign", ["ours"]]);
  });
}

test("the claim sets the status with its one token, which cannot change code", () => {
  const { steps } = jobs["request-issue-claim"];
  const mint = steps.find(({ id }) => id === "mint");
  const [claim, revoke] = steps.slice(-2);
  assert.equal(mint.with.activity, "open-pr");
  assert.equal(claim.with["start-issue"], "true");
  assert.match(claim.with["github-token"], /steps\.mint\.outputs\.token/u);
  assert.match(revoke.with.token, /steps\.mint\.outputs\.token/u);
  assert.ok([jobs["implement-issue"].needs].flat().includes("request-issue-claim"));
});

test("a cancelled run and a run refused at its turn return the issue when they have no pull request", () => {
  const job = jobs["return-cancelled-work"];
  const runs = ({ cancelled, refusal = "", selected = "7", pr = "" }) =>
    Boolean(
      evaluate(job.if.replace("cancelled()", String(cancelled)), {
        needs: {
          "select-work-slot": { outputs: { "selected-issue": selected } },
          "implement-issue": { outputs: { "claim-refusal": refusal } },
          "publish-work": { outputs: { "pr-number": pr } },
        },
      }),
    );
  assert.equal(runs({ cancelled: true }), true);
  assert.equal(runs({ cancelled: false }), false);
  assert.equal(runs({ cancelled: false, refusal: "issue-claim-expired" }), true);
  assert.equal(runs({ cancelled: true, selected: "" }), false);
  assert.equal(runs({ cancelled: true, pr: "12" }), false);
  assert.ok(jobs["publish-work"].if.includes("!cancelled()"), "no failed attempt is recorded");
});

test("the return step sets Todo and leaves labels, comments and assignees alone", async () => {
  const step = jobs["return-cancelled-work"].steps.find(
    ({ with: inputs }) => inputs?.operation === "work:return-cancelled-issue",
  );
  const fake = fakeGithub({ issue: { assignees: [{ login: "ours" }] } });
  fake.github.rest = {};
  await dispatch(step.with.operation, fake);
  assert.deepEqual(fake.writes, [["status", "Todo"]]);

  const taken = fakeGithub({ openPullRequests: 1 });
  await dispatch(step.with.operation, taken);
  assert.deepEqual(taken.writes, [], "the pull request of another run keeps the status");
});
