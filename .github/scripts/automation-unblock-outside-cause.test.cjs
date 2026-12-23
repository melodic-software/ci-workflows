"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const {
  agentResult,
  HEAD_1,
  LANES_BOT,
  load,
  postWithDetails,
  round,
  roundMarker,
} = require("./automation-unblock-publish-harness.cjs");
const recorded = require("./fixtures/unblock-hold-labels.json");
const outputSchema = require("../../packages/automation-core/src/capabilities/pull-request-unblocking/unblock-fix.schema.json");

const CAUSES = Object.keys(recorded.outsideCause);

/** One round in which the agent returned `result` for a failing check. */
async function publishResult(result, env = {}) {
  const artifact = agentResult({
    summary: "No edits made.",
    ...result,
  });
  const comments = [];
  const run = await postWithDetails(
    comments,
    round(HEAD_1, 1, {
      TARGET_MODE: "fix-checks",
      AGENT_OUTCOME: "success",
      ...artifact,
      ...env,
    }),
  );
  return { ...run, body: comments[0]?.body ?? "" };
}

/** Two runs on one head, the second with `second` when it differs. */
async function publishTwice(first, second = first) {
  const comments = [];
  await postWithDetails(comments, round(HEAD_1, 1, first));
  const run = await postWithDetails(comments, round(HEAD_1, 1, second));
  return { ...run, body: comments[0].body };
}

const agentFailure = (failureClass, env = {}) => ({
  TARGET_MODE: "fix-checks",
  HARNESS: "claude-code",
  AGENT_OUTCOME: "failure",
  FAILURE_CLASS: failureClass,
  ...env,
});

const pushFailure = (mintOutcome, env = {}) => ({
  TARGET_MODE: "fix-checks",
  PATCH_NAME: "fix.patch",
  MINT_OUTCOME: mintOutcome,
  ...env,
});

function assertUnheld({ addedLabels, outputs, body }, name) {
  assert.deepEqual(addedLabels, [], name);
  assert.equal(outputs["unblock-status"], "outside-cause", name);
  assert.equal(outputs["escalation-label"], "", name);
  assert.match(body, /No hold label was added/u, name);
  assert.match(body, new RegExp(`sha=${HEAD_1} attempt=1`, "u"), name);
}

for (const [cause, numbers] of Object.entries(recorded.outsideCause)) {
  test(`a recorded hold for ${cause} is a comment without a label`, async () => {
    assert.ok(numbers.length > 0);
    for (const number of numbers) {
      const run = await publishResult({
        status: "needs-session",
        outside_cause: cause,
        summary: `Recorded on #${number}.`,
      });
      assertUnheld(run, `#${number}`);
      assert.match(run.body, new RegExp(`Recorded on #${number}\\.`, "u"));
    }
  });
}

for (const [group, claim, env] of [
  ["heldForPullRequest", {}, {}],
  [
    "heldAfterEdits",
    { outside_cause: "red-main" },
    { PATCH_NAME: "fix.patch" },
  ],
]) {
  test(`a recorded hold in ${group} keeps its label`, async () => {
    for (const [label, numbers] of Object.entries(recorded[group])) {
      for (const number of numbers) {
        const run = await publishResult({ status: label, ...claim }, env);
        assert.deepEqual(run.addedLabels, [label], `#${number}`);
      }
    }
  });
}

