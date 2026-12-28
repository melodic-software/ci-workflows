import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";

import { hasPassedReview } from "./passed-review.mjs";
import { resolveReviewTrigger } from "./resolve.mjs";

const { STANDARDS_DIR } = createRequire(import.meta.url)("../../scripts/trusted-list-fixture.cjs");

const REPO = "acme/app";
const REPO_ID = "77";
const [HEAD, BASE, OTHER] = ["a", "b", "c"].map((digit) => digit.repeat(40));
const NUMBER = 7;
const PASSED_ID = 100;
const HELD_ID = 150;
const OWN_ID = 200;
const MEMBER = { id: 501, login: "member" };
const SHARED = "melodic-software/ci-workflows/.github/workflows";

const PULL = {
  number: NUMBER,
  state: "open",
  draft: false,
  labels: [],
  user: MEMBER,
  author_association: "MEMBER",
  created_at: "2026-12-20T00:00:00Z",
  base: { ref: "main", sha: BASE, repo: { default_branch: "main" } },
  head: { sha: HEAD, ref: "feat/x", repo: { full_name: REPO, id: Number(REPO_ID) } },
};

const reviewRun = (overrides) => ({
  id: PASSED_ID,
  run_attempt: 1,
  path: ".github/workflows/on-pull-request-review.yml",
  event: "pull_request",
  head_sha: HEAD,
  head_branch: PULL.head.ref,
  head_repository: { full_name: REPO },
  pull_requests: [],
  status: "completed",
  conclusion: "success",
  check_suite_id: 300,
  referenced_workflows: [{ path: `${SHARED}/review-pull-request.yml@main` }],
  ...overrides,
});
const PASSED = reviewRun();
const OWN = reviewRun({ id: OWN_ID, status: "in_progress", conclusion: null });
const RUNNING = reviewRun({ id: HELD_ID, status: "in_progress", conclusion: null });
const CANCELLED = reviewRun({ id: HELD_ID, conclusion: "cancelled" });
const HELD = reviewRun({ id: HELD_ID, conclusion: "failure" });
const GREEN_HOLD = reviewRun({ id: HELD_ID });

const AFTER_CHECKS = reviewRun({
  event: "workflow_run",
  display_title: `PR review ${HEAD}`,
  head_sha: OTHER,
  head_branch: "main",
});

const stage = {
  verdict: "pass",
  provenance: "",
  findings_count: 0,
  partitions: [{ verdict: "pass", provenance: "primary" }],
};
const reviewFile = (overrides) => ({
  schema_version: 2,
  repository: REPO,
  pr_number: NUMBER,
  run_id: PASSED_ID,
  run_attempt: 1,
  base_ref: "main",
  base_sha: BASE,
  head_sha: HEAD,
  unseen_files: [],
  code_review: stage,
  security_review: stage,
  ...overrides,
});

function judge({
  runs = [PASSED, OWN],
  startedByChecks = [],
  file = reviewFile(),
  hasFile = true,
  heldJob = "cancelled",
  baseSha = BASE,
  failing,
} = {}) {
  const job = {
    id: 1,
    run_id: PASSED_ID,
    name: "Review Pull Request / Publish Pipeline Verdict",
    status: "completed",
    conclusion: "success",
  };
  const artifact = {
    id: 9,
    name: `automation-review-state-${NUMBER}-${PASSED_ID}-1`,
    workflow_run: { id: PASSED_ID },
  };
  const routes = [
    [`runs/${PASSED_ID}/jobs`, [{ jobs: [job] }]],
    [`runs/${HELD_ID}/jobs`, [{ jobs: [{ ...job, run_id: HELD_ID, conclusion: heldJob }] }]],
    [`runs/${PASSED_ID}/artifacts`, [{ artifacts: hasFile ? [artifact] : [] }]],
    [`runs/${HELD_ID}/artifacts`, [{ artifacts: [] }]],
    ["/runs?event=workflow_dispatch&", [{ workflow_runs: [] }]],
    ["/runs?event=workflow_run&", [{ workflow_runs: startedByChecks }]],
    [`/runs?head_sha=${HEAD}`, { workflow_runs: runs }],
  ];
  const unexpected = [];
  const gh = {
    rest(endpoint) {
      if (failing && endpoint.includes(failing)) throw new Error("HTTP 502");
      const route = routes.find(([part]) => endpoint.includes(part));
      if (!route) unexpected.push(endpoint);
      return route[1];
    },
    fetchArtifactFile: () => JSON.stringify(file),
    sleep() {},
  };
  const passed = hasPassedReview({
    env: { GITHUB_REPOSITORY: REPO, GITHUB_RUN_ID: String(OWN_ID), STANDARDS_DIR },
    pr: { ...PULL, base: { ...PULL.base, sha: baseSha } },
    gh,
  });
  assert.deepEqual(unexpected, []);
  return passed;
}

