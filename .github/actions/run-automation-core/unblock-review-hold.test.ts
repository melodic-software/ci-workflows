import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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
  (job) =>
    `Review Pull Request / ${job} / Run Fallback (01, partition-01, context) / Run Agent`,
);
const BOT = { login: "github-actions[bot]", type: "Bot" };

async function verdictComment(outcome: string, sha = HEAD, user = BOT) {
  const outputFile = path.join(
    makeTemporaryDirectory("unblock-hold-comment-"),
    "comment.md",
  );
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
}

/** Collects, decides and stages the result, as `unblock-pull-request.yml` does. */
async function unblock({
  comments,
  failing = [VERDICT_JOB],
  labels = [],
  threads = [],
}: Setup) {
  const tmp: string = makeTemporaryDirectory("unblock-hold-");
  const payloadFile = path.join(tmp, "eval.json");
  const repository = { nameWithOwner: "acme/demo" };
  const listComments = {};
  const core = { setOutput: () => {}, info: () => {}, warning: () => {} };
  const context = { repo: { owner: "acme", repo: "demo" } };
  const github = {
    graphql: async () => ({
      repository: {
        pullRequest: {
          state: "OPEN",
          isDraft: false,
          isCrossRepository: false,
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
    paginate: async (route: object) => (route === listComments ? comments : []),
    rest: {
      issues: { listComments },
      pulls: { listReviews: {} },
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
      UNBLOCK_ENABLED: "true",
      EVAL_PAYLOAD_FILE: payloadFile,
    },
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
  return {
    starts: outputs["unblock-eligible"] === "true",
    reason: outputs["unblock-reason"] ?? "",
    round: outputs["unblock-round"],
    prompt: outputs["unblock-prompt"] ?? "",
    posts: staged["should-post"],
    label: staged["needs-human-label"],
    status: staged["unblock-status"],
    checks: JSON.parse(readFileSync(payloadFile, "utf8")).failingChecks.map(
      (check: { name: string }) => check.name,
    ),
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

for (const [name, setup] of [
  ["alone", {}],
  ["with the aggregate check", { failing: [VERDICT_JOB, "CI Status"] }],
  ["with failed review legs", { failing: [...REVIEW_LEGS, VERDICT_JOB] }],
  ["with an open thread", { threads: [THREAD] }],
  ["with a human hold label", { labels: ["needs-human"] }],
] as const) {
  test(`a review hold ${name} starts no round, posts nothing and adds no label`, async () => {
    const result = await unblock({
      comments: [await verdictComment("hold")],
      ...setup,
    });
    assert.equal(result.starts, false);
    assert.match(result.reason, /^Pull request review is on hold/u);
    assert.equal(result.status, "skipped");
    assert.equal(result.round, "0");
    assert.equal(result.posts, "false");
    assert.equal(result.label, "false");
  });
}

test("a hold after earlier rounds keeps their count and adds no label", async () => {
  const round = {
    user: BOT,
    body: `<!-- automation-unblock-pull-request -->\n<!-- automation-unblock-pull-request:v1 sha=${OTHER} attempt=3 -->`,
  };
  const result = await unblock({
    comments: [round, await verdictComment("hold")],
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
  });
  assert.equal(result.starts, true);
  assert.equal(result.round, "1");
  assert.deepEqual(result.checks, ["Test Contracts"]);
  assert.match(result.prompt, /Test Contracts/u);
  assert.doesNotMatch(result.prompt, /Publish Pipeline Verdict|CI Status/u);
});

test("only our bots' newest verdict on this head counts as a hold", async () => {
  const hold = await verdictComment("hold");
  const cases: readonly [string, readonly object[], boolean][] = [
    ["no verdict", [], true],
    ["failed verdict", [await verdictComment("fail")], true],
    ["hold on another head", [await verdictComment("hold", OTHER)], true],
    ["newer verdict", [hold, await verdictComment("fail")], true],
    ["newer hold", [await verdictComment("fail"), hold], false],
    [
      "lanes bot",
      [{ ...hold, user: { ...BOT, login: "melodic-automation-lanes[bot]" } }],
      false,
    ],
    ["person", [{ ...hold, user: { login: "someone", type: "User" } }], true],
    [
      "account named like the bot",
      [{ ...hold, user: { ...BOT, type: "User" } }],
      true,
    ],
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

test("the review's jobs have the names that the lane looks for", () => {
  const { parseWorkflow } = load(
    path.join(ROOT, ".github/scripts/workflow-yaml.cjs"),
  );
  const { jobs } = parseWorkflow(
    readFileSync(
      path.join(ROOT, ".github/workflows/review-pull-request.yml"),
      "utf8",
    ),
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
    "Publish Pipeline Verdict": true,
    "Merge Pull Request": false,
  });
});