test("a hold that somebody else set starts no round and is not touched", async () => {
  const { executeCommandAsync } = await load(
    "../actions/run-automation-core/cli.ts",
  );
  const others = ["do-not-merge", "needs-owner-decision"].map((label) => ({
    number: 1,
    label,
  }));
  for (const { number, label } of [...recorded.heldBySession, ...others]) {
    const { outputs } = await executeCommandAsync({
      command: "evaluate-unblock",
      workspaceDir: __dirname,
      payload: {
        prNumber: number,
        headSha: HEAD_1,
        prState: "OPEN",
        unblockEnabled: true,
        labels: [label],
        failingChecks: [{ name: "Test", conclusion: "failure" }],
        comments: [],
        unresolvedThreads: [],
      },
    });
    assert.match(outputs["unblock-reason"], /human-hold label/u, label);
    const comments = [];
    const run = await postWithDetails(
      comments,
      {
        ELIGIBLE: outputs["unblock-eligible"],
        EVAL_STATUS: outputs["unblock-status"],
        SHOULD_ESCALATE: outputs["unblock-should-escalate"],
        MARKER: outputs["unblock-marker"],
        TARGET_MODE: outputs["unblock-target-mode"],
      },
      { render: false },
    );
    assert.deepEqual([comments, run.addedLabels, run.writes], [[], [], []]);
  }
});

test("a red base branch at the round limit adds no label", async () => {
  const { executeCommandAsync } = await load(
    "../actions/run-automation-core/cli.ts",
  );
  const evaluate = async (baseBranchHealth) => {
    const { outputs } = await executeCommandAsync({
      command: "evaluate-unblock",
      workspaceDir: __dirname,
      payload: {
        prNumber: 1,
        headSha: HEAD_1,
        prState: "OPEN",
        unblockEnabled: true,
        labels: [],
        failingChecks: [{ name: "Test", conclusion: "failure" }],
        comments: [],
        unresolvedThreads: [],
        pushedUnblockRounds: 3,
        baseBranchHealth,
      },
    });
    return outputs["unblock-should-escalate"];
  };
  assert.equal(await evaluate("red"), "false");
  assert.equal(await evaluate("green"), "true");
});

for (const [name, result, env, label] of [
  [
    "an owner stop",
    { status: "needs-human", outside_cause: "red-main" },
    {},
    "needs-human",
  ],
  ["no cause", { status: "needs-session" }, {}, "needs-session"],
  [
    "an unknown cause",
    { status: "needs-session", outside_cause: "constructor" },
    {},
    "needs-session",
  ],
  [
    "no failing check",
    { status: "needs-session", outside_cause: "red-main" },
    { TARGET_MODE: "resolve-threads" },
    "needs-session",
  ],
  [
    "an exported edit",
    { status: "needs-session", outside_cause: "red-main" },
    { PATCH_NAME: "fix.patch" },
    "needs-session",
  ],
  [
    "a rejected push",
    { status: "needs-session", outside_cause: "red-main" },
    { PUSH_REJECTED_REASON: "restricted workflow path" },
    "needs-session",
  ],
  [
    "a used-up turn limit",
    { status: "needs-session", outside_cause: "red-main" },
    { FAILURE_CLASS: "max-turns" },
    "needs-session",
  ],
  ...["timeout", "shell-failed", "other", ""].map((failureClass) => [
    `a run that failed as "${failureClass}"`,
    { status: "needs-session", outside_cause: "red-main" },
    { AGENT_OUTCOME: "failure", FAILURE_CLASS: failureClass },
    "needs-session",
  ]),
  [
    "a run of unknown outcome",
    { status: "needs-session", outside_cause: "red-main" },
    { AGENT_OUTCOME: "" },
    "needs-session",
  ],
]) {
  test(`a result with ${name} keeps ${label}`, async () => {
    assert.deepEqual((await publishResult(result, env)).addedLabels, [label]);
  });
}

for (const [name, first, second] of [
  ...["rate-limit", "credit-stop", "auth", "no-credential", "overloaded"].map(
    (failureClass) => [failureClass, agentFailure(failureClass)],
  ),
  ["a refused push token", pushFailure("failure")],
  [
    "a usage limit, then a refused push token",
    agentFailure("rate-limit"),
    pushFailure("failure"),
  ],
]) {
  test(`two runs stopped by ${name} add no label and end the retries`, async () => {
    assertUnheld(await publishTwice(first, second), name);
  });
}

