import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { resolveReport } from "./resolve.mjs";

const REPO = "acme/app";
const NUMBER = 9;
const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);
const MAIN = "c".repeat(40);
const OWNER = { id: 501, login: "maintainer", type: "User" };
const SECOND = { id: 502, login: "second", type: "User" };
const STRANGER = { id: 999, login: "stranger", type: "User" };
const APP = { id: 504, login: "melodic-automation-lanes[bot]", type: "Bot" };

const WAITS = "Waits for an approving review";
const WAITS_THEN_MERGES = "Waits for an approving review, then merges";
const APPROVED = "Approving review submitted";
const CHANGES = "Changes requested in a review";

const at = (minute) => `2027-01-02T10:${String(minute).padStart(2, "0")}:00Z`;
const status = (state, description, { run = 77, minute = 5, creator = APP } = {}) => ({
  context: "Pull Request Review",
  state,
  description,
  creator,
  created_at: at(minute),
  target_url: `https://github.com/${REPO}/actions/runs/${run}`,
});
const held = status("pending", WAITS_THEN_MERGES);
const review = (state, more = {}) => ({
  id: 31,
  state,
  body: "",
  commit_id: HEAD,
  submitted_at: at(10),
  user: OWNER,
  ...more,
});
const run = (id, minute, more = {}) => ({
  id,
  display_title: `PR review ${HEAD}`,
  head_sha: MAIN,
  status: "completed",
  created_at: at(minute),
  run_started_at: at(minute),
  jobs: [{ name: "Review Pull Request / Publish Pipeline Verdict", conclusion: "success" }],
  ...more,
});
const answerRun = (id, minute) =>
  run(id, minute, { jobs: [{ name: "Review Pull Request", conclusion: "skipped" }] });
const REVIEW_RUN = run(77, 0);

async function report({
  author = APP,
  head = HEAD,
  labels = [],
  statuses = [held],
  reviews = [],
  runs = [REVIEW_RUN],
  firstSeen = at(0),
  ...params
} = {}) {
  const pull = {
    number: NUMBER,
    state: "open",
    user: author,
    labels: labels.map((name) => ({ name })),
    head: { sha: head, ref: "feat/x", repo: { full_name: REPO } },
    base: { ref: "main", repo: { default_branch: "main" } },
  };
  const routes = [
    [/\/commits\/\w+\/pulls\?/u, () => [pull]],
    [/\/commits\/\w+\/statuses\?/u, () => statuses],
    [/\/pulls\/9\/reviews\?/u, () => reviews],
    [/\/pulls\/9$/u, () => pull],
    [/\/commits\/\w+\/check-suites\?/u, () => ({ check_suites: [{ created_at: firstSeen }] })],
    [
      /\/workflows\/on-pull-request-review\.yml\/runs\?created=([^&]+)/u,
      (created) => {
        const since = decodeURIComponent(created).slice(2);
        return { workflow_runs: runs.filter(({ created_at }) => created_at >= since) };
      },
    ],
    [/\/actions\/runs\/(\d+)\/jobs\?/u, (id) => runs.find((one) => one.id === Number(id))],
    [/\/actions\/runs\/(\d+)$/u, (id) => runs.find((one) => one.id === Number(id))],
  ];
  const read = [];
  const request = async (route) => {
    read.push(route);
    for (const [pattern, answer] of routes) {
      const match = pattern.exec(route);
      if (match) return { json: async () => answer(match[1]) };
    }
    throw new Error(`unexpected read of ${route}`);
  };
  const decided = await resolveReport({
    request,
    graphql: async () => assert.fail("no GraphQL read is needed"),
    repository: REPO,
    headSha: HEAD,
    reviewOutcome: "",
    noReview: "",
    approvalEnvironment: "",
    approvingReview: false,
    mergeAfterApproval: false,
    isReviewEvent: false,
    needsApproval: true,
    approvalAnswer: null,
    trustedPeople: new Set([OWNER.id, SECOND.id]),
    mergeGroup: null,
    statusWriterId: APP.id,
    standardsDir: "",
    hasPassedReview: () => false,
    ...params,
  });
  assert.ok(!read.some((route) => route.includes("/environments/")), "no environment is read");
  return decided;
}

const afterReview = (reviews, scenario = {}) =>
  report({ isReviewEvent: true, reviews: [reviews].flat(), ...scenario });
const endsInHold = (scenario = {}) =>
  report({ reviewOutcome: "hold", approvingReview: true, statuses: [], ...scenario });
const found = (state, description, more = {}) => ({
  prNumber: NUMBER,
  sha: HEAD,
  state,
  description,
  ...more,
});
const success = (startsMerge = true) => found("success", APPROVED, { startsMerge });
const failure = (changesRequested) => found("failure", CHANGES, { changesRequested });

