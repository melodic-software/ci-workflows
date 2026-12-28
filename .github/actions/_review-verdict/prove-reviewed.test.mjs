import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import { CI_WORKFLOWS_REPOSITORY, FIRST_PARTY_WORKFLOW_REFS } from "#automation-core/code-hosting";

import { matchesReferencedWorkflow } from "./pass-file.mjs";
import { proveReviewed } from "./verify-verdict.mjs";

const REPO = "acme/app";
const HEAD = "a".repeat(40);
const OTHER = "b".repeat(40);
const NUMBER = 7;
const RUN_ID = 100;
const HUMAN = { id: 501, type: "User" };
const BOT = { id: 502, type: "Bot" };
const VERDICT = "Review Pull Request / Publish Pipeline Verdict";
const TRIGGER = "Verify Trigger / Verify Trigger";
const DISPATCH_TRIGGER = "Resolve Review Trigger / Resolve Dispatch Review";
const SHARED = `${CI_WORKFLOWS_REPOSITORY}/.github/workflows`;
const { branch, tag } = FIRST_PARTY_WORKFLOW_REFS;
const review = `${SHARED}/review-pull-request.yml`;
const trigger = `${SHARED}/verify-trigger.yml`;

const directory = mkdtempSync(path.join(os.tmpdir(), "prove-reviewed-"));
const trustedActorsFile = path.join(directory, "trusted-actors.json");
writeFileSync(
  trustedActorsFile,
  JSON.stringify({
    actors: [
      { id: HUMAN.id, kind: "human" },
      { id: BOT.id, kind: "bot" },
    ],
  }),
);
after(() => rmSync(directory, { recursive: true, force: true }));

const RERUN_ID = 200;
const FULL = "d".repeat(12);
const reviewedBy = (...legs) => ({
  partitions: legs.map((provenance) => ({ verdict: "pass", provenance })),
});
const passed = {
  verdict: "pass",
  provenance: "",
  findings_count: 0,
  ...reviewedBy("primary", "fallback"),
};
const codex = {
  ...passed,
  provenance: "codex-fallback",
  ...reviewedBy("codex-fallback"),
};
const reviewFile = (overrides = {}) => ({
  schema_version: 2,
  repository: REPO,
  pr_number: NUMBER,
  run_id: RUN_ID,
  run_attempt: 1,
  base_ref: "main",
  head_sha: HEAD,
  unseen_files: [],
  code_review: passed,
  security_review: passed,
  ...overrides,
});
const reviewRun = (overrides = {}) => ({
  id: RUN_ID,
  run_attempt: 1,
  path: ".github/workflows/on-pull-request-review.yml",
  event: "pull_request",
  head_sha: HEAD,
  head_branch: "feat/x",
  head_repository: { full_name: REPO },
  pull_requests: [],
  status: "completed",
  conclusion: "success",
  check_suite_id: 200,
  referenced_workflows: [{ path: `${review}@${branch}` }, { path: `${trigger}@${branch}` }],
  actor: HUMAN,
  triggering_actor: HUMAN,
  ...overrides,
});
const handStarted = (overrides = {}) =>
  reviewRun({
    event: "workflow_dispatch",
    head_sha: OTHER,
    head_branch: "main",
    ...overrides,
  });
const DEPENDABOT = { id: 49699333, type: "Bot" };
const startedByDependabot = (overrides = {}) =>
  handStarted({
    event: "workflow_run",
    display_title: `Dependabot review ${HEAD}`,
    actor: DEPENDABOT,
    triggering_actor: DEPENDABOT,
    referenced_workflows: [{ path: `${review}@${branch}` }],
    ...overrides,
  });
const passingJob = (name, id = 1, runId = RUN_ID) => ({
  id,
  run_id: runId,
  name,
  status: "completed",
  conclusion: "success",
});

const OLDER_ID = 90;
const olderRanAgain = (overrides) => ({
  run: reviewRun({ run_started_at: "2026-12-22T10:00:00Z" }),
  olderRun: reviewRun({
    id: OLDER_ID,
    run_attempt: 2,
    run_started_at: "2026-12-22T12:00:00Z",
    ...overrides,
  }),
});

