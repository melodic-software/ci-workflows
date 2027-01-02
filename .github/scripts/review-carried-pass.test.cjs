"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { git, writeFiles } = require("./git-fixtures.cjs");
const { listAttemptJobs, reviewFileOf, stageReviewContext } = require("./review-file-fixtures.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { zipOf } = require("./zip-fixtures.cjs");

require("./use-text-rules-fixture.cjs");

const ROOT = path.resolve(__dirname, "../..");
const REPOSITORY = "melodic-software/demo";
const REVIEW_WORKFLOW = ".github/workflows/on-pull-request-review.yml";
const SHARED = "melodic-software/ci-workflows/.github/workflows/review-pull-request.yml@main";
const BIG = "0123456789abcde\n".repeat(6_000);

const GUARD = Array.from({ length: 20 }, (_, line) => `guard ${line}\n`).join("");
const ORIGINAL = {
  "src/app.ts": "1\n",
  "src/guard.ts": GUARD,
  [REVIEW_WORKFLOW]: `on: pull_request\njobs:\n  review:\n    uses: ${SHARED}\n`,
};

function createHistory(pushes) {
  const root = makeTemporaryDirectory("carried-pass-");
  const origin = path.join(root, "origin.git");
  const cwd = path.join(root, "work");
  fs.mkdirSync(origin);
  fs.mkdirSync(cwd);
  git(origin, "init", "--bare", "--quiet");
  const commit = ({ submodule, ...contents }) => {
    writeFiles(cwd, contents);
    git(cwd, "add", "-A");
    if (submodule) {
      git(cwd, "update-index", "--add", "--cacheinfo", `160000,${submodule.repeat(40)},lib`);
    }
    git(cwd, "commit", "--quiet", "--allow-empty", "-m", "change");
    return git(cwd, "rev-parse", "HEAD");
  };
  git(cwd, "init", "--quiet", "--initial-branch=main");
  git(cwd, "remote", "add", "origin", origin);
  const base = commit(ORIGINAL);
  git(cwd, "push", "--quiet", "origin", "main");
  return { cwd, base, heads: pushes.map(commit) };
}

const addAndTakeOut = (files) => [
  { "src/app.ts": "2\n" },
  files,
  Object.fromEntries(Object.keys(files).map((name) => [name, ORIGINAL[name] ?? null])),
];

const edits = (files, text = "") =>
  [2, 3, 4].map((push) =>
    Object.fromEntries(files.map((name) => [name, `${name} ${push}\n${text}`])),
  );

async function partition({ cwd, base, head }) {
  const { executeCommandAsync } = await import("../actions/run-automation-core/cli.ts");
  const contextDir = fs.mkdtempSync(path.join(cwd, ".context-"));
  stageReviewContext(contextDir);
  const diff = (name, ...args) => {
    const file = path.join(contextDir, name);
    fs.writeFileSync(file, execFileSync("git", ["diff", ...args, base, head], { cwd }));
    return file;
  };
  const renames = ["-z", "--find-renames", "--find-copies-harder"];
  const { outputs } = await executeCommandAsync({
    command: "partition-pr-diff",
    workspaceDir: cwd,
    payload: {
      rawFile: diff("raw", "--raw", "--no-abbrev", ...renames),
      numstatFile: diff("numstat", "--numstat", ...renames),
      patchFile: diff("patch", "--no-renames"),
      prNumber: 7,
      headSha: head,
      baseRef: "main",
      mergeBase: base,
      contextOutDir: contextDir,
      partitionsOutDir: contextDir,
    },
  });
  const summary = JSON.parse(
    fs.readFileSync(path.join(contextDir, "partition-summary.json"), "utf8"),
  );
  return {
    contextDir,
    matrix: outputs["partition-matrix"],
    coverage: summary.coverage_mode,
    partitions: summary.partitions,
  };
}

async function resolve({
  history,
  prior,
  number,
  eventName = "pull_request",
  prepare = () => {},
  listJobs = listAttemptJobs,
}) {
  const { resolveIncrementalReviewState } = await import("./automation-pr-review-state.mjs");
  const { cwd, base, head } = history;
  const change = await partition(history);
  prepare(change.contextDir);
  const outputs = {};
  const actions = {
    listWorkflowRunsForRepo: async (query = {}) => ({
      data: {
        workflow_runs: prior
          ? [prior.run].filter(
              (run) =>
                (!query.branch || run.head_branch === query.branch) &&
                (!query.event || run.event === query.event),
            )
          : [],
      },
    }),
    listJobsForWorkflowRunAttempt: listJobs,
    listWorkflowRunArtifacts: async () => ({
      data: { artifacts: [{ id: 8, name: `automation-review-state-7-${prior.run.id}-1` }] },
    }),
    downloadArtifact: async () => ({
      data: zipOf("review-state.json", JSON.stringify(prior.state)),
    }),
  };
  const listForRef = async () => ({
    data: {
      check_runs: [
        {
          name: "Review Pull Request / Resolve PR Context / Resolve",
          status: "completed",
          conclusion: "success",
          head_sha: prior.run.head_sha,
          app: { slug: "github-actions" },
          details_url: `https://github.com/${REPOSITORY}/actions/runs/${prior.run.id}/job/1`,
        },
      ],
    },
  });
  const graphql = async () => ({
    repository: {
      pullRequest: { headRefName: "feat/demo", baseRefName: "main", baseChanges: { nodes: [] } },
      pullRequests: {
        pageInfo: { hasNextPage: false },
        nodes: [
          { number: 7, baseRefName: "main", isCrossRepository: false, baseChanges: { nodes: [] } },
        ],
      },
    },
  });
  await resolveIncrementalReviewState({
    github: { graphql, rest: { actions, checks: { listForRef } } },
    context: { eventName, repo: { owner: "melodic-software", repo: "demo" } },
    core: {
      setOutput: (key, value) => {
        outputs[key] = value;
      },
    },
    env: {
      GITHUB_WORKSPACE: cwd,
      GITHUB_HEAD_REF: "feat/demo",
      GITHUB_RUN_ID: String(number),
      PR_NUMBER: "7",
      HEAD_SHA: head,
      BASE_SHA: base,
      BASE_REF: "main",
      MERGE_BASE: base,
      EVENT_NAME: eventName,
      MERGE_RISK_TIER: "low",
      PARTITION_MATRIX: change.matrix,
      CONTEXT_DIR: change.contextDir,
      PARTITIONS_OUT_DIR: change.contextDir,
      CI_WORKFLOWS_SHA: "e".repeat(40),
    },
  });
  return { ...change, outputs, number, head, base };
}

function reviewRun(state, run = {}) {
  const repository = { full_name: REPOSITORY };
  const resolved = {
    id: state.run_id,
    run_attempt: 1,
    path: REVIEW_WORKFLOW,
    event: "pull_request",
    status: "completed",
    conclusion: "success",
    head_branch: "feat/demo",
    head_sha: state.head_sha,
    repository,
    head_repository: repository,
    referenced_workflows: [{ path: SHARED }],
    ...run,
  };
  if (resolved.event === "workflow_dispatch" && resolved.head_sha === "BASE_SHA") {
    resolved.head_sha = state.base_sha;
    resolved.display_title ??= `PR review ${state.head_sha}`;
  }
  return resolved;
}

async function reviewAfter({
  files = {},
  run = {},
  eventName,
  rewrite = (state) => state,
  rewriteHistory = () => {},
  prepare,
  listJobs,
}) {
  const { cwd, base, heads } = createHistory(addAndTakeOut(files));
  const [first, middle, head] = heads;
  const history = { cwd, base, head };
  const { outputs, partitions } = await resolve({ history, number: 1 });
  const snapshot = {
    verdict: "pass",
    provenance: "",
    findings_count: 0,
    partitions: partitions.map((part) => ({
      partition_id: part.partitionId,
      content_hash: part.contentHash,
      files: part.requiredFilesReviewed,
      verdict: "pass",
      provenance: "primary",
      findings: [],
    })),
  };
  const priorState = rewrite({
    schema_version: 2,
    repository: REPOSITORY,
    pr_number: 7,
    run_id: 5001,
    run_attempt: 1,
    round: 1,
    base_ref: "main",
    base_sha: base,
    merge_base: base,
    head_sha: middle,
    origin_security_reviewed_sha: first,
    merge_risk_tier: "low",
    policy_digest: outputs["policy-digest"],
    unseen_files: [],
    coverage_complete: true,
    code_review: snapshot,
    security_review: snapshot,
    ...rewriteHistory({ cwd, base }),
  });
  return resolve({
    history,
    prior: { run: reviewRun(priorState, run), state: priorState },
    number: 5002,
    eventName,
    prepare,
    listJobs,
  });
}

async function refusalOfText(text, { number, head }) {
  const { passFileRefusal } = await import("../actions/_review-verdict/pass-file.mjs");
  return passFileRefusal(text, {
    repository: REPOSITORY,
    run: { id: number, run_attempt: 1 },
    prNumber: 7,
    headSha: head,
    baseRef: "main",
  });
}

async function refusalOf(
  { outputs, contextDir, coverage, partitions, number, head, base },
  { missing = [], securityRefused = false, ...settings } = {},
) {
  const { executeCommandAsync } = await import("../actions/run-automation-core/cli.ts");
  const results = path.join(contextDir, "results");
  fs.mkdirSync(results);
  const { partition } = JSON.parse(outputs["code-partition-matrix"]);
  const reviewed = partition.map((one) => one.partition_id);
  const legs = partitions.filter((one) => reviewed.includes(one.partitionId));
  const fresh = outputs["security-carried-forward"] === "false";
  for (const [stage, parts] of [
    ["code-review", legs.filter((one) => !missing.includes(one.partitionId))],
    ["security-review", fresh && !securityRefused ? partitions : []],
  ]) {
    for (const { id, partitionId, requiredFilesReviewed } of parts) {
      fs.writeFileSync(
        path.join(results, `automation-structured-output-${stage}-p${id}-primary-1.json`),
        JSON.stringify({
          head_sha: head,
          partition_id: partitionId,
          coverage_mode: coverage,
          files_reviewed: requiredFilesReviewed,
          verdict: "pass",
          findings: [],
          summary: "clean",
        }),
      );
    }
  }
  const file = path.join(contextDir, "review-state.json");
  const reduced = await executeCommandAsync({
    command: "reduce-pr-verdicts",
    workspaceDir: ROOT,
    payload: {
      repository: REPOSITORY,
      prNumber: 7,
      headSha: head,
      baseRef: "main",
      baseSha: base,
      mergeBase: base,
      runId: number,
      runAttempt: "1",
      mergeRiskTier: "low",
      ctxResult: "success",
      stage: "all",
      runCodeReview: legs.length > 0,
      runSecurityReview: fresh,
      runSpecVerify: false,
      specEnabled: false,
      specSkip: true,
      partitionSummaryFile: path.join(contextDir, "partition-summary.json"),
      incrementalPlanFile: path.join(contextDir, "incremental-plan.json"),
      reviewStateOutFile: file,
      structuredOutputsDir: results,
      ...settings,
    },
  });
  const text = fs.readFileSync(file, "utf8");
  const refusal = await refusalOfText(text, { number, head });
  const { pipelineOutcome } = JSON.parse(reduced.outputs["result-json"]);
  return { refusal, state: JSON.parse(text), pipelineOutcome };
}

const FOLLOW_UP = ["delta.diff", "prior-findings.json"];
const staged = ({ contextDir }) => {
  const files = fs.readdirSync(contextDir, { recursive: true });
  return FOLLOW_UP.filter((name) => files.some((file) => path.basename(file) === name));
};

async function reviewPushes(runs, pushes = edits(["src/app.ts"])) {
  const { cwd, base, heads } = createHistory(pushes);
  const reviews = [];
  let prior;
  for (const [index, options] of runs.entries()) {
    const { run, rewrite = (state) => state, settings, outcome = "pass" } = options;
    options.before?.({ cwd, heads });
    const review = await resolve({
      history: { cwd, base, head: heads[index] },
      prior,
      number: 5001 + index,
      eventName: run?.event,
    });
    options.after?.(review);
    const { refusal, state, pipelineOutcome } = await refusalOf(review, settings);
    assert.equal(pipelineOutcome, outcome);
    const saved = rewrite(state);
    prior = { run: reviewRun(saved, run), state: saved };
    reviews.push({
      round: review.outputs["review-round"],
      staged: staged(review),
      code: state.code_review.verdict,
      refusal,
    });
  }
  return reviews;
}

async function assertBothReviewsRun(review) {
  assert.equal(review.outputs["review-round"], "1");
  assert.equal(review.outputs["code-carried-forward"], "false");
  assert.equal(review.outputs["security-carried-forward"], "false");
  assert.equal((await refusalOf(review)).refusal, "");
}

const BY_HAND = { event: "workflow_dispatch", head_branch: "main", head_sha: "BASE_SHA" };
const OTHER = ".github/workflows/other.yml";
for (const [label, options] of [
  [
    "a workflow file that only an earlier commit had",
    { files: { [OTHER]: "on: push\n" }, run: { path: OTHER, event: "push" } },
  ],
  ["another event of the review workflow", { run: { event: "push" } }],
  [
    "a version of the review workflow that only an earlier commit had",
    { files: { [REVIEW_WORKFLOW]: "on: y\n" } },
  ],
  ["a review file of another commit than its run", { run: { head_sha: "9".repeat(40) } }],
  [
    "a hand-started run of another branch",
    { run: { event: "workflow_dispatch", head_branch: "feat/x" } },
  ],
]) {
  test(`an earlier state from ${label} is not used, so both reviews run`, async () => {
    await assertBothReviewsRun(await reviewAfter(options));
  });
}

const POLICY_INPUT = "policy-input.json";
const stagePolicyInput = (text) => (contextDir) =>
  fs.writeFileSync(path.join(contextDir, POLICY_INPUT), text);
for (const [label, prepare] of [
  [
    "is truncated for files",
    stagePolicyInput(JSON.stringify({ filesTruncated: true, commitsTruncated: false })),
  ],
  [
    "is truncated for commits",
    stagePolicyInput(JSON.stringify({ filesTruncated: false, commitsTruncated: true })),
  ],
  ["lacks a truncation flag", stagePolicyInput(JSON.stringify({ filesTruncated: false }))],
  [
    "has a truncation flag that is no boolean",
    stagePolicyInput(JSON.stringify({ filesTruncated: "false", commitsTruncated: false })),
  ],
  ["is not JSON", stagePolicyInput("{")],
  ["is missing", (contextDir) => fs.rmSync(path.join(contextDir, POLICY_INPUT))],
]) {
  test(`when the staged policy input ${label}, both reviews run`, async () => {
    await assertBothReviewsRun(await reviewAfter({ prepare }));
  });
}

const jobOf = (job) => async (query) => {
  const { data } = await listAttemptJobs(query);
  return { data: { jobs: data.jobs.map((own) => ({ ...own, ...job })) } };
};
for (const [label, listJobs] of [
  ["another attempt of its run", jobOf({ run_attempt: 2 })],
  ["another run", jobOf({ run_id: 50010 })],
  ["another job", jobOf({ id: 2 })],
  ["a job that failed", jobOf({ conclusion: "failure" })],
  ["no job of its attempt", async () => ({ data: { jobs: [] } })],
]) {
  test(`an earlier state whose check run belongs to ${label} is not used`, async () => {
    await assertBothReviewsRun(await reviewAfter({ listJobs }));
  });
}

for (const [label, display_title] of [
  ["names no reviewed commit", "On Pull Request Review"],
  ["names a commit outside the pull request", `PR review ${"9".repeat(40)}`],
]) {
  test(`an earlier state of a base-branch run whose title ${label} is not used`, async () => {
    await assertBothReviewsRun(await reviewAfter({ run: { ...BY_HAND, display_title } }));
  });
}

test("an earlier state of a base-branch run that reviewed another commit of the pull request is not used", async () => {
  const review = await reviewAfter({
    run: BY_HAND,
    rewrite: (state) => ({ ...state, head_sha: state.origin_security_reviewed_sha }),
  });
  assert.equal(review.outputs["code-carried-forward"], "true", "the title names the same commit");
  let title;
  await assertBothReviewsRun(
    await reviewAfter({
      run: {
        ...BY_HAND,
        get display_title() {
          return title;
        },
      },
      rewrite: (state) => {
        title = `PR review ${state.origin_security_reviewed_sha}`;
        return state;
      },
    }),
  );
});

test("an earlier review of a commit that the head does not contain starts neither review", async () => {
  const rewriteHistory = ({ cwd, base }) => {
    const current = git(cwd, "rev-parse", "HEAD");
    git(cwd, "checkout", "--quiet", "--detach", base);
    git(cwd, "commit", "--quiet", "--allow-empty", "-m", "replaced by a force push");
    const replaced = git(cwd, "rev-parse", "HEAD");
    git(cwd, "checkout", "--quiet", "--detach", current);
    return { head_sha: replaced };
  };
  const review = await reviewAfter({ rewriteHistory });
  assert.deepEqual(staged(review), []);
  await assertBothReviewsRun(review);
});

for (const [label, coverage] of [
  ["left a file unseen", { unseen_files: [{ filename: "src/gone.ts", reason: "cut" }] }],
  ["does not say that it was complete", { coverage_complete: undefined }],
  ["says that it was incomplete", { coverage_complete: false }],
]) {
  test(`an earlier review that ${label} lends its pass to the unchanged code parts only`, async () => {
    const review = await reviewAfter({ rewrite: (state) => ({ ...state, ...coverage }) });
    assert.equal(review.outputs["security-carried-forward"], "false");
    assert.equal(review.outputs["code-carried-forward"], "true");
  });
}

test("an earlier review that left a file unseen which is shown now is not used", async () => {
  const unseen = {
    coverage_complete: false,
    unseen_files: [{ filename: "src/app.ts", reason: "cut" }],
  };
  await assertBothReviewsRun(await reviewAfter({ rewrite: (state) => ({ ...state, ...unseen }) }));
});

test("the reducer records whether every changed file was shown in full", async () => {
  const coverageOf = async (options) =>
    JSON.parse(await reviewFileOf({}, options)).coverage_complete;
  assert.equal(await coverageOf({}), true);
  const unseenFiles = [{ filename: "a.md", reason: "cut", skipped: false }];
  assert.equal(await coverageOf({ unseenFiles }), false);
});

test("a pass that the review workflow gave earlier is reused, but is no proof for a merge", async () => {
  for (const run of [{}, BY_HAND]) {
    const review = await reviewAfter({ run });
    assert.equal(review.outputs["code-carried-forward"], "true");
    assert.equal(review.outputs["security-carried-forward"], "true");
    assert.match(
      (await refusalOf(review)).refusal,
      /code review pass came from 'carried-forward:/u,
    );
  }
});

const FULL = { round: "1", staged: [], code: "pass", refusal: "" };
const FOLLOWING = { round: "2", staged: FOLLOW_UP, code: "pass", refusal: "" };

test("a review that a person starts by hand covers the whole change, so it can be proof", async () => {
  assert.deepEqual(await reviewPushes([{}, { run: BY_HAND }, {}]), [FULL, FULL, FOLLOWING]);
  const review = await reviewAfter({ eventName: "workflow_dispatch" });
  assert.deepEqual(staged(review), []);
  await assertBothReviewsRun(review);
});

test("a code review that reused a pass for some files names its origin and is no proof", async () => {
  let written;
  const rewrite = (state) => {
    written = state.code_review;
    return state;
  };
  const both = ["src/app.ts", "src/lib.ts"];
  const [first, second] = await reviewPushes(
    [{}, { rewrite }],
    [edits(both, BIG)[0], edits(["src/lib.ts"], BIG)[1]],
  );
  assert.deepEqual(first, FULL);
  assert.equal(second.round, "2");
  assert.equal(written.provenance, "");
  assert.match(written.partitions[0].provenance, /^carried-forward:[0-9a-f]{12}$/u);
  assert.match(second.refusal, /code review pass came from 'carried-forward:/u);
});

const RATE_LIMIT = {
  securitySensitive: false,
  degradation: { isSameRepo: true },
  codeLegOutcomes: [{ leg: "primary", result: "failure", failureClass: "rate-limit" }],
  codexFallback: { codePartitionFailureClasses: { "partition-02": "rate-limit" } },
};
const NO_CODE_REVIEW = [
  [
    "stopped at a rate limit",
    { settings: { ...RATE_LIMIT, missing: ["partition-01"] }, outcome: "waiting" },
  ],
  [
    "stopped at a rate limit for a part of the change",
    { settings: { ...RATE_LIMIT, missing: ["partition-02"] }, outcome: "waiting" },
    edits(["src/app.ts", "src/lib.ts"], BIG),
  ],
  [
    "was switched off",
    {
      settings: {
        degradation: { isSameRepo: true, codeReviewDisabled: true },
        missing: ["partition-01"],
      },
    },
  ],
  [
    "was not part of a hand-started run",
    { settings: { stage: "security-review", runCodeReview: false }, run: BY_HAND },
  ],
];

for (const [label, skipped, pushes] of NO_CODE_REVIEW) {
  test(`after a code review that ${label}, the next one covers the whole change`, async () => {
    const [first, second, third] = await reviewPushes([skipped, {}, {}], pushes);
    assert.equal(first.code, skipped.outcome ?? "skip");
    assert.match(first.refusal, new RegExp(`code review verdict is '${first.code}'`, "u"));
    assert.deepEqual([second, third], [FULL, FOLLOWING]);
  });

  test(`a code review that ${label} breaks the chain of the passes before it`, async () => {
    const [first, second, third] = await reviewPushes([{}, skipped, {}], pushes);
    assert.deepEqual([first, third], [FULL, FULL]);
    assert.equal(second.code, skipped.outcome ?? "skip");
  });
}

const REFUSED_SECURITY = {
  ...RATE_LIMIT,
  codeLegOutcomes: [],
  securityLegOutcomes: RATE_LIMIT.codeLegOutcomes,
  codexFallback: { securityPartitionFailureClasses: { "partition-01": "rate-limit" } },
  securityRefused: true,
};
for (const [stage, settings, carried] of [
  ["code", { ...RATE_LIMIT, missing: ["partition-01"] }, ["false", "true"]],
  ["security", REFUSED_SECURITY, ["true", "false"]],
]) {
  test(`after a refused ${stage} review, a new review of the same commit runs only that review again`, async () => {
    const planned = [];
    const again = {
      before: ({ heads }) => {
        heads[1] = heads[0];
      },
      after: ({ outputs }) =>
        planned.push([outputs["code-carried-forward"], outputs["security-carried-forward"]]),
    };
    await reviewPushes([{ settings, outcome: "waiting" }, again]);
    assert.deepEqual(planned, [carried]);
  });
}

test("a review file from before this rule is no proof and no start for a follow-up review", async () => {
  let old;
  const reviews = await reviewPushes([
    {},
    {
      rewrite: (state) => {
        old = { ...state, schema_version: 1 };
        return old;
      },
    },
    {},
  ]);
  assert.deepEqual(reviews, [FULL, FOLLOWING, FULL]);
  assert.match(
    await refusalOfText(JSON.stringify(old), { number: old.run_id, head: old.head_sha }),
    /names schema_version '1'/u,
  );
});

function loseEarlierVersion({ cwd, heads }) {
  const blob = git(cwd, "rev-parse", `${heads[0]}:src/app.ts`);
  fs.rmSync(path.join(cwd, ".git/objects", blob.slice(0, 2), blob.slice(2)));
}

const [EDIT, NEXT_EDIT, LAST_EDIT] = edits(["src/app.ts"]);
const NEW = { "src/new.ts": `${GUARD}more\n` };
const unseen = (name, reason) => `no reviewer was shown all of '${name}' (${reason})`;
const LEFT_OUT = "generated and media files are left out";
const AS_BINARY = "git treats it as binary";
const LOGO = unseen("logo.png", LEFT_OUT);
const BINARY = unseen("src/text.ts", AS_BINARY);
const LARGE_PARTS = edits(["src/a.ts", "src/b.ts", "zed/lib.ts"], BIG);
for (const [label, pushes, options] of [
  [
    "are too large",
    [
      { ...EDIT, "src/notes.txt": BIG.repeat(3) },
      { ...NEXT_EDIT, "src/notes.txt": "short\n" },
      LAST_EDIT,
    ],
  ],
  [
    "are too large for one part next to a part with an earlier pass",
    [
      { ...edits(["src/app.ts", "src/lib.ts"], BIG)[0], "src/notes.txt": BIG.repeat(3) },
      { ...edits(["src/lib.ts"], BIG)[1], "src/notes.txt": "short\n" },
      edits(["src/app.ts", "src/lib.ts"], BIG)[2],
    ],
  ],
  [
    "include a version that git cannot read",
    [EDIT, NEXT_EDIT, LAST_EDIT],
    { before: loseEarlierVersion },
  ],
  [
    "show a deletion of an earlier push that was part of a rename until now",
    [{ ...NEW, "src/guard.ts": null }, { "src/new.ts": "nothing like it\n" }, EDIT],
  ],
  ["delete a file that git pairs with a new one", [NEW, { "src/guard.ts": null }, EDIT]],
  [
    "edit a file and delete one that git pairs with a new one",
    [{ ...NEW, ...EDIT }, { ...NEXT_EDIT, "src/guard.ts": null }, LAST_EDIT],
  ],
  [
    "take a file out of the pull request",
    [{ ...EDIT, "src/lib.ts": "lib\n" }, { "src/lib.ts": null }, NEXT_EDIT],
  ],
  [
    "take a file out and leave only parts with an earlier pass",
    [LARGE_PARTS[0], { "zed/lib.ts": null }, edits(["src/a.ts", "src/b.ts"], BIG)[1]],
  ],
  [
    "include a file that no part lists",
    [EDIT, { ...NEXT_EDIT, "logo.png": "picture\n" }, LAST_EDIT],
    { refusals: ["", LOGO, LOGO] },
  ],
  [
    "edit a file that was binary until now",
    [
      { ...EDIT, "src/text.ts": `\0\n${GUARD}` },
      { ...NEXT_EDIT, "src/text.ts": `text\n${GUARD}` },
      LAST_EDIT,
    ],
    { refusals: [BINARY, "", ""] },
  ],
]) {
  test(`when the changes since the earlier review ${label}, the review covers the whole change`, async () => {
    const { refusals = ["", "", ""], ...second } = options ?? {};
    const reviews = await reviewPushes([{}, second, {}], pushes);
    assert.deepEqual(
      reviews,
      [FULL, FULL, FOLLOWING].map((review, index) => ({ ...review, refusal: refusals[index] })),
    );
  });
}

test("a follow-up review sees each file that changed since the earlier review", async () => {
  let delta;
  const after = ({ contextDir }) => {
    delta = fs.readFileSync(path.join(contextDir, "delta.diff"), "utf8");
  };
  const reviews = await reviewPushes(
    [{}, { after }],
    [EDIT, { ...NEXT_EDIT, "src/guard.ts": null, "src/lib.ts": "lib\n" }],
  );
  assert.deepEqual(reviews, [FULL, FOLLOWING]);
  assert.match(delta, /^-src\/app\.ts 2\n\+src\/app\.ts 3$/mu);
  assert.match(delta, /^--- a\/src\/guard\.ts\n\+\+\+ \/dev\/null$/mu);
  assert.match(delta, /^\+lib$/mu);
});

const LONG_LINE = { "src/long.ts": `${"x".repeat(160 * 1024)}\n` };
const CUT = unseen("src/long.ts", "a line is too long and was cut");
for (const [label, files, refusal] of [
  ["a source file with a NUL byte", { "src/a.ts": "a\0\n" }, unseen("src/a.ts", AS_BINARY)],
  [
    "a file that .gitattributes calls binary",
    { ".gitattributes": "a.ts binary\n", "src/a.ts": "a\n" },
    unseen("src/a.ts", AS_BINARY),
  ],
  [
    "a file without a diff by .gitattributes",
    { ".gitattributes": "a.ts -diff\n", "src/a.ts": "a\n" },
    unseen("src/a.ts", AS_BINARY),
  ],
  ["a line that is cut", LONG_LINE, CUT],
  ["a lock file", { "package-lock.json": "{}\n" }, unseen("package-lock.json", LEFT_OUT)],
]) {
  test(`${label} passes both reviews, but is no proof for a merge`, async () => {
    const [review] = await reviewPushes([{}], [{ ...EDIT, ...files }]);
    assert.deepEqual(review, { ...FULL, refusal });
  });
}

test("a file that an earlier review was not shown stays unseen in the reviews after it", async () => {
  const pushes = [{ ...EDIT, ...LONG_LINE }, NEXT_EDIT, LAST_EDIT];
  assert.deepEqual(await reviewPushes([{}, {}, {}], pushes), [
    { ...FULL, refusal: CUT },
    { ...FOLLOWING, refusal: CUT },
    { ...FOLLOWING, round: "3", refusal: CUT },
  ]);
});

test("when an unchanged file is shown whole for the first time, the review covers the whole change", async () => {
  const almostTooLong = `${"x".repeat(150 * 1024 - 320)}\n`;
  const pushes = [
    { "src/app.ts": BIG, "src/long.ts": almostTooLong },
    { "src/app.ts": "2\n" },
    { "src/app.ts": "3\n" },
  ];
  assert.deepEqual(await reviewPushes([{}, {}, {}], pushes), [
    { ...FULL, refusal: CUT },
    FULL,
    FOLLOWING,
  ]);
});

test("a review file without the list of unseen files is no start for a follow-up review", async () => {
  const rewrite = ({ unseen_files: _, ...state }) => state;
  assert.deepEqual(await reviewPushes([{ rewrite }, {}, {}]), [FULL, FULL, FOLLOWING]);
});

const IGNORED_SUBMODULE = '[submodule "lib"]\n\tpath = lib\n\turl = ./lib\n\tignore = all\n';

test("a push that only moves an ignored submodule reuses no earlier security pass", async () => {
  let carried;
  const after = ({ outputs }) => {
    carried = outputs["security-carried-forward"];
  };
  await reviewPushes(
    [{}, { after }],
    [{ ...EDIT, ".gitmodules": IGNORED_SUBMODULE, submodule: "1" }, { submodule: "2" }],
  );
  assert.equal(carried, "false");
});

test("a submodule that the base branch tells git to ignore is still a changed file", () => {
  const { cwd, heads } = createHistory([
    { ".gitmodules": IGNORED_SUBMODULE, submodule: "1" },
    { submodule: "2" },
  ]);
  const [base, head] = heads;
  git(cwd, "branch", "base", base);
  const job = makeTemporaryDirectory("submodule-");
  const file = (name) => path.join(job, name);
  fs.writeFileSync(file("meta"), JSON.stringify({ baseSha: base }));
  fs.writeFileSync(file("gh"), `#!/bin/sh\necho ${base}\n`, { mode: 0o755 });
  const work = file("work");
  git(job, "clone", "--quiet", "--depth=1", "--branch=base", pathToFileURL(cwd).href, work);
  execFileSync("bash", [path.join(__dirname, "automation-pr-diff-stage.sh")], {
    cwd: work,
    stdio: "pipe",
    env: {
      ...process.env,
      PATH: `${job}${path.delimiter}${process.env.PATH}`,
      GH_TOKEN: "none",
      GITHUB_SERVER_URL: "https://github.example.test",
      REPO: REPOSITORY,
      HEAD_SHA: head,
      META_FILE: file("meta"),
      RAW_FILE: file("raw"),
      NUMSTAT_FILE: file("numstat"),
      SELECT_PAYLOAD: file("select"),
      PATHS_FILE: file("paths"),
      GITHUB_OUTPUT: file("output"),
    },
  });
  assert.match(fs.readFileSync(file("raw"), "utf8"), /^:160000 160000 1{40} 2{40} M\0lib\0$/u);
});
