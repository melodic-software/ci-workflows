import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";

import { isReviewVerdictCheck } from "#automation-core";
import { REVIEW_CALLER_PATH } from "#automation-core/code-hosting";

import { executeCommandAsync } from "./cli.ts";

const ROOT = path.resolve(import.meta.dirname, "../../..");
const HEAD = "a".repeat(40);
const OTHER = "b".repeat(40);
const RUN_ID = 77;
const REVIEW_ID = "3000000001";
const load = createRequire(import.meta.url);
const { makeTemporaryDirectory } = load(
  path.join(ROOT, ".github/scripts/temporary-directories.cjs"),
);
const { collectUnblockContext } = load(
  path.join(ROOT, ".github/actions/collect-unblock-context/collect.cjs"),
);
const { LISTED_PERSON, STANDARDS_DIR } = load(
  path.join(ROOT, ".github/scripts/trusted-list-fixture.cjs"),
);
const { parseWorkflow } = load(path.join(ROOT, ".github/scripts/workflow-yaml.cjs"));
const VERDICT_JOB = "Review Pull Request / Publish Pipeline Verdict";
const REVIEW_LEGS = ["Review Code", "Review Security", "Verify Spec"].map(
  (job) => `Review Pull Request / ${job} / Run Fallback (01, partition-01, context) / Agent`,
);
const REPORT_CALLERS = ["Report Review Status", "Review Status"];
const BOT = { login: "github-actions[bot]", type: "Bot" };

async function verdictComment(outcome: string, sha = HEAD, user = BOT) {
  const outputFile = path.join(makeTemporaryDirectory("unblock-hold-comment-"), "comment.md");
  await executeCommandAsync({
    command: "render-verdict-comment",
    workspaceDir: ROOT,
    payload: { outcome, sha, heading: "Review", outputFile },
  });
  return { user, body: readFileSync(outputFile, "utf8") };
}

interface Setup {
  readonly comments: readonly object[];
  readonly failing?: readonly string[];
  readonly labels?: readonly string[];
  readonly threads?: readonly object[];
  readonly threadsGoOn?: boolean;
  readonly reviews?: readonly object[];
  readonly enabled?: boolean;
  readonly fork?: boolean;
  readonly draft?: boolean;
  readonly sync?: boolean;
  readonly pushedAt?: string;
  readonly staleBaseSync?: string;
  readonly failedRun?: FailedRun;
  readonly reviewedSha?: string;
}

interface FailedRun {
  readonly approvals: readonly object[];
  readonly path?: string;
  readonly headSha?: string;
  readonly passesRunId?: boolean;
}

