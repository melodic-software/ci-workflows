"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");

const loadPublish = () =>
  import(pathToFileURL(path.join(__dirname, "../actions/publish-work-result/publish.mjs")).href);

const core = { info() {}, warning() {}, setOutput() {} };
const context = { repo: { owner: "acme", repo: "demo" }, runId: 1 };
const failureComment = {
  body: "<!-- automation-work-failure class=infrastructure attempt=1 -->",
  user: { login: "github-actions[bot]", type: "Bot" },
};

const issueClient = ({
  current,
  options = [],
  write = async () => ({}),
  comments = [failureComment],
  posted = [],
  removeLabel = async () => ({}),
}) => ({
  graphql: async (query) => {
    if (!query.startsWith("query")) return write();
    return {
      repository: {
        issue: {
          id: "I_1",
          issueFieldValues: {
            nodes: current ? [{ name: current, field: { name: "Work status" } }] : [],
          },
        },
        issueFields: {
          nodes: [
            {
              id: "F_1",
              name: "Work status",
              options: options.map((name) => ({ id: `O_${name}`, name })),
            },
          ],
        },
      },
    };
  },
  paginate: async () => comments,
  rest: {
    issues: {
      listComments() {},
      removeLabel,
      createComment: async ({ body }) => {
        posted.push(body);
        return { data: {} };
      },
    },
  },
});

const failingWrite = async () => {
  throw new Error("boom");
};

async function failedWorkAction(failureClass, client) {
  const { publishWork } = await loadPublish();
  const { issueAction } = await publishWork({
    github: issueClient(client),
    context,
    core,
    env: { SELECTED_ISSUE: "7", RESOLVE_FAILURE_CLASS: failureClass },
  });
  return issueAction;
}

async function publishResult(github, result, env = {}) {
  const { publishWork } = await loadPublish();
  const dir = makeTemporaryDirectory("work-result-");
  fs.writeFileSync(path.join(dir, "result.json"), JSON.stringify(result));
  fs.writeFileSync(path.join(dir, "body.md"), "Body");
  return publishWork({
    github,
    context,
    core,
    env: {
      SELECTED_ISSUE: "7",
      ARTIFACT_NAME: "result.json",
      OUTPUT_DIR: dir,
      NORMALIZED_BODY_FILE: path.join(dir, "body.md"),
      ...env,
    },
  });
}

test("a failed work run reports how its work-status escalation ended", async () => {
  const actions = [];
  for (const [failureClass, option] of [
    ["max-turns", "needs-spec"],
    ["infrastructure", "needs-owner-decision"],
  ]) {
    for (const client of [
      { options: [option] },
      { current: option },
      { options: [option], write: failingWrite },
      {},
    ]) {
      actions.push(await failedWorkAction(failureClass, client));
    }
  }
  assert.deepEqual(actions, [
    "escalated-needs-spec",
    "escalated-already-needs-spec",
    "escalated-work-status-error",
    "escalated-work-status-missing",
    "escalated-needs-owner-decision",
    "escalated-already-needs-owner-decision",
    "escalated-work-status-error",
    "escalated-work-status-missing",
  ]);
});

test("only the automation's own failure records count as earlier attempts", async () => {
  const action = await failedWorkAction("infrastructure", {
    options: ["needs-owner-decision"],
    comments: [{ ...failureComment, user: { login: "someone", type: "User" } }],
  });
  assert.equal(action, "recorded-failure-cooldown");
});

test("a held work result reports how its work-status escalation ended", async () => {
  const option = "needs-owner-decision";
  const actions = [];
  const posted = [];
  for (const client of [
    { options: [option] },
    { current: option },
    {},
    { options: [option], write: failingWrite, posted },
  ]) {
    const { issueAction } = await publishResult(issueClient(client), { status: "needs-human" });
    actions.push(issueAction);
  }
  assert.deepEqual(actions, [
    "escalated-needs-owner-decision",
    "escalated-already-needs-owner-decision",
    "escalated-work-status-missing",
    "escalated-work-status-error",
  ]);
  assert.equal(posted.length, 1);
  assert.match(posted[0], /^Could not transition .* due to an API error\.$/mu);
});

