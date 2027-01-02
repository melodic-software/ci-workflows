const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { LISTED_PERSON, STANDARDS_DIR } = require("./trusted-list-fixture.cjs");

const HELD_SHA = "1".repeat(40);
const NEXT_SHA = "2".repeat(40);
const LATER_SHA = "3".repeat(40);
const FIXED_SHA = "4".repeat(40);
const HOLD_LABEL = "needs-human";
const OUTSIDE_ACTOR_LABEL = "security: outside-actor";
const LANES_BOT = { login: "melodic-automation-lanes[bot]", type: "Bot" };
const ACTIONS_BOT = { login: "github-actions[bot]", type: "Bot" };
const PERSON = { login: "kyle-sexton", type: "User" };
const NEEDS_HUMAN_ESCALATION = [
  "<!-- automation-unblock-pull-request -->",
  `<!-- automation-unblock-pull-request:v1 status=${HOLD_LABEL} round=1 sha=${HELD_SHA.slice(0, 12)} -->`,
].join("\n");

const PASS = {
  pipelineOutcome: "pass",
  codeVerdict: "pass",
  securityVerdict: "pass",
  mergeRiskHold: false,
};
const HOLD = { ...PASS, pipelineOutcome: "hold", mergeRiskHold: true, shouldSetFailed: true };
const FAIL = {
  ...PASS,
  pipelineOutcome: "fail",
  codeVerdict: "changes-requested",
  shouldSetFailed: true,
};

function createPullRequest() {
  const pr = {
    state: "open",
    base: { ref: "main" },
    head: { sha: HELD_SHA },
    user: LANES_BOT,
    labels: [],
    assignees: [],
  };
  const events = [];
  const comments = [];
  const warnings = [];
  const failures = [];
  const outputs = {};
  let lastId = 40_908_349_928;
  const nextId = () => {
    lastId += 1;
    return lastId;
  };
  const hasLabel = (name) => pr.labels.some((label) => label.name === name);
  const recordEvent = (event, actor, name) =>
    events.push({
      id: nextId(),
      event,
      actor,
      label: { name },
      created_at: "2026-12-27T16:00:00Z",
    });
  const addLabel = (actor, name) => {
    if (hasLabel(name)) return;
    pr.labels.push({ name });
    recordEvent("labeled", actor, name);
  };
  const removeLabel = (actor, name) => {
    pr.labels = pr.labels.filter((label) => label.name !== name);
    recordEvent("unlabeled", actor, name);
  };
  const addComment = (user, body) => comments.push({ id: nextId(), user, body });
  const api = {
    pulls: { get: async () => ({ data: structuredClone(pr) }) },
    issues: {
      addLabels: async ({ labels }) => {
        for (const name of labels) addLabel(LANES_BOT, name);
      },
      addAssignees: async () => ({ data: { assignees: [LISTED_PERSON] } }),
      removeLabel: async ({ name }) => removeLabel(LANES_BOT, name),
      listEvents: async () => ({ data: structuredClone(events) }),
      listComments: async () => ({ data: structuredClone(comments) }),
      createComment: async ({ body }) => addComment(LANES_BOT, body),
      updateComment: async ({ comment_id: id, body }) => {
        comments.find((comment) => comment.id === id).body = body;
      },
    },
  };
  return {
    pr,
    events,
    comments,
    warnings,
    failures,
    outputs,
    api,
    hasLabel,
    addLabel,
    removeLabel,
    addComment,
  };
}

