"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");

const { FIRST_PARTY_WORKFLOW_REFS } = require("#automation-core/code-hosting");
const { reviewStatus } = require("../_review-verdict/review-status-fixture.mjs");
const { reviewActions, reviewRun, stage } = require("./review-run-fixtures.cjs");

const HEAD = "a".repeat(40);
const OTHER = "c".repeat(40);
const PULL = { repository: "melodic-software/target", prNumber: 7, headSha: HEAD };

async function prove({ statuses = [], ...scenario } = {}) {
  const { proveReview } = await import("./prove-review.mjs");
  const calls = [];
  const refusal = await proveReview({
    github: {
      rest: { actions: reviewActions(PULL, scenario) },
      request: async (route) => {
        assert.equal(
          route,
          `GET /repos/${PULL.repository}/commits/${HEAD}/statuses?per_page=100&page=1`,
        );
        if (statuses instanceof Error) throw statuses;
        return { data: statuses };
      },
      paginate: async (method, params) => {
        calls.push(params);
        return (await method(params)).data;
      },
    },
    repo: { owner: "melodic-software", repo: "target" },
    pr: {
      number: PULL.prNumber,
      created_at: "2026-12-20T00:00:00Z",
      head: { sha: HEAD },
      base: { ref: "main" },
    },
  });
  return { refusal, calls };
}

test("Dependabot accepts the promoted review workflow only from the shared repository", async () => {
  const review = async (owner) => {
    const { tag } = FIRST_PARTY_WORKFLOW_REFS;
    const path = `${owner}/ci-workflows/.github/workflows/review-pull-request.yml@${tag}`;
    const run = { referenced_workflows: [{ path, ref: `refs/tags/${tag}` }] };
    return (await prove({ run })).refusal;
  };
  assert.equal(await review("melodic-software"), "");
  assert.match(await review("someone"), /^no review run/u);
});

test("a finished review that Dependabot started on main proves the update", async () => {
  const { refusal, calls } = await prove();
  assert.equal(refusal, "");
  assert.equal(calls[0].actor, "dependabot[bot]");
  assert.equal(calls[0].event, "workflow_run");
});

for (const [label, run] of [
  ["of another event", { event: "workflow_dispatch" }],
  ["of a pull request", { event: "pull_request" }],
  ["of another workflow", { path: ".github/workflows/on-pull-request-unblock.yml" }],
  ["of another branch", { head_branch: "dependabot/npm_and_yarn/a" }],
  ["of a fork", { head_repository: { full_name: "someone/target" } }],
  ["of another commit", { display_title: `Dependabot review ${OTHER}` }],
  ["that another account caused", { actor: { id: 1, login: "dependabot[bot]" } }],
  [
    "that the lanes App caused",
    { actor: { id: 337595936, login: "melodic-automation-lanes[bot]" } },
  ],
  ["that failed", { conclusion: "failure" }],
  ["that still runs", { status: "in_progress", conclusion: null }],
  ["without the shared review workflow", { referenced_workflows: [] }],
  [
    "with the shared review workflow of another branch",
    {
      referenced_workflows: [
        { path: "melodic-software/ci-workflows/.github/workflows/review-pull-request.yml@feature" },
      ],
    },
  ],
]) {
  test(`a run ${label} proves nothing`, async () => {
    assert.match((await prove({ run })).refusal, /^no review run/u);
  });
}

for (const [label, scenario, reason] of [
  ["has no review file", { artifact: { name: "other" } }, /^no review run/u],
  [
    "finished green on hold",
    { artifact: { name: `automation-review-nonpass-state-${PULL.prNumber}-900-1` } },
    /^no review run/u,
  ],
  ["has an expired review file", { artifact: { expired: true } }, /^no review run/u],
  ["names another pull request", { file: { pr_number: 8 } }, /names pr_number /u],
  ["names another repository", { file: { repository: "x/y" } }, /names repository /u],
  ["names another run", { file: { run_id: 1 } }, /names run_id /u],
  ["names another attempt", { file: { run_attempt: 2 } }, /names run_attempt /u],
  ["names another commit", { file: { head_sha: OTHER } }, /names head_sha /u],
  ["names another base", { file: { base_ref: "release" } }, /names base_ref /u],
]) {
  test(`a review that ${label} is refused`, async () => {
    assert.match((await prove(scenario)).refusal, reason);
  });
}

for (const name of ["code_review", "security_review"]) {
  for (const [label, overrides, reason] of [
    ["was skipped", { verdict: "skip" }, /verdict is 'skip'/u],
    ["is missing", { verdict: undefined }, /verdict is 'missing'/u],
    ["has findings", { findings_count: 1 }, /has findings/u],
    ["ran out of quota", { provenance: "degraded-deterministic" }, /not from a reviewer/u],
    ["was switched off", { provenance: "automation-off-deterministic" }, /not from a reviewer/u],
    ["was reused", { provenance: "carried-forward:0123456789ab" }, /not from a reviewer/u],
    [
      "came from Codex, which gives no count",
      { provenance: "codex-fallback" },
      /not from a reviewer/u,
    ],
    ["covers no part", { partitions: [] }, /not from a reviewer/u],
    [
      "has a part without a reviewer",
      { partitions: [{ provenance: "primary" }, { provenance: "degraded-deterministic" }] },
      /not from a reviewer/u,
    ],
  ]) {
    test(`a pass whose ${name} ${label} is refused`, async () => {
      assert.match((await prove({ file: { [name]: stage(overrides) } })).refusal, reason);
    });
  }
}

test("only a pass as the newest result of the commit proves the update", async () => {
  const passed = reviewStatus("Review outcome: pass (code and security reviewed)");
  const label = reviewStatus("Waits for a person: label needs-human");
  assert.equal((await prove({ statuses: [label, passed] })).refusal, "");
  for (const [text, outcome] of [
    ["Review outcome: fail", "fail"],
    ["Waits for a person: see the review", "hold"],
    ["NOT reviewed: AI review is down.", "waiting"],
  ]) {
    const { refusal } = await prove({ statuses: [reviewStatus(text), passed] });
    assert.equal(refusal, `the newest review of this commit ended as ${outcome}`);
  }
  const statuses = Object.assign(new Error("no"), { status: 403 });
  assert.equal((await prove({ statuses })).refusal, "its review status cannot be read");
});

test("a later run that reviewed nothing does not hide the review", async () => {
  const runs = [reviewRun(PULL, { id: 901 }), reviewRun(PULL)];
  assert.equal((await prove({ runs })).refusal, "");
});

test("reviews that the token may not read prove nothing, and an outage is an error", async () => {
  for (const status of [403, 404]) {
    const error = Object.assign(new Error("no"), { status });
    assert.equal((await prove({ error })).refusal, "its review runs cannot be read");
  }
  await assert.rejects(
    prove({ error: Object.assign(new Error("down"), { status: 502 }) }),
    /down/u,
  );
});