const refuse = (status) => async () => {
  throw Object.assign(new Error("refused"), { status });
};

async function publishHeld(status, removeLabel) {
  const posted = [];
  const client = issueClient({ options: ["needs-owner-decision"], posted, removeLabel });
  await publishResult(client, { status, escalation_reason: "Two rules disagree" });
  return posted;
}

async function queueSkipReason(body) {
  const { parseLatestFailureMarker, getCandidateSkipReason } = await import(
    "./automation-work-markers.mjs"
  );
  const latestFailure = parseLatestFailureMarker([{ body, user: failureComment.user }]);
  return getCandidateSkipReason({ size: "small", latestFailure, nowMs: Date.now() });
}

for (const status of ["needs-human", "blocked"]) {
  test(`the queue refuses a ${status} issue whose label could not be removed`, async () => {
    const [stop, outcome, ...others] = await publishHeld(status, refuse(502));
    assert.match(await queueSkipReason(stop), /circuit breaker open/u);
    assert.match(outcome, /Two rules disagree/u);
    assert.doesNotMatch(outcome, /automation-work-failure/u);
    assert.deepEqual(others, []);
  });
}

test("a comment about a label that stays says how to start the issue", async () => {
  const [stop] = await publishHeld("needs-human", refuse(502));
  assert.match(
    stop,
    /Could not remove the label `run:implement`\. This issue is not built again by itself\. To start it, run the workflow `On Automation Event` by hand with `work-implement`/u,
  );
});

for (const [outcome, removeLabel] of [
  ["was removed", async () => ({})],
  ["was not there", refuse(404)],
]) {
  test(`no failure marker is written when the label ${outcome}`, async () => {
    const comments = await publishHeld("needs-human", removeLabel);
    assert.equal(comments.length, 1);
    assert.doesNotMatch(comments[0], /automation-work-failure/u);
    assert.match(comments[0], /not built again until somebody adds the label `run:implement`/u);
  });
}

test("a result that needs a person takes the label back", async () => {
  const removed = [];
  await publishHeld("needs-human", async (request) => removed.push(request));
  assert.deepEqual(removed, [
    { owner: "acme", repo: "demo", issue_number: 7, name: "run:implement" },
  ]);
});

for (const failureClass of ["max-turns", "infrastructure"]) {
  test(`a final failure (${failureClass}) takes the label back and names the manual start`, async () => {
    const removed = [];
    const posted = [];
    await failedWorkAction(failureClass, {
      posted,
      removeLabel: async ({ name }) => removed.push(name),
    });
    assert.deepEqual(removed, ["run:implement"]);
    assert.match(
      posted[0],
      /does not start this issue again\. To try once more, run the workflow/u,
    );
    assert.doesNotMatch(posted[0], /until somebody adds the label/u);
  });
}

for (const [failureClass, env, expected] of [
  ["infrastructure", {}, "recorded-failure-cooldown"],
  ["rate-limit", {}, "recorded-rate-limit-cooldown"],
  ["max-turns", { PATCH_KIND: "checkpoint", PUSHED: "true" }, "recorded-checkpoint-continuation"],
]) {
  test(`a failure that is tried again (${failureClass}) keeps the label`, async () => {
    const { publishWork } = await loadPublish();
    const removed = [];
    const { issueAction } = await publishWork({
      github: issueClient({
        comments: [],
        removeLabel: async (request) => removed.push(request),
      }),
      context,
      core,
      env: { SELECTED_ISSUE: "7", RESOLVE_FAILURE_CLASS: failureClass, ...env },
    });
    assert.equal(issueAction, expected);
    assert.deepEqual(removed, []);
  });
}

test("a build that ends with a pull request takes the label back", async () => {
  const removed = [];
  const client = issueClient({ removeLabel: async (request) => removed.push(request) });
  client.rest.pulls = { list: async () => ({ data: [{ number: 5 }] }) };
  const { issueAction } = await publishResult(
    client,
    { status: "ready" },
    { PUSHED: "true", BRANCH: "work/7" },
  );
  assert.equal(issueAction, "pr-opened");
  assert.deepEqual(removed, [
    { owner: "acme", repo: "demo", issue_number: 7, name: "run:implement" },
  ]);
});

