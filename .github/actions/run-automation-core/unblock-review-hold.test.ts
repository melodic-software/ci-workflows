import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";

import { isReviewVerdictCheck } from "#automation-core";

import { executeCommandAsync } from "./cli.ts";

const ROOT = path.resolve(import.meta.dirname, "../../..");
const HEAD = "a".repeat(40);
const OTHER = "b".repeat(40);
const load = createRequire(import.meta.url);
const { makeTemporaryDirectory } = load(
  path.join(ROOT, ".github/scripts/temporary-directories.cjs"),
);
const { collectUnblockContext } = load(
  path.join(ROOT, ".github/actions/collect-unblock-context/collect.cjs"),
);
const VERDICT_JOB = "Review Pull Request / Publish Pipeline Verdict";
const REVIEW_LEGS = ["Review Code", "Review Security", "Verify Spec"].map(
  (job) => `Review Pull Request / ${job} / Run Fallback (01, partition-01, context) / Run Agent`,
);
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
  readonly reviews?: readonly object[];
  readonly enabled?: boolean;
  readonly fork?: boolean;
}

async function unblock({
  comments,
  failing = [VERDICT_JOB],
  labels = [],
  threads = [],
  reviews = [],
  enabled = true,
  fork = false,
}: Setup) {
  const tmp: string = makeTemporaryDirectory("unblock-hold-");
  const payloadFile = path.join(tmp, "eval.json");
  const repository = { nameWithOwner: "acme/demo" };
  const listComments = {};
  const listReviews = {};
  const core = { setOutput: () => {}, info: () => {}, warning: () => {} };
  const context = { repo: { owner: "acme", repo: "demo" } };
  const github = {
    graphql: async () => ({
      repository: {
        pullRequest: {
          state: "OPEN",
          isDraft: false,
          isCrossRepository: fork,
          headRefOid: HEAD,
          headRefName: "fix/x",
          baseRefName: "main",
          headRepository: repository,
          baseRepository: repository,
          labels: { nodes: labels.map((name) => ({ name })) },
          reviewThreads: { nodes: threads },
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
    env: { PR_NUMBER: "7", UNBLOCK_ENABLED: String(enabled), EVAL_PAYLOAD_FILE: payloadFile },
  });
  const { outputs } = await executeCommandAsync({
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
    reason: outputs["unblock-reason"] ?? "",
    round: outputs["unblock-round"],
    prompt: outputs["unblock-prompt"] ?? "",
    posts: staged["should-post"],
    label: staged["needs-human-label"],
    escalationLabel: staged["escalation-label"],
    status: staged["unblock-status"],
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
    assert.equal(result.label, "false");
  });
}

test("a hold after earlier rounds keeps their count and adds no label", async () => {
  const result = await unblock({
    comments: [roundComment(OTHER, 3), await verdictComment("hold")],
  });
  assert.equal(result.starts, false);
  assert.equal(result.round, "3");
  assert.equal(result.posts, "false");
  assert.equal(result.label, "false");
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
    assert.equal(result.label, "false");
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
  for (const job of ["Approve Merge", "Record Approval"]) {
    const result = await unblock({
      comments: [await verdictComment("hold")],
      failing: [`Report Review Status / ${job}`],
    });
    assert.equal(result.starts, false, job);
  }
});

test("the review's jobs have the names that the lane looks for", () => {
  const { parseWorkflow } = load(path.join(ROOT, ".github/scripts/workflow-yaml.cjs"));
  const { jobs } = parseWorkflow(
    readFileSync(path.join(ROOT, ".github/workflows/review-pull-request.yml"), "utf8"),
  );
  const names: Record<string, boolean> = {};
  for (const job of Object.values<{ name: string; uses?: string }>(jobs)) {
    const check = job.uses ? `${job.name} / Run Agent` : job.name;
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
  const answers = Object.values<{ name: string }>(report.jobs).filter(({ name }) =>
    isReviewVerdictCheck(`Report Review Status / ${name}`),
  );
  assert.deepEqual(
    answers.map(({ name }) => name),
    ["Approve Merge", "Record Approval"],
  );
});

test("isReviewVerdictCheck matches verdict checks linearly without backtracking", () => {
  const cases: readonly [string, boolean][] = [
    ["Publish Pipeline Verdict", true],
    ["Review Pull Request / Publish Pipeline Verdict", true],
    ["CI Status", true],
    ["PR Require Checks / CI Status", true],
    ["Review Code / Run Agent", true],
    ["Review Pull Request / Review Code / Run Agent", true],
    ["Review Pull Request / Review Security / Run Fallback", true],
    ["Review Pull Request / Verify Spec / Run Agent", true],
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