async function review(pull, headSha, reduced, { liveSha = headSha, whilePublishing } = {}) {
  const { publishPrVerdict } = await import(
    pathToFileURL(path.join(__dirname, "automation-pr-review-ops.mjs")).href
  );
  const commentFile = path.join(makeTemporaryDirectory("release-own-hold-"), "verdict.md");
  fs.writeFileSync(
    commentFile,
    [
      "<!-- automation-review-pull-request -->",
      `<!-- automation-review-pull-request:v1 sha=${headSha} outcome=${reduced.pipelineOutcome} -->`,
      `### Review\n\nA finding that names ${HOLD_LABEL}.`,
    ].join("\n"),
  );
  pull.pr.head.sha = liveSha;
  const { updateComment } = pull.api.issues;
  pull.api.issues.updateComment = async (params) => {
    await updateComment(params);
    whilePublishing?.();
  };
  await publishPrVerdict({
    github: { rest: pull.api },
    context: {
      repo: { owner: "acme", repo: "demo" },
      payload: { pull_request: { base: { ref: "main" } } },
    },
    core: {
      setOutput: (name, value) => {
        pull.outputs[name] = value;
      },
      exportVariable: () => {},
      setFailed: (message) => pull.failures.push(message),
      info: () => {},
      warning: (message) => pull.warnings.push(message),
    },
    env: {
      PR_NUMBER: "42",
      HEAD_SHA: headSha,
      CTX_RESULT: "success",
      COMMENT_OUT: commentFile,
      STANDARDS_DIR,
      REDUCED_JSON: JSON.stringify(reduced),
    },
  });
}

const refuseLabel = (pull) => {
  pull.api.issues.addLabels = async () => {
    throw new Error("HTTP 403");
  };
};

test("a hold whose label is on the pull request ends green", async () => {
  const pull = createPullRequest();
  await review(pull, HELD_SHA, HOLD);
  assert.equal(pull.hasLabel(HOLD_LABEL), true);
  assert.equal(pull.outputs["pipeline-outcome"], "hold");
  assert.deepEqual(pull.failures, []);
});

test("a hold whose label could not be written fails the run and still posts its verdict", async () => {
  const pull = createPullRequest();
  refuseLabel(pull);
  await review(pull, HELD_SHA, HOLD);
  assert.equal(pull.failures.length, 1);
  assert.match(pull.failures[0], /needs-human.*HTTP 403.*Fix:/u);
  assert.equal(pull.outputs["pipeline-outcome"], "hold");
  assert.equal(pull.comments.length, 1);
  assert.match(pull.comments[0].body, /outcome=hold/u);
});

test("a hold that adds no label stays red, because nothing else blocks the merge", async () => {
  const pull = createPullRequest();
  await review(pull, HELD_SHA, { ...HOLD, mergeRiskHold: false, holdReasons: ["spec held"] });
  assert.equal(pull.hasLabel(HOLD_LABEL), false);
  assert.match(pull.failures.join(), /stopped \(hold\): spec held/u);
});

test("a failed review stays red, also when it applied the hold label", async () => {
  for (const reduced of [
    { ...FAIL, failureReasons: ["code failed"] },
    { ...FAIL, mergeRiskHold: true, failureReasons: ["code failed"] },
  ]) {
    const pull = createPullRequest();
    await review(pull, HELD_SHA, reduced);
    assert.match(pull.failures.join(), /stopped \(fail\): code failed/u);
  }
});

test("applyReviewHold throws when it cannot write the label", async () => {
  const { applyReviewHold } = await import("./automation-pr-review-holds.mjs");
  const target = { repo: { owner: "acme", repo: "demo" }, core: {}, prNum: 42, headSha: HELD_SHA };
  const pull = createPullRequest();
  refuseLabel(pull);
  await assert.rejects(applyReviewHold({ ...target, github: { rest: pull.api } }), /HTTP 403/u);
  await assert.rejects(applyReviewHold({ ...target, github: {} }), /needs-human/u);
});

test("a newer commit that passes releases the hold that the review added", async () => {
  const pull = createPullRequest();
  await review(pull, HELD_SHA, HOLD);
  assert.equal(pull.hasLabel(HOLD_LABEL), true);
  await review(pull, NEXT_SHA, PASS);
  assert.equal(pull.hasLabel(HOLD_LABEL), false);
  assert.deepEqual(pull.warnings, []);
});

test("the review still knows its hold after more holds and failures", async () => {
  const pull = createPullRequest();
  await review(pull, HELD_SHA, HOLD);
  await review(pull, NEXT_SHA, HOLD);
  await review(pull, LATER_SHA, FAIL);
  assert.equal(pull.hasLabel(HOLD_LABEL), true);
  await review(pull, FIXED_SHA, PASS);
  assert.equal(pull.hasLabel(HOLD_LABEL), false);
  assert.equal(pull.comments.length, 1);
});