test("a build that closes an already fixed issue takes the label back", async () => {
  const removed = [];
  const client = issueClient({ removeLabel: async ({ name }) => removed.push(name) });
  client.rest.issues.update = async () => ({});
  const { issueAction } = await publishResult(client, { status: "already-fixed" });
  assert.equal(issueAction, "closed-already-fixed");
  assert.deepEqual(removed, ["run:implement"]);
});

test("a ready work result reuses the branch's open pull request", async () => {
  const heads = [];
  const created = [];
  const { prNumber, issueAction } = await publishResult(
    {
      rest: {
        issues: { removeLabel: async () => ({}) },
        pulls: {
          list: async ({ head, state }) => {
            heads.push([head, state]);
            return { data: [{ number: 5 }] };
          },
          create: async (request) => created.push(request),
        },
      },
    },
    { status: "ready", pr_title: "fix: x" },
    { PUSHED: "true", BRANCH: "work/7" },
  );
  assert.deepEqual(heads, [["acme:work/7", "open"]]);
  assert.deepEqual(created, []);
  assert.equal(prNumber, "5");
  assert.equal(issueAction, "pr-opened");
});

test("attempt-1 max-turns with a pushed WIP checkpoint cools down for continuation instead of escalating to needs-spec", async () => {
  const { publishWork } = await loadPublish();
  const posted = [];
  const attempt1 = await publishWork({
    github: issueClient({ options: ["needs-spec"], comments: [], posted }),
    context,
    core,
    env: {
      SELECTED_ISSUE: "7",
      RESOLVE_FAILURE_CLASS: "max-turns",
      PATCH_KIND: "checkpoint",
      PUSHED: "true",
      BRANCH: "automation/issue-7",
    },
  });
  assert.equal(attempt1.status, "failed");
  assert.equal(attempt1.issueAction, "recorded-checkpoint-continuation");
  assert.match(posted[0], /maxTurns Reached With WIP Checkpoint/u);

  const attempt2 = await publishWork({
    github: issueClient({
      options: ["needs-spec"],
      comments: [
        {
          body: "<!-- automation-work-failure class=max-turns attempt=1 -->",
          user: { login: "github-actions[bot]", type: "Bot" },
        },
      ],
      posted,
    }),
    context,
    core,
    env: {
      SELECTED_ISSUE: "7",
      RESOLVE_FAILURE_CLASS: "max-turns",
      PATCH_KIND: "checkpoint",
      PUSHED: "true",
      BRANCH: "automation/issue-7",
    },
  });
  assert.equal(attempt2.status, "needs-spec");
  assert.equal(attempt2.issueAction, "escalated-needs-spec");

  const repoRoot = path.resolve(__dirname, "../..");
  const { parseLatestFailureMarker, getCandidateSkipReason } = await import(
    path.join(repoRoot, ".github/scripts/automation-work-markers.mjs")
  );
  const { evaluateWorkEligibility } = await import(
    path.join(
      repoRoot,
      "packages/automation-core/src/capabilities/work-admission/work-eligibility.ts",
    )
  );
  const postedComment = posted.find((body) => body.includes("automation-work-failure"));
  assert.ok(postedComment, "expected continuation failure marker comment");
  const parsedMarker = parseLatestFailureMarker([
    { body: postedComment, user: { login: "github-actions[bot]", type: "Bot" } },
  ]);
  assert.equal(parsedMarker?.failureClass, "max-turns");
  assert.equal(parsedMarker?.attempt, 1);
  assert.ok(parsedMarker?.nextAfter);

  const nextAfterMs = Date.parse(parsedMarker.nextAfter);
  assert.match(
    getCandidateSkipReason({
      size: "small",
      latestFailure: parsedMarker,
      nowMs: nextAfterMs - 1000,
    }),
    /in failure cooldown/u,
  );
  assert.equal(
    getCandidateSkipReason({
      size: "small",
      latestFailure: parsedMarker,
      nowMs: nextAfterMs + 1000,
    }),
    "",
  );
  const admitted = evaluateWorkEligibility(
    {
      workItemId: "7",
      state: "open",
      workStatus: "agent-ready",
      size: "small",
      latestFailure: parsedMarker,
    },
    { policy: { enabled: true, maxFailureAttempts: 3 }, nowMs: nextAfterMs + 1000 },
  );
  assert.equal(admitted.eligible, true, admitted.reason);
});