async function unblock({
  comments,
  failing = [VERDICT_JOB],
  labels = [],
  threads = [],
  threadsGoOn = false,
  reviews = [],
  enabled = true,
  fork = false,
  draft = false,
  sync = false,
  pushedAt = "",
  staleBaseSync = "",
  failedRun,
  reviewedSha,
}: Setup) {
  const tmp: string = makeTemporaryDirectory("unblock-hold-");
  const payloadFile = path.join(tmp, "eval.json");
  const repository = { nameWithOwner: "acme/demo" };
  const listComments = {};
  const listReviews = {};
  const core = { setOutput: () => {}, info: () => {}, warning: () => {} };
  const context = {
    repo: { owner: "acme", repo: "demo" },
    payload: failedRun && {
      workflow_run: { id: RUN_ID, path: failedRun.path ?? REVIEW_CALLER_PATH },
    },
  };
  const github = {
    request: async (route: string) => {
      assert.equal(route, `GET /repos/acme/demo/actions/runs/${RUN_ID}/approvals`);
      return { data: failedRun?.approvals };
    },
    graphql: async () => ({
      repository: {
        pullRequest: {
          state: "OPEN",
          isDraft: draft,
          isCrossRepository: fork,
          headRefOid: HEAD,
          headRefName: sync ? "chore/standards-sync" : "fix/x",
          author: { __typename: "Bot", login: sync ? "melodic-standards-sync" : "dev" },
          commits: {
            nodes: [{ commit: { oid: HEAD, committedDate: pushedAt, author: { name: "dev" } } }],
          },
          baseRefName: "main",
          headRepository: repository,
          baseRepository: repository,
          labels: { nodes: labels.map((name) => ({ name })) },
          reviewThreads: {
            pageInfo: { hasNextPage: threadsGoOn, endCursor: null },
            nodes: threads,
          },
        },
      },
    }),
    paginate: async (route: object) =>
      route === listComments ? comments : route === listReviews ? reviews : [],
    rest: {
      issues: { listComments },
      pulls: { listReviews },
      checks: {
        listForRef: async () => ({
          data: {
            check_runs: failing.map((name) => ({
              name,
              conclusion: "failure",
              output: { summary: `${name} failed` },
            })),
          },
        }),
      },
    },
  };
  await collectUnblockContext({
    github,
    context,
    core,
    env: {
      PR_NUMBER: "7",
      UNBLOCK_ENABLED: String(enabled),
      EVAL_PAYLOAD_FILE: payloadFile,
      STANDARDS_DIR,
      ...(failedRun && {
        ...(failedRun.passesRunId === false ? {} : { FAILED_RUN_ID: String(RUN_ID) }),
        STALE_BASE_SYNC: staleBaseSync,
        FAILED_HEAD_SHA: failedRun.headSha ?? HEAD,
        TRIGGER_EVENT: "workflow_run",
      }),
      ...(reviewedSha && {
        SUBMITTED_REVIEW_ID: REVIEW_ID,
        STALE_BASE_SYNC: staleBaseSync,
        FAILED_HEAD_SHA: reviewedSha,
        TRIGGER_EVENT: "pull_request_review",
      }),
    },
  });
  const { outputs, summaryMarkdown } = await executeCommandAsync({
    command: "evaluate-unblock",
    workspaceDir: ROOT,
    payloadFile,
  });
  const { stageUnblockPublish } = await import(
    String(path.join(ROOT, ".github/scripts/automation-unblock-ops.mjs"))
  );
  const staged: Record<string, string> = {};
  await stageUnblockPublish({
    github,
    context,
    core: {
      ...core,
      setOutput: (name: string, value: string) => {
        staged[name] = value;
      },
    },
    env: {
      PR_NUMBER: "7",
      ELIGIBLE: outputs["unblock-eligible"],
      EVAL_STATUS: outputs["unblock-status"],
      SHOULD_ESCALATE: outputs["unblock-should-escalate"],
      ROUND: outputs["unblock-round"],
      REASON: outputs["unblock-reason"],
      MARKER: outputs["unblock-marker"],
      COMMENT_PAYLOAD: path.join(tmp, "comment.json"),
      SUMMARY_PAYLOAD: path.join(tmp, "summary.json"),
    },
  });
  const agentContext = JSON.parse(readFileSync(payloadFile, "utf8"));
  return {
    starts: outputs["unblock-eligible"] === "true",
    mergesBase: outputs["stale-base-should-merge"],
    reason: outputs["unblock-reason"] ?? "",
    round: outputs["unblock-round"],
    mode: outputs["unblock-target-mode"],
    prompt: outputs["unblock-prompt"] ?? "",
    marker: outputs["unblock-marker"] ?? "",
    summary: summaryMarkdown,
    payloadFile,
    posts: staged["should-post"],
    escalationLabel: staged["escalation-label"],
    status: staged["unblock-status"],
    submittedReview: agentContext.submittedReview,
    work: [agentContext.comments, agentContext.reviewFindings, agentContext.unresolvedThreads],
    checks: agentContext.failingChecks.map((check: { name: string }) => check.name),
  };
}

const THREAD = {
  id: "T1",
  isResolved: false,
  path: "a.ts",
  comments: {
    nodes: [
      {
        author: { __typename: "User", login: "owner" },
        authorAssociation: "OWNER",
        body: "rename it",
      },
    ],
  },
};