test("a second pass of the held commit keeps the hold until a newer commit passes", async () => {
  const pull = createPullRequest();
  await review(pull, HELD_SHA, HOLD);
  await review(pull, NEXT_SHA, HOLD);
  await review(pull, NEXT_SHA, PASS);
  assert.equal(pull.hasLabel(HOLD_LABEL), true);
  await review(pull, LATER_SHA, PASS);
  assert.equal(pull.hasLabel(HOLD_LABEL), false);
});

test("an owner release that passes on the held commit releases the hold that the review added", async () => {
  const pull = createPullRequest();
  await review(pull, HELD_SHA, HOLD);
  await review(pull, HELD_SHA, { ...PASS, ownerReleased: true });
  assert.equal(pull.hasLabel(HOLD_LABEL), false);
});

test("a hold that the review adds again after a release is its own again", async () => {
  const pull = createPullRequest();
  await review(pull, HELD_SHA, HOLD);
  await review(pull, NEXT_SHA, PASS);
  await review(pull, LATER_SHA, HOLD);
  assert.equal(pull.hasLabel(HOLD_LABEL), true);
  await review(pull, FIXED_SHA, PASS);
  assert.equal(pull.hasLabel(HOLD_LABEL), false);
});

async function flagOutsideActor(pull) {
  const { MARKER } = await import(
    pathToFileURL(path.join(__dirname, "../actions/label-outside-actor/flag.mjs")).href
  );
  pull.addComment(ACTIONS_BOT, `${MARKER} actor=12345 -->\nAn outside account acted here.`);
  pull.addLabel(ACTIONS_BOT, OUTSIDE_ACTOR_LABEL);
  pull.addLabel(ACTIONS_BOT, HOLD_LABEL);
}

const heldByReview = async (pull) => review(pull, HELD_SHA, HOLD);

const OTHER_ORIGINS = [
  [
    "a person before the review held",
    async (pull) => {
      pull.addLabel(PERSON, HOLD_LABEL);
      await heldByReview(pull);
    },
  ],
  [
    "a person again after the review held",
    async (pull) => {
      await heldByReview(pull);
      pull.removeLabel(PERSON, HOLD_LABEL);
      pull.addLabel(PERSON, HOLD_LABEL);
    },
  ],
  [
    "a person between two holds of the review",
    async (pull) => {
      await heldByReview(pull);
      pull.removeLabel(PERSON, HOLD_LABEL);
      pull.addLabel(PERSON, HOLD_LABEL);
      await review(pull, LATER_SHA, HOLD);
    },
  ],
  [
    "another lane with the same bot login before the review held",
    async (pull) => {
      pull.addLabel(LANES_BOT, HOLD_LABEL);
      await heldByReview(pull);
    },
  ],
  [
    "another lane with the same bot login after a person lifted the review's hold",
    async (pull) => {
      await heldByReview(pull);
      pull.removeLabel(PERSON, HOLD_LABEL);
      pull.addLabel(LANES_BOT, HOLD_LABEL);
    },
  ],
  [
    "the unblock lane while the review's label is still on",
    async (pull) => {
      await heldByReview(pull);
      pull.addComment(LANES_BOT, NEEDS_HUMAN_ESCALATION);
      pull.addLabel(LANES_BOT, HOLD_LABEL);
    },
  ],
  [
    "the unblock lane between the review's read and its label",
    async (pull) => {
      const { addLabels } = pull.api.issues;
      pull.api.issues.addLabels = async (params) => {
        pull.addComment(LANES_BOT, NEEDS_HUMAN_ESCALATION);
        pull.addLabel(LANES_BOT, HOLD_LABEL);
        await addLabels(params);
      };
      await heldByReview(pull);
    },
  ],
  [
    "the outside-actor labeler while the review's label is still on",
    async (pull) => {
      await heldByReview(pull);
      pull.addLabel(ACTIONS_BOT, OUTSIDE_ACTOR_LABEL);
      pull.addLabel(ACTIONS_BOT, HOLD_LABEL);
    },
  ],
  [
    "the outside-actor labeler after a person took off only its own label",
    async (pull) => {
      await heldByReview(pull);
      await flagOutsideActor(pull);
      pull.removeLabel(PERSON, OUTSIDE_ACTOR_LABEL);
    },
  ],
  [
    "another lane, although another bot comment carries a record",
    async (pull) => {
      pull.addLabel(LANES_BOT, HOLD_LABEL);
      pull.addComment(
        ACTIONS_BOT,
        `coverage report\n<!-- automation-review-hold -->\n<!-- automation-review-hold:v1 sha=${HELD_SHA} label_event=${pull.events[0].id} -->`,
      );
    },
  ],
  [
    "a lane without a record, although a person posted one",
    async (pull) => {
      pull.addLabel(LANES_BOT, HOLD_LABEL);
      pull.addComment(
        PERSON,
        `<!-- automation-review-hold -->\n<!-- automation-review-hold:v1 sha=${HELD_SHA} label_event=${pull.events[0].id} -->`,
      );
    },
  ],
];