for (const [name, upstream, count, problems, reported = ["p2", "artifact only"]] of [
  ["omits a missing count", { HARNESS_PROBLEMS: "" }, undefined, [], []],
  ["preserves a measured zero", { HARNESS_PROBLEMS: "0" }, 0, [], []],
  [
    "adds only the unique artifact entry",
    { HARNESS_PROBLEMS: "2", HARNESS_PROBLEMS_JSON: JSON.stringify(["p1", "p2"]) },
    3,
    ["p1", "p2", "artifact only"],
  ],
  [
    "keeps an upstream count above the 5 listed entries",
    {
      HARNESS_PROBLEMS: "8",
      HARNESS_PROBLEMS_JSON: JSON.stringify(["p1", "p2", "p3", "p4", "p5"]),
    },
    8,
    ["p1", "p2", "p3", "p4", "p5"],
  ],
  [
    "counts a formatted upstream entry and its plain artifact copy once",
    { HARNESS_PROBLEMS: "1", HARNESS_PROBLEMS_JSON: JSON.stringify(["[tool-error/Read] X"]) },
    1,
    ["[tool-error/Read] X"],
    ["X"],
  ],
]) {
  test(`publishWork merges upstream and artifact harness problems: ${name}`, async () => {
    const repoRoot = path.resolve(__dirname, "../..");
    const { publishWork } = await import(
      path.join(repoRoot, ".github/actions/publish-work-result/publish.mjs")
    );
    const outputs = {};
    const core = {
      setOutput: (k, v) => {
        outputs[k] = v;
      },
      info: () => {},
      warning: () => {},
    };
    const dir = makeTemporaryDirectory("work-summary-");
    const summaryFile = path.join(dir, "summary.json");
    fs.writeFileSync(
      path.join(dir, "structured-output.json"),
      JSON.stringify({ status: "blocked", summary: "Blocked.", harness_problems: reported }),
    );
    await publishWork({
      github: issueClient({ options: ["ready"], comments: [], posted: [] }),
      context: { repo: { owner: "melodic-software", repo: "ci-workflows" }, runId: 99 },
      core,
      env: {
        SELECTED_ISSUE: "8",
        SUMMARY_PAYLOAD: summaryFile,
        ARTIFACT_NAME: "structured-output.json",
        OUTPUT_DIR: dir,
        ...upstream,
      },
    });
    assert.equal(JSON.parse(fs.readFileSync(summaryFile, "utf8")).metrics.harnessProblems, count);
    assert.equal(outputs["harness-problems"], String(count ?? ""));
    assert.equal(outputs["harness-problems-json"], problems.length ? JSON.stringify(problems) : "");
  });
}

for (const [name, upstream, incoming, verifier, expected] of [
  ["a formatted upstream entry", ["[tool-error/Read] X"], ["X"], false, 1],
  ["a formatted verifier entry", ["X"], ["[tool-error/Read] X"], true, 1],
  ["a new verifier entry", ["X"], ["Y"], true, 2],
]) {
  test(`mergeHarnessProblems counts ${name} against its plain copy`, async () => {
    const { mergeHarnessProblems } = await import("./automation-harness-problems.mjs");
    const env = {
      HARNESS_PROBLEMS: String(upstream.length),
      HARNESS_PROBLEMS_JSON: JSON.stringify(upstream),
    };
    const merged = mergeHarnessProblems(env, incoming, { verifier });
    assert.equal(merged.count, expected);
    assert.equal(merged.problems.length, expected);
  });
}