const REVIEW = {
  user: { id: 9, login: "owner", type: "User" },
  author_association: "OWNER",
  state: "CHANGES_REQUESTED",
  body: "split it",
};

const roundComment = (sha: string, attempt: number) => ({
  user: BOT,
  body: `<!-- automation-unblock-pull-request -->\n<!-- automation-unblock-pull-request:v1 sha=${sha} attempt=${attempt} -->`,
});

for (const [name, setup] of [
  ["alone", {}],
  ["with the aggregate check", { failing: [VERDICT_JOB, "CI Status"] }],
  ["with failed review legs", { failing: [...REVIEW_LEGS, VERDICT_JOB] }],
  ["with an open thread", { threads: [THREAD] }],
  ["with a human hold label", { labels: ["needs-human"] }],
] as const) {
  test(`a review hold ${name} starts no round, posts nothing and adds no label`, async () => {
    const result = await unblock({ comments: [await verdictComment("hold")], ...setup });
    assert.equal(result.starts, false);
    assert.match(result.reason, /^Pull request review is on hold/u);
    assert.equal(result.status, "skipped");
    assert.equal(result.round, "0");
    assert.equal(result.posts, "false");
    assert.equal(result.escalationLabel, "");
  });
}

test("a hold after earlier rounds keeps their count and adds no label", async () => {
  const result = await unblock({
    comments: [roundComment(OTHER, 3), await verdictComment("hold")],
  });
  assert.equal(result.starts, false);
  assert.equal(result.round, "3");
  assert.equal(result.posts, "false");
  assert.equal(result.escalationLabel, "");
});

test("the agent is told when review threads were left unread", async () => {
  for (const threadsGoOn of [true, false]) {
    const comments = [await verdictComment("pass")];
    const result = await unblock({ comments, failing: [], threads: [THREAD], threadsGoOn });
    assert.equal(result.starts, true);
    assert.match(result.prompt, /rename it/u);
    assert.equal(result.prompt.includes("Not all review threads"), threadsGoOn);
  }
});

test("an open thread without a hold still starts a round", async () => {
  const result = await unblock({
    comments: [await verdictComment("pass")],
    failing: [],
    threads: [THREAD],
  });
  assert.equal(result.starts, true);
});

test("another failing check still starts a round, for that check only", async () => {
  const result = await unblock({
    comments: [await verdictComment("hold")],
    failing: [...REVIEW_LEGS, VERDICT_JOB, "Test Contracts", "CI Status"],
    threads: [THREAD],
    reviews: [REVIEW],
  });
  assert.equal(result.starts, true);
  assert.equal(result.round, "1");
  assert.deepEqual(result.checks, ["Test Contracts"]);
  assert.match(result.prompt, /Test Contracts/u);
  assert.doesNotMatch(result.prompt, /Publish Pipeline Verdict|CI Status|rename it/u);
  assert.deepEqual(result.work, [[], [], []]);
});

test("without a hold the agent still gets the open review work", async () => {
  const result = await unblock({
    comments: [await verdictComment("fail")],
    threads: [THREAD],
    reviews: [REVIEW],
  });
  assert.match(result.prompt, /rename it/u);
  assert.deepEqual(
    result.work.map((items) => items.length),
    [1, 1, 1],
  );
});

for (const [name, setup, status, escalationLabel] of [
  ["a disabled lane", { enabled: false }, "skipped", ""],
  ["a fork", { fork: true }, "skipped-fork", ""],
  ["an attempted head", { comments: [roundComment(HEAD, 1)] }, "already-attempted-head", ""],
  [
    "a used-up round limit",
    { comments: [roundComment(OTHER, 3)] },
    "escalate-max-rounds",
    "needs-session",
  ],
  ["a human hold label", { labels: ["needs-human"] }, "skipped", ""],
] as const) {
  test(`another failing check during a hold keeps the rule for ${name}`, async () => {
    const { comments = [], ...rest } = { comments: [] as readonly object[], ...setup };
    const result = await unblock({
      failing: [VERDICT_JOB, "Test Contracts"],
      comments: [...comments, await verdictComment("hold")],
      ...rest,
    });
    assert.equal(result.starts, false);
    assert.equal(result.status, status);
    assert.equal(result.escalationLabel, escalationLabel);
  });
}