describe("a hold of a pull request by an app", () => {
  test("waits for an approving review and asks no environment", async () => {
    assert.deepEqual(
      await endsInHold({ mergeAfterApproval: true }),
      found("pending", held.description),
    );
    assert.deepEqual(
      await endsInHold({ approvalEnvironment: "merge-approval" }),
      found("pending", WAITS),
    );
  });

  test("does not wait for an approving review under the label needs-human", async () => {
    const decided = await endsInHold({ labels: ["needs-human"], reviews: [review("APPROVED")] });
    assert.deepEqual(decided, found("pending", "Waits for a person: see the review"));
  });

  test("is released at once by an approval that GitHub moved to the new head commit", async () => {
    const moved = [review("APPROVED", { submitted_at: at(1) })];
    const decided = await endsInHold({ reviews: moved, mergeAfterApproval: true });
    assert.deepEqual(decided, success());
    const stale = [review("APPROVED", { commit_id: OLD })];
    assert.equal((await endsInHold({ reviews: stale })).state, "pending");
  });

  test("stays rejected by a request for changes on the same commit", async () => {
    const reviews = [review("CHANGES_REQUESTED", { body: "rename it" })];
    assert.deepEqual(await endsInHold({ reviews }), failure(true));
  });

  for (const reviewOutcome of ["fail", "pass"]) {
    test(`does not read the reviews after the outcome ${reviewOutcome}`, async () => {
      const decided = await endsInHold({ reviewOutcome, reviews: [review("CHANGES_REQUESTED")] });
      assert.equal(decided.description, `Review outcome: ${reviewOutcome}`);
    });
  }
});

describe("an approving review", () => {
  const approval = review("APPROVED");

  test("releases the hold and starts the merge that the review allowed", async () => {
    assert.deepEqual(await afterReview(approval), success());
    const statuses = [status("pending", WAITS)];
    assert.deepEqual(await afterReview(approval, { statuses }), success(false));
  });

  test("releases the hold also when the run of the AI review is not finished", async () => {
    const runs = [{ ...REVIEW_RUN, status: "in_progress" }];
    assert.deepEqual(await afterReview(approval, { runs }), success());
  });

  const failed = status("failure", "Review outcome: fail", { run: 78, minute: 7 });
  const rerun = { ...REVIEW_RUN, run_started_at: at(8) };
  for (const [condition, reviews, scenario] of [
    ["the review only comments", review("COMMENTED")],
    ["the review is for an earlier commit", review("APPROVED", { commit_id: OLD })],
    ["the reviewer is not trusted", review("APPROVED", { user: STRANGER })],
    ["the reviewer is an app", review("APPROVED", { user: APP })],
    ["the same person dismissed it later", [approval, review("DISMISSED", { id: 32 })]],
    ["the AI review failed", approval, { statuses: [failed, held] }],
    [
      "the AI review offers no release",
      approval,
      { statuses: [status("pending", "Waits for a person: see the review")] },
    ],
    [
      "the AI review is down",
      approval,
      {
        statuses: [
          status("pending", "Waits for approval: security-sensitive change, NOT reviewed"),
          held,
        ],
      },
    ],
    ["no AI review left a status", approval, { statuses: [] }],
    ["somebody else wrote the status", approval, { statuses: [{ ...held, creator: STRANGER }] }],
    [
      "a later AI review is running",
      approval,
      { runs: [REVIEW_RUN, run(78, 7, { status: "in_progress" })] },
    ],
    [
      "a later AI review that was started by hand is running",
      approval,
      { runs: [REVIEW_RUN, run(78, 7, { status: "in_progress", display_title: "PR review 9" })] },
    ],
    ["a later AI review ended without a status", approval, { runs: [REVIEW_RUN, run(78, 7)] }],
    ["the AI review was started again in the same run", approval, { runs: [rerun] }],
    [
      "an earlier AI review that failed is started again",
      approval,
      {
        statuses: [status("pending", WAITS_THEN_MERGES, { run: 78, minute: 7 })],
        runs: [run(78, 6), { ...REVIEW_RUN, status: "in_progress", run_started_at: at(8) }],
      },
    ],
    ["the head commit moved", approval, { head: OLD }],
    ["the author is a person", approval, { author: OWNER }],
  ]) {
    test(`changes nothing when ${condition}`, async () => {
      assert.deepEqual(await afterReview(approval), success(), "control");
      assert.equal(await afterReview(reviews, scenario), null);
    });
  }

  test("counts although a later run reviewed another commit or nothing", async () => {
    const other = run(78, 7, { display_title: `PR review ${OLD}` });
    const runs = [REVIEW_RUN, other, answerRun(79, 8)];
    assert.deepEqual(await afterReview(approval, { runs }), success());
  });

  test("does not count when GitHub lists too many runs to find the newest AI review", async () => {
    const others = Array.from({ length: 99 }, (_, index) =>
      run(100 + index, 7, { display_title: `PR review ${OLD}` }),
    );
    assert.equal(await afterReview(approval, { runs: [REVIEW_RUN, ...others] }), null);
  });

  test("counts again after a later AI review that ended in a hold", async () => {
    const statuses = [status("pending", WAITS_THEN_MERGES, { run: 78, minute: 9 }), failed, held];
    const runs = [REVIEW_RUN, run(78, 7)];
    assert.deepEqual(await afterReview(approval, { statuses, runs }), success());
  });

  test("is not recorded twice, so that it starts one merge", async () => {
    const statuses = [status("success", APPROVED, { run: 79, minute: 11 }), held];
    assert.equal(await afterReview([approval, review("COMMENTED")], { statuses }), null);
  });

  test("does not release the label needs-human", async () => {
    const decided = await afterReview(approval, { labels: ["needs-human"] });
    assert.deepEqual(decided, found("pending", "Waits for a person: label needs-human"));
  });
});