function prove({
  run = reviewRun(),
  file = reviewFile(),
  jobs = [passingJob(VERDICT), passingJob(TRIGGER, 2)],
  artifact = {},
  again,
  olderRun,
  pull = {},
  failing = "",
  isDependabot = false,
} = {}) {
  const endpoints = [];
  const own = {
    id: 9,
    name: `automation-review-state-${NUMBER}-${RUN_ID}-1`,
    workflow_run: { id: RUN_ID },
    ...artifact,
  };
  const rerun = again && handStarted({ id: RERUN_ID, ...again.run });
  const rerunArtifacts = (
    again?.artifacts ?? [`automation-review-state-${NUMBER}-${RERUN_ID}-1`]
  ).map((name) => ({ id: 19, name, workflow_run: { id: RERUN_ID } }));
  const runs = [run, rerun, olderRun].filter(Boolean);
  const ofEvent = (event) => runs.filter((one) => one.event === event);
  const ofPullRequest = runs.filter(
    (one) => !["workflow_dispatch", "workflow_run"].includes(one.event),
  );
  const routes = [
    [`runs/${RUN_ID}/jobs`, [{ jobs }]],
    [`runs/${RUN_ID}/artifacts`, [{ artifacts: [own] }]],
    [`runs/${OLDER_ID}/jobs`, [{ jobs: olderRun?.jobs ?? [] }]],
    [`runs/${OLDER_ID}/artifacts`, [{ artifacts: olderRun?.artifacts ?? [] }]],
    [
      `runs/${RERUN_ID}/jobs`,
      [
        {
          jobs: [passingJob(VERDICT, 11, RERUN_ID), passingJob(TRIGGER, 12, RERUN_ID)],
        },
      ],
    ],
    [`runs/${RERUN_ID}/artifacts`, [{ artifacts: rerunArtifacts }]],
    [
      "/runs?event=workflow_dispatch&branch=main&",
      [{ workflow_runs: ofEvent("workflow_dispatch") }],
    ],
    [
      `/runs?event=workflow_run${isDependabot ? "&actor=dependabot%5Bbot%5D" : ""}&branch=main&`,
      [{ workflow_runs: ofEvent("workflow_run") }],
    ],
    [`/runs?head_sha=${HEAD}`, { workflow_runs: ofPullRequest }],
  ];
  const read = (endpoint) => {
    endpoints.push(endpoint);
    if (failing && endpoint.includes(failing)) throw new Error("HTTP 502");
  };
  const files = {
    9: file,
    19: reviewFile({ run_id: RERUN_ID, ...again?.file }),
  };
  const gh = {
    rest(endpoint) {
      read(endpoint);
      const route = routes.find(([part]) => endpoint.includes(part));
      assert.ok(route, `unexpected read of ${endpoint}`);
      return route[1];
    },
    fetchArtifactFile: (repository, id, member) => {
      read(`artifact ${id}`);
      assert.deepEqual([repository, member], [REPO, "review-state.json"]);
      const text = files[id];
      return typeof text === "string" ? text : JSON.stringify(text);
    },
    sleep() {},
  };
  const reason = proveReviewed({
    gh,
    repository: REPO,
    pull: {
      number: NUMBER,
      headSha: HEAD,
      headRef: "feat/x",
      headRepo: REPO,
      createdAt: "2026-12-20T00:00:00Z",
      ...pull,
    },
    baseRef: "main",
    trustedActorsFile,
    isDependabot,
  });
  return { reason, endpoints };
}

const GREEN_HOLD_ARTIFACT = {
  name: `automation-review-nonpass-state-${NUMBER}-${RUN_ID}-1`,
};
const UNSEEN = [
  { filename: "src/a.ts", reason: "git treats it as binary" },
  { filename: "package-lock.json", reason: "generated and media files are left out" },
];
const SKIPPED = {
  filename: "captures/a/transcript.md",
  reason: "stages.diff-partitioning.skipPaths on the base branch leaves it out",
  skipped: true,
};
const docsOnly = {
  verdict: "skip",
  provenance: "",
  skip_reason: "docs-only-low-risk",
};

test("an explicit workflow option cannot authorize arbitrary tags or loosen a commit pin", () => {
  const matches = (option, path) =>
    matchesReferencedWorkflow({ referenced_workflows: [{ path }] }, option);
  const pinned = `${review}@${HEAD}`;
  assert.equal(matches(pinned, pinned), true);
  assert.equal(matches(pinned, `${review}@${tag}`), false);
  for (const path of [`${review}@evil`, `other/ci-workflows/.github/workflows/check.yml@${tag}`]) {
    assert.equal(matches(path, path), false);
  }
});