test("the lane reads the verdict comment that the review updates", async () => {
  const comments = [
    { ...(await verdictComment("fail", OTHER)), id: 1 },
    { ...(await verdictComment("pass", OTHER)), id: 2 },
  ];
  const commentFile = path.join(makeTemporaryDirectory("unblock-hold-publish-"), "comment.md");
  writeFileSync(commentFile, (await verdictComment("hold")).body, "utf8");
  const { publishPrVerdict } = await import(
    String(path.join(ROOT, ".github/scripts/automation-pr-review-ops.mjs"))
  );
  await publishPrVerdict({
    github: {
      paginate: async () => comments,
      rest: {
        issues: {
          listComments: {},
          updateComment: async (update: { comment_id: number; body: string }) =>
            comments
              .filter((comment) => comment.id === update.comment_id)
              .forEach((comment) => {
                comment.body = update.body;
              }),
        },
      },
    },
    context: { repo: { owner: "acme", repo: "demo" }, payload: {} },
    core: {
      exportVariable: () => {},
      setOutput: () => {},
      info: () => {},
      warning: () => {},
      setFailed: () => {},
    },
    env: {
      REDUCED_JSON: JSON.stringify({
        pipelineOutcome: "hold",
        holdReasons: ["hold"],
        failureReasons: [],
      }),
      CTX_RESULT: "success",
      PR_NUMBER: "7",
      COMMENT_OUT: commentFile,
      HEAD_SHA: HEAD,
    },
  });
  assert.match((await unblock({ comments })).reason, /is on hold/u);
});

test("only our workflow's newest verdict on this head counts as a hold", async () => {
  const hold = await verdictComment("hold");
  const cases: readonly [string, readonly object[], boolean][] = [
    ["no verdict", [], true],
    ["failed verdict", [await verdictComment("fail")], true],
    ["hold on another head", [await verdictComment("hold", OTHER)], true],
    ["newer verdict", [hold, await verdictComment("fail")], true],
    ["newer hold", [await verdictComment("fail"), hold], false],
    ["a review that waits for quota", [await verdictComment("waiting")], false],
    ["lanes bot", [{ ...hold, user: { ...BOT, login: "melodic-automation-lanes[bot]" } }], false],
    [
      "person named like the lanes bot",
      [{ ...hold, user: { type: "User", login: "melodic-automation-lanes[bot]" } }],
      true,
    ],
    ["person", [{ ...hold, user: { login: "someone", type: "User" } }], true],
    ["account named like the bot", [{ ...hold, user: { ...BOT, type: "User" } }], true],
    ["another bot", [{ ...hold, user: { ...BOT, login: "other[bot]" } }], true],
  ];
  for (const [name, comments, starts] of cases) {
    const result = await unblock({ comments });
    assert.equal(result.starts, starts, name);
    assert.deepEqual(result.checks, starts ? [VERDICT_JOB] : [], name);
  }
});

test("a check whose name only resembles the verdict's still starts a round", async () => {
  for (const name of [
    "CI Status Report",
    "My Publish Pipeline Verdict",
    "Publish Pipeline Verdict Lint",
    "Review Code",
    "My Review Code / Run",
  ]) {
    const result = await unblock({
      comments: [await verdictComment("hold")],
      failing: [VERDICT_JOB, name],
    });
    assert.equal(result.starts, true, name);
  }
});

test("a rejected approval starts no round, because a person decided", async () => {
  for (const caller of REPORT_CALLERS) {
    for (const job of ["Approve Merge", "Record Approval"]) {
      const check = `${caller} / ${job}`;
      const result = await unblock({ comments: [await verdictComment("hold")], failing: [check] });
      assert.equal(result.starts, false, check);
    }
  }
});