describe("a request for changes", () => {
  const changes = review("CHANGES_REQUESTED", { body: "rename it" });

  test("sets the status to failure and says whether it has a text", async () => {
    assert.deepEqual(await afterReview(changes), failure(true));
    for (const body of ["", " \n", null]) {
      assert.deepEqual(await afterReview({ ...changes, body }), failure(false));
    }
  });

  test("comes before the approval by another person", async () => {
    const other = review("APPROVED", { user: SECOND });
    assert.deepEqual(await afterReview([changes, other]), failure(true));
    assert.deepEqual(await afterReview([other, changes]), failure(true));
  });

  for (const [name, more] of [
    ["by somebody else", { user: STRANGER }],
    ["for an earlier commit", { commit_id: OLD }],
  ]) {
    test(`${name} changes nothing`, async () => {
      assert.equal(await afterReview({ ...changes, ...more }), null);
    });
  }

  const requested = status("failure", CHANGES, { run: 79, minute: 11 });
  test("is recorded once, and a newer one again", async () => {
    const statuses = [requested, held];
    assert.equal(await afterReview([changes, review("COMMENTED")], { statuses }), null);
    const newer = { ...changes, id: 32, submitted_at: at(12) };
    assert.deepEqual(await afterReview([changes, newer], { statuses }), failure(true));
  });

  test("gives way to a later approval by the same person", async () => {
    const statuses = [requested, held];
    const runs = [REVIEW_RUN, answerRun(79, 10)];
    const decided = await afterReview([changes, review("APPROVED")], { statuses, runs });
    assert.deepEqual(decided, success());
  });

  test("gives the result of the AI review back after it was dismissed", async () => {
    const dismissed = { ...changes, state: "DISMISSED" };
    const runs = [REVIEW_RUN, answerRun(79, 10)];
    for (const [state, description] of [
      ["pending", WAITS_THEN_MERGES],
      ["failure", "Review outcome: fail"],
      ["success", "Review outcome: pass"],
    ]) {
      const statuses = [requested, status(state, description)];
      assert.deepEqual(await afterReview(dismissed, { statuses, runs }), found(state, description));
    }
    const statuses = [requested, status("success", "Review outcome: pass")];
    const running = [...runs, run(80, 12, { status: "in_progress" })];
    assert.equal(await afterReview(dismissed, { statuses, runs: running }), null);
  });
});

describe("a dismissed approval", () => {
  const dismissed = review("DISMISSED");
  const approved = status("success", APPROVED, { run: 79, minute: 11 });

  test("sets the status back to pending while the commit is on hold", async () => {
    const statuses = [approved, held];
    assert.deepEqual(
      await afterReview(dismissed, { statuses }),
      found("pending", held.description),
    );
  });

  test("can be followed by a new approval", async () => {
    const again = status("pending", WAITS_THEN_MERGES, { run: 80, minute: 12 });
    const statuses = [again, approved, held];
    const runs = [REVIEW_RUN, answerRun(79, 10), answerRun(80, 12)];
    const reviews = [dismissed, review("APPROVED", { id: 32 })];
    assert.deepEqual(await afterReview(reviews, { statuses, runs }), success());
  });

  test("changes nothing when the status does not come from it", async () => {
    for (const newest of [status("success", "Review outcome: pass"), held]) {
      assert.equal(await afterReview(dismissed, { statuses: [newest] }), null);
    }
  });
});

test("an approval in the environment is not withdrawn by a review event", async () => {
  const statuses = [
    status("success", "Review outcome: approved", { minute: 9 }),
    status("pending", "Waits for approval"),
  ];
  assert.equal(await afterReview(review("COMMENTED"), { statuses }), null);
});