for (const [origin, arrange] of OTHER_ORIGINS) {
  test(`a passing review keeps needs-human from ${origin}`, async () => {
    const pull = createPullRequest();
    await arrange(pull);
    await review(pull, NEXT_SHA, { ...PASS, ownerReleased: true });
    assert.equal(pull.hasLabel(HOLD_LABEL), true);
    await review(pull, NEXT_SHA, PASS);
    assert.equal(pull.hasLabel(HOLD_LABEL), true);
  });
}

test("the hold stays when the pull request changes while the verdict is published", async () => {
  const changes = [
    (pull) => {
      pull.pr.head.sha = LATER_SHA;
    },
    (pull) => {
      pull.addLabel(ACTIONS_BOT, OUTSIDE_ACTOR_LABEL);
      pull.addLabel(ACTIONS_BOT, HOLD_LABEL);
    },
    (pull) => pull.addComment(LANES_BOT, NEEDS_HUMAN_ESCALATION),
  ];
  for (const change of changes) {
    const pull = createPullRequest();
    await heldByReview(pull);
    await review(pull, NEXT_SHA, PASS, { whilePublishing: () => change(pull) });
    assert.equal(pull.hasLabel(HOLD_LABEL), true);
  }
});

test("the hold stays when the label events cannot be read, at the hold or at the pass", async () => {
  const unreadable = async () => {
    throw new Error("HTTP 502");
  };
  for (const failing of [HELD_SHA, NEXT_SHA]) {
    const pull = createPullRequest();
    const { listEvents } = pull.api.issues;
    for (const [sha, reduced] of [
      [HELD_SHA, HOLD],
      [NEXT_SHA, PASS],
    ]) {
      pull.api.issues.listEvents = sha === failing ? unreadable : listEvents;
      await review(pull, sha, reduced);
    }
    assert.equal(pull.hasLabel(HOLD_LABEL), true, failing);
    assert.equal(pull.warnings.length, 1, failing);
  }
});

test("the hold stays unless both reviews and the risk check passed on the live head", async () => {
  const { mergeRiskHold, ...withoutRiskCheck } = PASS;
  assert.equal(mergeRiskHold, false);
  const cases = [
    ["code review skipped", { ...PASS, codeVerdict: "skip" }],
    ["security review skipped", { ...PASS, securityVerdict: "skip" }],
    ["no risk decision", withoutRiskCheck],
    ["a hold for another reason", { ...PASS, pipelineOutcome: "hold", shouldSetFailed: true }],
    ["a head that moved on", PASS, { liveSha: LATER_SHA }],
  ];
  for (const [name, reduced, options] of cases) {
    const pull = createPullRequest();
    await heldByReview(pull);
    await review(pull, NEXT_SHA, reduced, options);
    assert.equal(pull.hasLabel(HOLD_LABEL), true, name);
  }
});