const callerJobs = parseWorkflow(readFileSync(path.join(ROOT, REVIEW_CALLER_PATH), "utf8")).jobs;
const [, APPROVAL_ENVIRONMENT = ""] =
  /"approval-environment":"([^"]+)"/u.exec(
    callerJobs["review-pull-request"].with["options-json"],
  ) ?? [];
const COMMENT = `Use the "old" name, \`it's\` shorter.\r\n\n\${{ github.token }} $(id) @owner — <!-- x -->\n`;
const answer = (state: string, comment: string, more: object = {}) => ({
  state,
  comment,
  user: { id: LISTED_PERSON.databaseId },
  environments: [{ name: APPROVAL_ENVIRONMENT }],
  ...more,
});
const rejected = answer("rejected", COMMENT);
const assertControlStarts = async () =>
  assert.equal((await unblockRejected([rejected])).starts, true, "control");

async function unblockRejected(approvals: readonly object[], setup: Partial<Setup> = {}) {
  return unblock({
    failing: ["Report Review Status / Approve Merge"],
    failedRun: { approvals },
    ...setup,
    comments: [...(setup.comments ?? []), await verdictComment("hold")],
  });
}

test("a rejection with a comment starts a round, and the agent gets the comment unchanged", async () => {
  const result = await unblockRejected([rejected], { threads: [THREAD] });
  assert.equal(result.starts, true);
  assert.equal(result.round, "1");
  assert.deepEqual(result.checks, []);

  const contextDir = makeTemporaryDirectory("unblock-rejection-");
  const { stageWorkflowPayload } = await import(
    String(path.join(ROOT, ".github/scripts/stage-workflow-payload.mjs"))
  );
  stageWorkflowPayload("unblock-stage-context", {
    CONTEXT_DIR: contextDir,
    EVAL_PAYLOAD_FILE: result.payloadFile,
    UNBLOCK_PROMPT: result.prompt,
    GITHUB_OUTPUT: path.join(contextDir, "output"),
    STANDARDS_DIR,
    PR_NUMBER: "7",
    RUN_ATTEMPT: "1",
  });
  const staged = JSON.parse(readFileSync(path.join(contextDir, "context.json"), "utf8"));
  assert.equal(staged.rejectionComment, COMMENT);
  assert.equal(staged.unresolvedThreads.length, 1);
  assert.equal(staged.comments.length, 1);
  const prompt = readFileSync(path.join(contextDir, "unblock-context.md"), "utf8");
  assert.ok(prompt.includes(COMMENT));
  assert.match(prompt, /## Decision of a maintainer\n.+ are advisory\./u);
});

test("a rejection with a comment starts a round soon after a push, because a person asks", async () => {
  const result = await unblockRejected([rejected], { pushedAt: new Date().toISOString() });
  assert.equal(result.starts, true);
});

test("the name of the approval environment may differ in case, as GitHub allows", async () => {
  const environments = [{ name: APPROVAL_ENVIRONMENT.toUpperCase() }];
  const result = await unblockRejected([answer("rejected", COMMENT, { environments })]);
  assert.equal(result.starts, true);
});

test("a rejection without a comment starts no round and says what to do", async () => {
  for (const comment of ["", " \n"]) {
    const result = await unblockRejected([answer("rejected", comment)]);
    assert.equal(result.starts, false);
    assert.equal(result.posts, "false");
    assert.ok(
      result.summary.includes(
        "The merge was rejected without a comment. Push a change, or reject with a comment to start a repair.",
      ),
    );
  }
});

for (const [name, approvals] of [
  ["an untrusted account", [answer("rejected", COMMENT, { user: { id: 999 } })]],
  ["a trusted bot", [answer("rejected", COMMENT, { user: { id: 337595936 } })]],
  ["a deleted account", [answer("rejected", COMMENT, { user: null })]],
  [
    "an untrusted account next to a trusted one",
    [rejected, answer("rejected", "", { user: null })],
  ],
  [
    "another environment",
    [answer("rejected", COMMENT, { environments: [{ name: "production" }] })],
  ],
  ["an approval", [answer("approved", COMMENT)]],
  ["an approval after a rejection", [rejected, answer("approved", "")]],
] as const) {
  test(`the comment of ${name} starts no round`, async () => {
    await assertControlStarts();
    const result = await unblockRejected(approvals);
    assert.equal(result.starts, false);
    assert.match(result.reason, /is on hold/u);
  });
}

test("the answers of a run that is no review are not read", async () => {
  await assertControlStarts();
  const failedRun = { approvals: [rejected], path: ".github/workflows/pr-require-checks.yml" };
  assert.equal((await unblockRejected([], { failedRun })).starts, false);
});

test("a rejected run gets one round, and the next rejected run on the commit gets its own", async () => {
  const { marker } = await unblockRejected([rejected]);
  const again = await unblockRejected([rejected], { comments: [{ user: BOT, body: marker }] });
  assert.equal(again.starts, false);
  assert.equal(again.status, "already-attempted-head");
  const otherRun = marker.replace(`:${RUN_ID} `, ":78 ");
  assert.notEqual(otherRun, marker);
  const next = await unblockRejected([rejected], { comments: [{ user: BOT, body: otherRun }] });
  assert.equal(next.starts, true);
  assert.equal(next.round, "2");
});

test("the round counts for the rejected run, also when the caller does not pass its id", async () => {
  const { marker } = await unblockRejected([rejected]);
  const withoutId = await unblockRejected([rejected], {
    failedRun: { approvals: [rejected], passesRunId: false },
  });
  assert.equal(withoutId.marker, marker);
});

test("a rejection is handled before a merge of the base, which would lose it", async () => {
  const withoutRejection = await unblock({
    comments: [],
    threads: [THREAD],
    staleBaseSync: "merge",
    failedRun: { approvals: [] },
  });
  assert.equal(withoutRejection.mergesBase, "true", "control");
  const result = await unblockRejected([rejected], { staleBaseSync: "merge" });
  assert.equal(result.mergesBase, "false");
  assert.equal(result.starts, true);
});

test("a rejection does not count for a newer commit", async () => {
  await assertControlStarts();
  const failedRun = { approvals: [rejected], headSha: OTHER };
  const result = await unblockRejected([], { failedRun });
  assert.equal(result.starts, false);
  assert.match(result.reason, /no longer the head/u);
});

for (const [name, setup, status] of [
  ["a fork", { fork: true }, "skipped-fork"],
  ["a draft", { draft: true }, "skipped"],
  ["a sync", { sync: true }, "skipped"],
  ["the label needs-human", { labels: ["needs-human"] }, "skipped"],
  ["a used-up round limit", { comments: [roundComment(OTHER, 3)] }, "escalate-max-rounds"],
] as const) {
  test(`a rejection with a comment keeps the limit for ${name}`, async () => {
    await assertControlStarts();
    const result = await unblockRejected([rejected], setup);
    assert.equal(result.starts, false);
    assert.equal(result.status, status);
  });
}

const openedBy = (reviewId: string, id: string, body: string, more: object = {}) => ({
  id,
  isResolved: false,
  path: "a.ts",
  line: 4,
  comments: {
    nodes: [
      {
        author: { __typename: "User", login: "writer", databaseId: 99 },
        authorAssociation: "COLLABORATOR",
        body,
        pullRequestReview: { fullDatabaseId: reviewId },
      },
    ],
  },
  ...more,
});
const ORDERED_THREAD = openedBy(REVIEW_ID, "T-ordered", "split this function");

async function unblockReviewed(setup: Partial<Setup> = {}) {
  return unblock({
    failing: [],
    threads: [ORDERED_THREAD],
    reviews: [{ id: Number(REVIEW_ID), state: "COMMENTED", body: "", user: { id: 99 } }],
    reviewedSha: HEAD,
    ...setup,
    comments: [...(setup.comments ?? []), await verdictComment("hold")],
  });
}
const assertReviewStarts = async () =>
  assert.equal((await unblockReviewed()).starts, true, "control");

test("a submitted review starts a round on a pull request that waits for approval, and the agent gets its comments", async () => {
  const result = await unblockReviewed({
    threads: [
      THREAD,
      ORDERED_THREAD,
      openedBy("3000000002", "T-earlier", "from an earlier review"),
      openedBy(REVIEW_ID, "T-closed", "closed since", { isResolved: true }),
    ],
    reviews: [{ id: Number(REVIEW_ID), state: "CHANGES_REQUESTED", body: "Two things." }],
  });
  assert.equal(result.starts, true);
  assert.equal(result.mode, "resolve-review");
  assert.deepEqual(result.submittedReview, {
    id: REVIEW_ID,
    body: "Two things.",
    threads: [{ id: "T-ordered", path: "a.ts", line: 4, body: "split this function" }],
  });
  const [, order = ""] = result.prompt.split("## Review of a maintainer\n");
  const [review] = order.split("\n\n## ");
  assert.match(
    review ?? "",
    /Two things\.\n\n### Thread T-ordered \(a\.ts:4\)\nsplit this function$/u,
  );
  assert.doesNotMatch(review ?? "", /rename it|from an earlier review|closed since/u);
});

test("a submitted review starts a round soon after a push, because a person asks", async () => {
  const result = await unblockReviewed({ pushedAt: new Date().toISOString() });
  assert.equal(result.starts, true);
});

test("a submitted review gets one round, and the next review on the commit gets its own until the limit", async () => {
  const first = await unblockReviewed();
  assert.equal(first.round, "1");
  assert.ok(first.marker.includes(`sha=${HEAD}:review:${REVIEW_ID} attempt=1`), first.marker);
  const again = await unblockReviewed({ comments: [{ user: BOT, body: first.marker }] });
  assert.equal(again.starts, false);
  assert.equal(again.status, "already-attempted-head");

  const earlier = first.marker.replace(REVIEW_ID, "3000000002");
  const second = await unblockReviewed({ comments: [{ user: BOT, body: earlier }] });
  assert.equal(second.starts, true);
  assert.equal(second.round, "2");
  const used = second.marker.replaceAll(REVIEW_ID, "3000000003");
  const third = await unblockReviewed({ comments: [{ user: BOT, body: used }] });
  assert.equal(third.starts, false);
  assert.equal(third.status, "escalate-max-rounds");
});

test("an earlier review stays recorded after a second review completes a round on the same commit", async () => {
  const first = await unblockReviewed();
  assert.equal(first.starts, true);
  assert.equal(first.round, "1");

  const secondReviewId = "3000000002";
  const earlier = first.marker.replace(REVIEW_ID, secondReviewId);
  const second = await unblockReviewed({ comments: [{ user: BOT, body: earlier }] });
  assert.equal(second.starts, true);
  assert.equal(second.round, "2");
  assert.ok(
    second.marker.includes(`keys=${HEAD}:review:${secondReviewId},${HEAD}:review:${REVIEW_ID}`),
    second.marker,
  );

  const afterOtherReview = second.marker.replace(
    `sha=${HEAD}:review:${REVIEW_ID}`,
    `sha=${HEAD}:review:${secondReviewId}`,
  );
  const replayFirst = await unblockReviewed({ comments: [{ user: BOT, body: afterOtherReview }] });
  assert.equal(replayFirst.starts, false);
  assert.equal(replayFirst.status, "already-attempted-head");
});

test("a submitted review is handled before a merge of the base, which would lose it", async () => {
  const result = await unblockReviewed({ staleBaseSync: "merge" });
  assert.equal(result.starts, true);
  assert.equal(result.mergesBase, "false");
});

test("a submitted review does not count for a newer commit", async () => {
  await assertReviewStarts();
  const result = await unblockReviewed({ reviewedSha: OTHER });
  assert.equal(result.starts, false);
  assert.match(result.reason, /review was submitted for a commit that is no longer the head/u);
});

for (const [name, setup, status, escalationLabel] of [
  ["a fork", { fork: true }, "skipped-fork", ""],
  ["a draft", { draft: true }, "skipped", ""],
  ["the label needs-human", { labels: ["needs-human"] }, "skipped", ""],
  ["the label do-not-merge", { labels: ["do-not-merge"] }, "skipped", ""],
  [
    "a used-up round limit",
    { comments: [roundComment(OTHER, 3)] },
    "escalate-max-rounds",
    "needs-session",
  ],
] as const) {
  test(`a submitted review keeps the limit for ${name}`, async () => {
    await assertReviewStarts();
    const result = await unblockReviewed(setup);
    assert.equal(result.starts, false);
    assert.equal(result.status, status);
    assert.equal(result.escalationLabel, escalationLabel);
  });
}

test("the review's jobs have the names that the lane looks for", () => {
  const { jobs } = parseWorkflow(
    readFileSync(path.join(ROOT, ".github/workflows/review-pull-request.yml"), "utf8"),
  );
  const names: Record<string, boolean> = {};
  for (const job of Object.values<{ name: string; uses?: string }>(jobs)) {
    const check = job.uses ? `${job.name} / Primary / Agent` : job.name;
    names[job.name] = isReviewVerdictCheck(`Review Pull Request / ${check}`);
  }
  assert.deepEqual(names, {
    "Resolve PR Context": false,
    "Review Code": true,
    "Review Security": true,
    "Verify Spec": true,
    "Assess Merge Risk": true,
    "Publish Pipeline Verdict": true,
    "Collect Harness Problems": false,
    "Report Harness Problem": false,
    "Merge Pull Request": false,
  });

  const report = parseWorkflow(
    readFileSync(path.join(ROOT, ".github/workflows/pr-review-report-status.yml"), "utf8"),
  );
  const reportJobs = Object.values<{ name: string }>(report.jobs).map(({ name }) => name);
  assert.ok(reportJobs.includes("Report"));
  for (const caller of REPORT_CALLERS) {
    const answers = [...reportJobs, "Report Review Status"].filter((name) =>
      isReviewVerdictCheck(`${caller} / ${name}`),
    );
    assert.deepEqual(answers, ["Approve Merge", "Record Approval"], caller);
  }
});

test("isReviewVerdictCheck matches verdict checks linearly without backtracking", () => {
  const cases: readonly [string, boolean][] = [
    ["Publish Pipeline Verdict", true],
    ["Review Pull Request / Publish Pipeline Verdict", true],
    ["CI Status", true],
    ["PR Require Checks / CI Status", true],
    ["Review Code / Primary / Agent", true],
    ["Review Pull Request / Review Code / Primary / Agent", true],
    ["Review Pull Request / Review Code / Run Primary / Run Agent", true],
    ["Review Pull Request / Review Security / Run Fallback", true],
    ["Review Pull Request / Verify Spec / Primary / Agent", true],
    ["a / Review Code / x / Review Code / ", true],
    ["a / Review Code / \n / Review Code / Run", true],
    ["CI Status Report", false],
    ["My Publish Pipeline Verdict", false],
    ["Publish Pipeline Verdict Lint", false],
    ["Review Code", false],
    ["Review Code / ", false],
    ["a / Review Code / ", false],
    ["My Review Code / Run", false],
    ["Review Code / Run\nTrailing", false],
    ["Test Contracts", false],
    ["", false],
  ];
  for (const [name, expected] of cases) {
    assert.equal(isReviewVerdictCheck(name), expected, JSON.stringify(name));
  }

  const repeated = " / Review Code / ".repeat(10_000);
  const startedAt = performance.now();
  assert.equal(isReviewVerdictCheck(repeated), true);
  assert.equal(isReviewVerdictCheck(`${repeated}\n`), false);
  const elapsedMs = performance.now() - startedAt;
  assert.ok(elapsedMs < 200, `expected linear match under 200ms, got ${elapsedMs.toFixed(1)}ms`);
});