test("a hand-started review checks the shared review and trigger refs independently", () => {
  const reason = (first, second) =>
    prove({ run: handStarted({ referenced_workflows: [first, second] }) }).reason;
  const promoted = { path: `${review}@${tag}`, ref: `refs/tags/${tag}` };
  const verified = { path: `${trigger}@refs/tags/${tag}` };
  assert.equal(reason(promoted, verified), "");
  assert.equal(reason(promoted, { path: `${trigger}@${branch}` }), "");
  for (const path of [
    `${review}@v2`,
    `${review}@refs/heads/v1`,
    `${SHARED}/other.yml@${tag}`,
    `other/ci-workflows/.github/workflows/review-pull-request.yml@${tag}`,
    `${CI_WORKFLOWS_REPOSITORY}/.github/actions/review-pull-request.yml@${tag}`,
  ]) {
    assert.match(reason({ path }, verified), /no passing trusted review run/u, path);
  }
  assert.match(reason(promoted, { path: `${trigger}@bad-tag` }), /no passing trusted review run/u);
  assert.match(
    reason({ ...promoted, ref: "refs/heads/v1" }, verified),
    /no passing trusted review run/u,
  );
});

for (const [label, options] of [
  ["a review of the pull request event", {}],
  ["a Dependabot review", { run: reviewRun({ event: "pull_request_target" }) }],
  ["a hand-started review from main", { run: handStarted() }],
  [
    "a hand-started review using collapsed pr-review-resolve-trigger dispatch verification",
    {
      run: handStarted({
        referenced_workflows: [
          { path: `${SHARED}/review-pull-request.yml@main` },
          { path: `${SHARED}/pr-review-resolve-trigger.yml@main` },
        ],
      }),
      jobs: [passingJob(VERDICT), passingJob(DISPATCH_TRIGGER, 2)],
    },
  ],
  [
    "a security review that a docs-only change skipped",
    { file: reviewFile({ security_review: docsOnly }) },
  ],
  [
    "a review with a file that the base branch skips",
    { file: reviewFile({ unseen_files: [SKIPPED] }) },
  ],
  [
    "a review by Codex after a usage limit",
    {
      file: reviewFile({
        code_review: codex,
      }),
    },
  ],
  [
    "a passing review that a person started after a failed one",
    { run: reviewRun({ conclusion: "failure" }), again: {} },
  ],
  [
    "a passing review next to a running one of another pull request",
    {
      again: {
        run: { status: "in_progress", conclusion: null },
        artifacts: ["automation-pr-context-8-1"],
      },
    },
  ],
  [
    "a passing review next to a hand-started run that reviewed nothing",
    { again: { artifacts: [] } },
  ],
  ["a passing review before an older run that ran again without a verdict", olderRanAgain()],
  [
    "a passing review before a newer first-attempt run whose verdict job was cancelled before publishing",
    {
      run: reviewRun({ id: RUN_ID, run_started_at: "2026-12-22T10:00:00Z" }),
      olderRun: reviewRun({
        id: OLDER_ID,
        run_attempt: 1,
        conclusion: "cancelled",
        run_started_at: "2026-12-22T12:00:00Z",
        jobs: [{ ...passingJob(VERDICT, 21, OLDER_ID), conclusion: "cancelled", steps: [] }],
      }),
    },
  ],
  [
    "a passing review before a newer first-attempt run whose verdict job skipped Publish PR verdict",
    {
      run: reviewRun({ id: RUN_ID, run_started_at: "2026-12-22T10:00:00Z" }),
      olderRun: reviewRun({
        id: OLDER_ID,
        run_attempt: 1,
        conclusion: "cancelled",
        run_started_at: "2026-12-22T12:00:00Z",
        jobs: [
          {
            ...passingJob(VERDICT, 21, OLDER_ID),
            conclusion: "cancelled",
            steps: [{ name: "Publish PR verdict", status: "completed", conclusion: "skipped" }],
          },
        ],
      }),
    },
  ],
  [
    "a review that ran again after a failed hand-started one",
    {
      run: reviewRun({ run_started_at: "2026-12-22T12:00:00Z" }),
      again: {
        run: {
          run_started_at: "2026-12-22T11:00:00Z",
          conclusion: "failure",
        },
      },
    },
  ],
]) {
  test(`${label} is proof`, () => {
    const { reason, endpoints } = prove(options);
    assert.equal(reason, "");
    for (const endpoint of endpoints) {
      assert.doesNotMatch(endpoint, /comments|check-runs|check-suites/u);
    }
  });
}