for (const [name, first, second] of [
  ...[
    "timeout",
    "other",
    "shell-failed",
    "credential-stop",
    "install-failed",
    "sandbox-unavailable",
    "no-execution",
    "infra",
  ].map((failureClass) => [failureClass, agentFailure(failureClass)]),
  ["a failed push", pushFailure("success")],
  [
    "a timeout, then a usage limit",
    agentFailure("timeout"),
    agentFailure("rate-limit"),
  ],
  [
    "a usage limit, then a timeout",
    agentFailure("rate-limit"),
    agentFailure("timeout"),
  ],
  [
    "a failed push, then a refused push token",
    pushFailure("success"),
    pushFailure("failure"),
  ],
  ...["resolve-threads", "rebase", ""].flatMap((mode) => [
    [
      `a usage limit in a "${mode}" round`,
      agentFailure("rate-limit", { TARGET_MODE: mode }),
    ],
    [
      `a refused push token in a "${mode}" round`,
      pushFailure("failure", { TARGET_MODE: mode }),
    ],
  ]),
  [
    "a usage limit in a round for threads, then in one for a check",
    agentFailure("rate-limit", { TARGET_MODE: "resolve-threads" }),
    agentFailure("rate-limit"),
  ],
  ...["opencode", ""].map((harness) => [
    `a usage limit that harness "${harness}" can take from a tool error`,
    agentFailure("rate-limit", { HARNESS: harness }),
  ]),
]) {
  test(`two runs stopped by ${name} still add needs-session`, async () => {
    const { addedLabels, outputs } = await publishTwice(first, second);
    assert.deepEqual(addedLabels, ["needs-session"]);
    assert.equal(outputs["unblock-status"], "needs-session");
  });
}

test("a failure recorded without its cause keeps the label", async () => {
  const comments = [
    {
      id: 1,
      user: LANES_BOT,
      body: `${roundMarker("2".repeat(40), 1)}\n<!-- automation-unblock-push-failures: 1 head=${HEAD_1} -->`,
    },
  ];
  const { addedLabels } = await postWithDetails(
    comments,
    round(HEAD_1, 1, agentFailure("rate-limit")),
  );
  assert.deepEqual(addedLabels, ["needs-session"]);
});

test("a tool error in the text of a run never leaves the label off", async () => {
  const { classifyExecutionFailure } = await load(
    "../../packages/automation-core/src/shared/agent-execution/failure-classifier.ts",
  );
  for (const text of [
    "bash: line 1: golangci-lint: command not found",
    "ENOENT: no such file or directory, open 'dist/index.js'",
    "bwrap: execvp make: No such file or directory",
  ]) {
    for (const source of [{ stderr: text }, { harnessProblems: [text] }]) {
      const { failureClass } = classifyExecutionFailure({
        harness: "claude-code",
        exitCode: 1,
        ...source,
      });
      const { addedLabels } = await publishTwice(agentFailure(failureClass));
      assert.deepEqual(addedLabels, ["needs-session"], text);
    }
  }
});

test("the output schema offers exactly the causes that leave the label off", () => {
  assert.deepEqual(
    outputSchema.properties.outside_cause.enum.toSorted(),
    CAUSES.toSorted(),
  );
});

test("the work and harness of the round reach the step that decides on the label", () => {
  const read = (file) => fs.readFileSync(path.join(__dirname, file), "utf8");
  assert.match(
    read("../workflows/unblock-pull-request.yml"),
    /target-mode: \$\{\{ steps\.evaluate\.outputs\.unblock-target-mode \}\}/u,
  );
  assert.match(
    read("../actions/publish-unblock-result/action.yml"),
    /TARGET_MODE: \$\{\{ steps\.opts\.outputs\.target-mode \}\}/u,
  );
  assert.match(
    read("../actions/publish-unblock-result/action.yml"),
    /HARNESS: \$\{\{ steps\.opts\.outputs\.harness \}\}/u,
  );
});