for (const [name, options, expected] of [
  ["the same commit passed against the same base commit", {}, true],
  [
    "it started after the checks of the same commit",
    { runs: [OWN], startedByChecks: [AFTER_CHECKS] },
    true,
  ],
  [
    "it started after the checks of another commit",
    { runs: [OWN], startedByChecks: [{ ...AFTER_CHECKS, display_title: `PR review ${OTHER}` }] },
    false,
  ],
  ["the base branch moved", { file: reviewFile({ base_sha: OTHER }) }, false],
  ["the review file has no base commit", { file: reviewFile({ base_sha: undefined }) }, false],
  [
    "neither side names a base commit",
    { file: reviewFile({ base_sha: null }), baseSha: null },
    false,
  ],
  ["the file is of another commit", { file: reviewFile({ head_sha: OTHER }) }, false],
  [
    "the security review did not pass",
    { file: reviewFile({ security_review: { ...stage, verdict: "hold" } }) },
    false,
  ],
  ["a newer run held the commit", { runs: [PASSED, HELD, OWN] }, false],
  [
    "a newer run held the commit and finished green",
    { runs: [PASSED, GREEN_HOLD, OWN], heldJob: "success" },
    false,
  ],
  ["a newer run is still reviewing the commit", { runs: [PASSED, RUNNING, OWN] }, false],
  ["a newer run was cancelled", { runs: [PASSED, CANCELLED, OWN] }, false],
  ["the review file is gone", { hasFile: false }, false],
  ["no earlier run reviewed the commit", { runs: [OWN] }, false],
  [
    "this run is a second attempt whose first result is unknown",
    { runs: [PASSED, { ...OWN, run_attempt: 2 }] },
    false,
  ],
  ["the runs cannot be read", { failing: "/runs?head_sha=" }, false],
  ["the artifacts cannot be read", { failing: "/artifacts" }, false],
]) {
  test(`an earlier review ${expected ? "counts" : "does not count"} when ${name}`, () => {
    assert.equal(judge(options), expected);
  });
}

const resolveEvent = (action, options) =>
  resolveReviewTrigger({
    eventName: "pull_request",
    repository: REPO,
    repositoryId: REPO_ID,
    payload: { action, label: { name: "needs-human" }, sender: MEMBER, pull_request: PULL },
    ...options,
  });
const unread = () => assert.fail("must not look for an earlier review");

test("removing a hold label starts a review only without proof of an earlier pass", async () => {
  const proven = await resolveEvent("unlabeled", { hasPassedReview: () => true });
  assert.deepEqual(proven, { proceed: false, reason: "already-reviewed" });
  const unproven = await resolveEvent("unlabeled", { hasPassedReview: () => false });
  assert.equal(unproven.proceed, true);
});

test("other events, and callers without actions:read, start a review as before", async () => {
  const pushed = await resolveEvent("synchronize", { hasPassedReview: unread });
  assert.equal(pushed.proceed, true);
  const options = { hasPassedReview: unread, allowWorkflowRun: false };
  assert.equal((await resolveEvent("unlabeled", options)).proceed, true);
});