const switchedOff = { verdict: "skip", provenance: "" };
const carried = {
  ...passed,
  provenance: `carried-forward:${FULL}`,
  ...reviewedBy(`carried-forward:${FULL}`),
};
const partlyCarried = (provenance) => ({
  file: reviewFile({
    code_review: { ...passed, ...reviewedBy("primary", provenance) },
  }),
});
for (const [label, options, expected] of [
  [
    "a review that was not shown every file",
    { file: reviewFile({ unseen_files: UNSEEN }) },
    /no reviewer was shown all of 'src\/a\.ts' \(git treats it as binary\) and 1 more$/u,
  ],
  [
    "a review with a skipped file and another one that it was not shown",
    { file: reviewFile({ unseen_files: [SKIPPED, ...UNSEEN] }) },
    /no reviewer was shown all of 'src\/a\.ts' \(git treats it as binary\) and 1 more$/u,
  ],
  [
    "a hand-started review that was not shown every file",
    { run: handStarted(), file: reviewFile({ unseen_files: UNSEEN }) },
    /no reviewer was shown all of/u,
  ],
  [
    "a review file without the list of unseen files",
    { file: reviewFile({ unseen_files: undefined }) },
    /does not say which files no reviewer was shown in full/u,
  ],
  [
    "a review of another base branch",
    { file: reviewFile({ base_ref: "feat/parent" }) },
    /names base_ref 'feat\/parent' instead of 'main'/u,
  ],
  [
    "a review file without a base branch",
    { file: reviewFile({ base_ref: "" }) },
    /names base_ref ''/u,
  ],
  [
    "a review file of another pull request",
    { file: reviewFile({ pr_number: 8 }) },
    /names pr_number '8'/u,
  ],
  ["a review file of another commit", { file: reviewFile({ head_sha: OTHER }) }, /names head_sha/u],
  ["a review file of another run", { file: reviewFile({ run_id: 99 }) }, /names run_id '99'/u],
  [
    "a review file of another attempt",
    { file: reviewFile({ run_attempt: 2 }) },
    /names run_attempt '2'/u,
  ],
  [
    "a review file of another repository",
    { file: reviewFile({ repository: "acme/other" }) },
    /names repository/u,
  ],
  ["an unreadable review file", { file: "" }, /could not be read/u],
  ["an expired review file", { artifact: { expired: true } }, /has no review file/u],
  [
    "a review file that another run uploaded",
    { artifact: { workflow_run: { id: 1 } } },
    /has no review file/u,
  ],
  [
    "a switched-off code review",
    { file: reviewFile({ code_review: switchedOff }) },
    /code review verdict is 'skip'/u,
  ],
  [
    "a switched-off security review",
    { file: reviewFile({ security_review: switchedOff }) },
    /security review verdict is 'skip'/u,
  ],
  [
    "a security review that the automation switch turned off",
    {
      file: reviewFile({
        security_review: {
          ...docsOnly,
          provenance: "automation-off-deterministic",
        },
      }),
    },
    /security review verdict is 'skip'/u,
  ],
  [
    "a docs-only skip of the code review",
    { file: reviewFile({ code_review: docsOnly }) },
    /code review verdict is 'skip'/u,
  ],
  [
    "a review file without a security verdict",
    { file: reviewFile({ security_review: undefined }) },
    /security review verdict is 'missing'/u,
  ],
  [
    "a code review that reused an earlier pass",
    { file: reviewFile({ code_review: carried }) },
    /code review .*'carried-forward:/u,
  ],
  [
    "a security review that reused an earlier pass",
    { file: reviewFile({ security_review: carried }) },
    /security review .*'carried-forward:/u,
  ],
  [
    "a code review that reused an earlier pass for some of the files",
    partlyCarried(`carried-forward:${FULL}`),
    /code review .*'carried-forward:/u,
  ],
  [
    "a code review that does not say who reviewed some of the files",
    partlyCarried(""),
    /code review .*'unknown'/u,
  ],
  [
    "a code review from an unknown source",
    { file: reviewFile({ code_review: { ...passed, provenance: "other" } }) },
    /code review .*'other'/u,
  ],
  [
    "a review file that lists no reviewed files",
    { file: reviewFile({ code_review: { ...passed, partitions: [] } }) },
    /code review .*'unknown'/u,
  ],
  [
    "a passing review before a hand-started one that failed it",
    { again: { file: { security_review: { ...passed, verdict: "fail" } } } },
    /security review verdict is 'fail'/u,
  ],
  [
    "a passing review before a failed hand-started run",
    { again: { run: { conclusion: "failure" } } },
    /did not succeed/u,
  ],
  [
    "a passing review while a hand-started one runs",
    { again: { run: { status: "in_progress", conclusion: null } } },
    /did not succeed/u,
  ],
  [
    "a passing review while a hand-started run names no pull request yet",
    {
      again: { run: { status: "queued", conclusion: null }, artifacts: [] },
    },
    /did not succeed/u,
  ],
  [
    "a passing review while a hand-started one runs again",
    {
      again: {
        run: { run_attempt: 2, status: "in_progress", conclusion: null },
      },
    },
    /did not succeed/u,
  ],
  [
    "a passing hand-started review before the pull request's own run failed",
    {
      run: reviewRun({
        conclusion: "failure",
        run_started_at: "2026-12-22T12:00:00Z",
      }),
      again: { run: { run_started_at: "2026-12-22T11:00:00Z" } },
    },
    /did not pass/u,
  ],
  [
    "a passing review before an older run that ran again and failed",
    olderRanAgain({ conclusion: "failure" }),
    /did not pass/u,
  ],
  [
    "a passing review before a re-run attempt that was cancelled",
    olderRanAgain({
      conclusion: "cancelled",
      jobs: [{ ...passingJob(VERDICT, 22, OLDER_ID), conclusion: "cancelled", steps: [] }],
    }),
    /did not pass/u,
  ],
  [
    "a passing review before a cancelled run whose Publish PR verdict step ran",
    {
      run: reviewRun({ id: RUN_ID, run_started_at: "2026-12-22T10:00:00Z" }),
      olderRun: reviewRun({
        id: OLDER_ID,
        run_attempt: 1,
        conclusion: "cancelled",
        run_started_at: "2026-12-22T12:00:00Z",
        jobs: [
          {
            ...passingJob(VERDICT, 23, OLDER_ID),
            conclusion: "cancelled",
            steps: [{ name: "Publish PR verdict", status: "completed", conclusion: "cancelled" }],
          },
        ],
      }),
    },
    /did not pass/u,
  ],
  [
    "a passing review before a cancelled run with unrecognized non-empty steps",
    {
      run: reviewRun({ id: RUN_ID, run_started_at: "2026-12-22T10:00:00Z" }),
      olderRun: reviewRun({
        id: OLDER_ID,
        run_attempt: 1,
        conclusion: "cancelled",
        run_started_at: "2026-12-22T12:00:00Z",
        jobs: [
          {
            ...passingJob(VERDICT, 25, OLDER_ID),
            conclusion: "cancelled",
            steps: [{ name: "Renamed publish step", status: "completed", conclusion: "cancelled" }],
          },
        ],
      }),
    },
    /did not pass/u,
  ],
  [
    "a passing review before a cancelled run that uploaded a review state artifact",
    {
      run: reviewRun({ id: RUN_ID, run_started_at: "2026-12-22T10:00:00Z" }),
      olderRun: reviewRun({
        id: OLDER_ID,
        run_attempt: 1,
        conclusion: "cancelled",
        run_started_at: "2026-12-22T12:00:00Z",
        jobs: [{ ...passingJob(VERDICT, 24, OLDER_ID), conclusion: "cancelled", steps: [] }],
        artifacts: [
          {
            id: 29,
            name: `automation-review-state-${NUMBER}-${OLDER_ID}-1`,
            workflow_run: { id: OLDER_ID },
          },
        ],
      }),
    },
    /did not pass/u,
  ],
  [
    "a passing review before a cancelled run with a skipped verdict and structured-output artifact",
    {
      run: reviewRun({ id: RUN_ID, run_started_at: "2026-12-22T10:00:00Z" }),
      olderRun: reviewRun({
        id: OLDER_ID,
        run_attempt: 1,
        conclusion: "cancelled",
        run_started_at: "2026-12-22T12:00:00Z",
        jobs: [{ ...passingJob(VERDICT, 26, OLDER_ID), conclusion: "skipped", steps: [] }],
        artifacts: [
          {
            id: 30,
            name: `automation-structured-output-security-review-${NUMBER}-${OLDER_ID}-1`,
            expired: true,
            workflow_run: { id: OLDER_ID },
          },
        ],
      }),
    },
    /did not pass/u,
  ],
  [
    "a passing review while an older run runs again",
    olderRanAgain({ status: "in_progress", conclusion: null }),
    /did not pass/u,
  ],
  [
    "a verdict check that is no job of the run",
    { jobs: [{ ...passingJob(VERDICT), run_id: 1 }] },
    /did not execute/u,
  ],
  [
    "a green review run that ended on hold",
    { artifact: GREEN_HOLD_ARTIFACT },
    /has no review file/u,
  ],
  [
    "a hand-started green review run that ended on hold",
    { run: handStarted(), artifact: GREEN_HOLD_ARTIFACT },
    /has no review file/u,
  ],
  [
    "an older passing review before a newer green one that ended on hold",
    {
      again: { artifacts: [`automation-review-nonpass-state-${NUMBER}-${RERUN_ID}-1`] },
    },
    /has no review file/u,
  ],
  [
    "a failed verdict job",
    { jobs: [{ ...passingJob(VERDICT), conclusion: "failure" }] },
    /did not pass/u,
  ],
  [
    "a run of another branch",
    { run: reviewRun({ head_branch: "feat/y" }) },
    /no passing trusted review run/u,
  ],
  [
    "a run of another workflow file",
    { run: reviewRun({ path: ".github/workflows/other.yml" }) },
    /no passing trusted review run/u,
  ],
  [
    "a shared review workflow on a feature branch",
    {
      run: reviewRun({
        referenced_workflows: [{ path: `${review}@feat/z` }],
      }),
    },
    /no passing trusted review run/u,
  ],
  ["a pull request from a fork", { pull: { headRepo: "outsider/app" } }, /fork PR/u],
  [
    "a hand-started review from another branch",
    { run: handStarted({ head_branch: "feat/x" }) },
    /no passing trusted review run/u,
  ],
  [
    "a hand-started review by a bot",
    { run: handStarted({ actor: BOT, triggering_actor: BOT }) },
    /untrusted actor/u,
  ],
  [
    "a hand-started review that someone else ran again",
    { run: handStarted({ triggering_actor: { id: 9, type: "User" } }) },
    /untrusted actor/u,
  ],
  [
    "a hand-started review of another commit",
    { run: handStarted(), file: reviewFile({ head_sha: OTHER }) },
    /names head_sha/u,
  ],
  [
    "a hand-started review of another base branch",
    { run: handStarted(), file: reviewFile({ base_ref: "feat/parent" }) },
    /names base_ref/u,
  ],
  [
    "a hand-started review without a trigger check",
    { run: handStarted(), jobs: [passingJob(VERDICT)] },
    /lacks passing Verify Trigger/u,
  ],
  [
    "a collapsed hand-started review without Resolve Dispatch Review",
    {
      run: handStarted({
        referenced_workflows: [
          { path: `${SHARED}/review-pull-request.yml@main` },
          { path: `${SHARED}/pr-review-resolve-trigger.yml@main` },
        ],
      }),
      jobs: [passingJob(VERDICT), passingJob("Resolve Review Trigger / Resolve Review Trigger", 2)],
    },
    /lacks passing Verify Trigger/u,
  ],
  [
    "a collapsed hand-started review with a failed Resolve Dispatch Review check",
    {
      run: handStarted({
        referenced_workflows: [
          { path: `${SHARED}/review-pull-request.yml@main` },
          { path: `${SHARED}/pr-review-resolve-trigger.yml@main` },
        ],
      }),
      jobs: [passingJob(VERDICT), { ...passingJob(DISPATCH_TRIGGER, 2), conclusion: "failure" }],
    },
    /lacks passing Verify Trigger/u,
  ],
]) {
  test(`${label} is no proof`, () => {
    assert.match(prove(options).reason, expected);
  });
}

for (const failing of ["/jobs", "/artifacts", "head_sha", "workflow_dispatch", "artifact 9"]) {
  test(`a failed read of ${failing} is an error, not a missing review`, () => {
    const run = failing === "workflow_dispatch" ? handStarted() : reviewRun();
    assert.throws(() => prove({ failing, run }), /HTTP 502/u);
  });
}

const startedByChecks = (overrides = {}) =>
  startedByDependabot({
    display_title: `PR review ${HEAD}`,
    actor: BOT,
    triggering_actor: BOT,
    ...overrides,
  });

for (const [label, options, expected] of [
  ["passed on the commit", {}, /^$/u],
  ["ran again without a verdict", { again: { artifacts: [] } }, /^$/u],
  [
    "read another commit",
    { run: startedByChecks({ display_title: `PR review ${OTHER}` }) },
    /no passing trusted review run/u,
  ],
  [
    "ran outside main",
    { run: startedByChecks({ head_branch: "feat/x" }) },
    /no passing trusted review run/u,
  ],
  [
    "skipped the shared review workflow",
    { run: startedByChecks({ referenced_workflows: [] }) },
    /no passing trusted review run/u,
  ],
  [
    "still runs",
    { run: startedByChecks({ status: "in_progress", conclusion: null }) },
    /workflow_run run .* did not succeed/u,
  ],
  [
    "was not shown every file",
    { file: reviewFile({ unseen_files: UNSEEN }) },
    /no reviewer was shown all of/u,
  ],
  [
    "failed when a person started it again",
    { again: { run: { conclusion: "failure" } } },
    /workflow_dispatch run .* did not succeed/u,
  ],
]) {
  test(`a review that started after the checks and ${label} is ${expected.test("") ? "proof" : "no proof"}`, () => {
    const { reason } = prove({ run: startedByChecks(), jobs: [passingJob(VERDICT)], ...options });
    assert.match(reason, expected);
  });
}

const automatic = (overrides = {}) => ({
  isDependabot: true,
  run: startedByDependabot(),
  jobs: [passingJob(VERDICT)],
  ...overrides,
});

for (const [label, options] of [
  ["that Dependabot started", {}],
  ["that was not shown every file", { file: reviewFile({ unseen_files: UNSEEN }) }],
  ["without the list of unseen files", { file: reviewFile({ unseen_files: undefined }) }],
  ["next to a later run that reviewed nothing", { again: { artifacts: [] } }],
  [
    "that a person started",
    { run: handStarted(), jobs: [passingJob(VERDICT), passingJob(TRIGGER, 2)] },
  ],
]) {
  test(`a review of a Dependabot update ${label} is proof`, () => {
    assert.equal(prove(automatic(options)).reason, "");
  });
}

for (const [label, options, expected] of [
  ["of a session", { isDependabot: false }, /no passing trusted review run/u],
  [
    "of another commit",
    {
      run: startedByDependabot({ display_title: `Dependabot review ${OTHER}` }),
    },
    /no passing trusted review run/u,
  ],
  [
    "that another account caused",
    { run: startedByDependabot({ actor: BOT }) },
    /no passing trusted review run/u,
  ],
  [
    "without the shared review workflow",
    { run: startedByDependabot({ referenced_workflows: [] }) },
    /no passing trusted review run/u,
  ],
  [
    "that still runs",
    { run: startedByDependabot({ status: "in_progress", conclusion: null }) },
    /workflow_run run .* did not succeed/u,
  ],
  ["that failed", { run: startedByDependabot({ conclusion: "failure" }) }, /did not succeed/u],
  ["without a verdict job", { jobs: [] }, /lacks passing verdict check/u],
  [
    "before a failed one that a person started",
    { again: { run: { conclusion: "failure" } } },
    /workflow_dispatch run .* did not succeed/u,
  ],
  [
    "with findings",
    { file: reviewFile({ code_review: { ...passed, findings_count: 1 } }) },
    /code review has findings/u,
  ],
  [
    "without a number of findings",
    {
      file: reviewFile({
        security_review: { ...passed, findings_count: undefined },
      }),
    },
    /security review has findings/u,
  ],
  ["by Codex", { file: reviewFile({ code_review: codex }) }, /'codex-fallback'/u],
  [
    "without a security review",
    { file: reviewFile({ security_review: docsOnly }) },
    /security review verdict is 'skip'/u,
  ],
]) {
  test(`a review started by Dependabot ${label} is no proof`, () => {
    assert.match(prove(automatic(options)).reason, expected);
  });
}
