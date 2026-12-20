"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { evaluate } = require("./actions-expression.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const repositoryRoot = path.join(__dirname, "..", "..");
const ciWorkflowPath = path.join(
  repositoryRoot,
  ".github",
  "workflows",
  "pr-require-checks.yml",
);
const ciStatusActionPath = path.join(
  repositoryRoot,
  ".github",
  "actions",
  "pr-require-checks/aggregate-results",
  "action.yml",
);

const ciWorkflow = fs.readFileSync(ciWorkflowPath, "utf8");
const ciStatusAction = fs.readFileSync(ciStatusActionPath, "utf8");

function normalizeExpression(text) {
  let expression = text.trim();
  const wrapper = /^\$\{\{(?<inner>[\s\S]*)\}\}$/u.exec(expression);
  if (wrapper !== null) {
    expression = wrapper.groups.inner.trim();
  }
  const negation = /^!\((?<inner>[\s\S]*)\)$/u.exec(expression);
  if (negation !== null) {
    expression = negation.groups.inner.trim();
  }
  return expression.replace(/\s+/gu, " ");
}

const CONTRACT_ONLY_PREDICATE =
  "github.event.pull_request.head.repo.full_name == github.repository && " +
  "contains(',labeled:false,unlabeled:false,edited:false,', format(',{0}:{1},', github.event.action, github.event.changes.base != null))";
const CONTRACT_ONLY_GATE = `!(${CONTRACT_ONLY_PREDICATE})`;

test("pr-require-checks.yml branches the concurrency group on the contract-only predicate", () => {
  const groupBlock =
    /^concurrency:\n {2}group: >-\n(?<value>(?: {4}.*\n)+) {2}cancel-in-progress: true\n/mu.exec(
      ciWorkflow,
    );
  assert.ok(
    groupBlock !== null,
    "pr-require-checks.yml has no branched concurrency group with a literal cancel-in-progress: true",
  );
  const group = normalizeExpression(groupBlock.groups.value);
  const branched =
    /^\((?<predicate>.+)\) && format\('ci-contract-\{0\}-\{1\}', github\.event\.pull_request\.number, github\.run_id\) \|\| format\('\{0\}-\{1\}', github\.workflow, github\.event\.pull_request\.number \|\| github\.run_id\)$/u.exec(
      group,
    );
  assert.ok(
    branched !== null,
    `concurrency group is not the branched shape: ${group}`,
  );
  assert.equal(
    normalizeExpression(branched.groups.predicate),
    normalizeExpression(CONTRACT_ONLY_PREDICATE),
  );
  assert.doesNotMatch(groupBlock[0], /github\.event_name/u);
  assert.doesNotMatch(groupBlock[0], /github\.ref/u);
});

test("the contract-only predicate excludes forks and base changes", () => {
  assert.ok(
    CONTRACT_ONLY_PREDICATE.startsWith(
      "github.event.pull_request.head.repo.full_name == github.repository &&",
    ),
  );
  const evalFor = (action, { fullName = "o/r", changes } = {}) =>
    evaluate(CONTRACT_ONLY_PREDICATE, {
      github: {
        repository: "o/r",
        event: {
          action,
          ...(changes ? { changes } : {}),
          pull_request: { head: { repo: { full_name: fullName } } },
        },
      },
    });
  assert.equal(evalFor("labeled"), true);
  assert.equal(evalFor("unlabeled"), true);
  assert.equal(evalFor("edited"), true);
  assert.equal(
    evalFor("edited", { changes: { base: { ref: { from: "main" } } } }),
    false,
  );
  assert.equal(evalFor("labeled", { fullName: "fork/r" }), false);
  assert.equal(evalFor("synchronize"), false);
  assert.doesNotMatch(
    ciWorkflow,
    /contains\(fromJSON\('\["edited","labeled","unlabeled"\]'\)/u,
  );
});

test("pr-require-checks.yml re-runs on the contract-only pull_request actions", () => {
  assert.match(
    ciWorkflow,
    /^ {4}types: \[opened, synchronize, reopened, ready_for_review, edited, labeled, unlabeled\]$/mu,
  );
});

const jobBlocks = ciWorkflow
  .slice(ciWorkflow.search(/^jobs:$/mu))
  .split(/^ {2}(?=[a-z0-9-]+:$)/mu)
  .slice(1);
const jobName = (block) => /^([a-z0-9-]+):$/mu.exec(block)?.[1];
const jobCondition = (block) => /^ {4}if: (.*)$/mu.exec(block)?.[1] ?? "";
const jobBlock = (name) => {
  const block = jobBlocks.find((candidate) => jobName(candidate) === name);
  assert.ok(block !== undefined, `no job named ${name}`);
  return block;
};
const ciStatusNeeds =
  /^ {2}ci-status:\n(?:.*\n)*? {4}needs: \[(?<list>[^\]]*)\]$/mu
    .exec(ciWorkflow)
    ?.groups?.list?.split(/,\s*/u);

test("pr-require-checks.yml does not trigger on issues or run retired intake-label-needs-triage", () => {
  assert.doesNotMatch(ciWorkflow, /^ {2}issues:$/mu);
  assert.doesNotMatch(ciWorkflow, /^ {2}intake-label-needs-triage:$/mu);
  assert.doesNotMatch(ciWorkflow, /intake-label-needs-triage/u);
});

const mergeGroupContext = {
  github: {
    event_name: "merge_group",
    repository: "melodic-software/ci-workflows",
    workflow: "pr-require-checks",
    run_id: "42",
    event: {
      action: "checks_requested",
      merge_group: {
        head_ref:
          "refs/heads/gh-readonly-queue/main/pr-7-0123456789abcdef0123456789abcdef01234567",
        head_sha: "1".repeat(40),
        base_sha: "2".repeat(40),
      },
    },
  },
};

test("pr-require-checks.yml runs on merge_group checks_requested only", () => {
  assert.match(
    ciWorkflow,
    /^ {2}merge_group:\n {4}types: \[checks_requested\]$/mu,
  );
});

test("on merge_group every aggregated lane and ci-status run in full", () => {
  const needs = ciStatusNeeds ?? [];
  assert.ok(needs.length > 0, "ci-status has no needs list");
  const relevant = JSON.stringify(
    Object.fromEntries(
      [...ciWorkflow.matchAll(/\['(?<group>[a-z-]+)'\] != 'false'/gu)].map(
        (match) => [match.groups.group, "true"],
      ),
    ),
  );
  const contexts = {
    ...mergeGroupContext,
    needs: {
      "detect-changes": { outputs: { results: relevant, skipped: "" } },
    },
  };
  const gated = [];
  for (const name of [...needs, "ci-status"]) {
    if (evaluate(jobCondition(jobBlock(name)), contexts) !== true) {
      gated.push(name);
    }
  }
  assert.deepEqual(gated, []);
});

test("on merge_group the advisory lanes stay off and no run shares a group", () => {
  const group = /^concurrency:\n {2}group: >-\n(?<value>(?: {4}.*\n)+)/mu.exec(
    ciWorkflow,
  ).groups.value;
  assert.equal(evaluate(group, mergeGroupContext), "pr-require-checks-42");
  const reviewWorkflow = parseWorkflow(
    fs.readFileSync(
      path.join(
        repositoryRoot,
        ".github",
        "workflows",
        "on-pull-request-review.yml",
      ),
      "utf8",
    ),
  );
  assert.equal(
    "merge_group" in (reviewWorkflow.on ?? {}),
    false,
    "on-pull-request-review.yml must stay off merge_group",
  );
});

test("the advisory lanes stay out of ci-status", () => {
  assert.ok(ciStatusNeeds !== undefined, "ci-status has no needs list");
  for (const job of ["pr-pipeline"]) {
    assert.doesNotMatch(ciWorkflow, new RegExp(`^ {2}${job}:$`, "mu"));
    assert.ok(!ciStatusNeeds.includes(job), `ci-status waits on ${job}`);
    assert.doesNotMatch(ciWorkflow, new RegExp(`needs\\.${job}\\.result`, "u"));
  }
});

test("on-pull-request-review.yml scopes concurrency after eligibility, drops dead pull_request_target, and runs resolve-dispatch-head only on workflow_dispatch", async () => {
  const { pathToFileURL } = require("node:url");
  const { evaluateReviewTrigger } = await import(
    pathToFileURL(
      path.join(
        repositoryRoot,
        ".github/actions/resolve-pr-review-trigger/resolve.mjs",
      ),
    ).href
  );
  const reviewWorkflow = parseWorkflow(
    fs.readFileSync(
      path.join(
        repositoryRoot,
        ".github",
        "workflows",
        "on-pull-request-review.yml",
      ),
      "utf8",
    ),
  );
  assert.equal(reviewWorkflow.concurrency, undefined);
  const reviewJob = reviewWorkflow.jobs?.["review-pull-request"];
  assert.ok(reviewJob);
  assert.equal(reviewJob.concurrency?.["cancel-in-progress"], true);
  assert.match(
    String(reviewJob.concurrency?.group ?? ""),
    /needs\.resolve-dispatch-head\.outputs\.pr-number \|\| github\.event\.pull_request\.number/u,
  );
  assert.equal(
    reviewJob.uses,
    "melodic-software/ci-workflows/.github/workflows/review-pull-request.yml@main",
  );
  assert.match(
    String(reviewJob.with?.["options-json"] ?? ""),
    /"config-path":"automation\.json"/u,
  );
  assert.equal(
    reviewWorkflow.jobs?.["verify-trigger"]?.uses,
    "melodic-software/ci-workflows/.github/workflows/verify-trigger.yml@main",
  );
  assert.ok(reviewWorkflow.on?.pull_request?.types?.includes("edited"));
  assert.equal(reviewWorkflow.on?.pull_request_target, undefined);
  assert.equal(
    reviewWorkflow.on?.workflow_dispatch?.inputs?.["head-sha"]?.required,
    false,
  );
  const resolveJob = reviewWorkflow.jobs?.["resolve-dispatch-head"];
  assert.ok(resolveJob);
  assert.equal(resolveJob["runs-on"], "ubuntu-slim");
  assert.match(
    String(resolveJob.if ?? ""),
    /github\.event_name == 'workflow_dispatch'/u,
  );
  assert.equal(
    resolveJob.steps?.[0]?.uses,
    "$/" + ".github/actions/resolve-pr-review-trigger",
  );
  assert.equal(
    reviewJob.with?.["pr-number"],
    `\${{ needs.resolve-dispatch-head.outputs.pr-number || github.event.pull_request.number }}`,
  );
  assert.equal(
    reviewJob.with?.["head-sha"],
    `\${{ needs.resolve-dispatch-head.outputs.head-sha || github.event.pull_request.head.sha }}`,
  );
  assert.match(
    String(reviewJob.if ?? ""),
    /always\(\) && !cancelled\(\) && \(needs\.resolve-dispatch-head\.outputs\.proceed == 'true'/u,
  );

  const prEdited = (changes) =>
    evaluateReviewTrigger({
      eventName: "pull_request",
      ref: "refs/heads/feat",
      repository: "melodic-software/ci-workflows",
      repositoryId: "1",
      payload: {
        action: "edited",
        changes,
        sender: { login: "kyle-sexton" },
        pull_request: {
          number: 42,
          draft: false,
          labels: [],
          user: { login: "kyle-sexton" },
          head: {
            ref: "feat",
            sha: "a".repeat(40),
            repo: { full_name: "melodic-software/ci-workflows", id: 1 },
          },
        },
      },
    });
  assert.equal(prEdited({}).proceed, false);
  assert.equal(prEdited({ base: { ref: { from: "main" } } }).proceed, true);

  assert.equal(
    evaluateReviewTrigger({
      eventName: "pull_request",
      repository: "melodic-software/ci-workflows",
      repositoryId: "1",
      payload: {
        action: "opened",
        sender: { login: "dependabot[bot]" },
        pull_request: {
          number: 43,
          draft: false,
          labels: [],
          user: { login: "dependabot[bot]" },
          head: {
            ref: "dependabot/npm/a",
            sha: "b".repeat(40),
            repo: { full_name: "melodic-software/ci-workflows", id: 1 },
          },
        },
      },
    }).proceed,
    false,
  );
  assert.equal(
    evaluateReviewTrigger({
      eventName: "pull_request_target",
      repository: "melodic-software/ci-workflows",
      repositoryId: "1",
      payload: {
        action: "opened",
        sender: { login: "dependabot[bot]" },
        pull_request: {
          number: 43,
          draft: false,
          labels: [],
          user: { login: "dependabot[bot]" },
          head: {
            ref: "dependabot/npm/a",
            sha: "b".repeat(40),
            repo: { full_name: "melodic-software/ci-workflows", id: 1 },
          },
        },
      },
    }).proceed,
    true,
  );
  assert.equal(
    evaluateReviewTrigger({
      eventName: "workflow_dispatch",
      ref: "refs/heads/main",
      verifyProceed: "true",
      inputPrNumber: "99",
    }).needsHeadLookup,
    true,
  );
  assert.equal(
    evaluateReviewTrigger({
      eventName: "workflow_dispatch",
      ref: "refs/heads/main",
      verifyProceed: "false",
      inputPrNumber: "99",
    }).proceed,
    false,
  );
});

test("every job except ci-status carries the contract-only gate", () => {
  const ungated = [];
  for (const block of jobBlocks) {
    const name = jobName(block);
    if (name === undefined || name === "ci-status") {
      continue;
    }
    if (!jobCondition(block).includes(CONTRACT_ONLY_GATE)) {
      ungated.push(name);
    }
  }
  assert.deepEqual(ungated, []);
  const ciStatusBlock = jobBlocks.find((block) => /^ci-status:$/mu.test(block));
  assert.ok(ciStatusBlock !== undefined);
  assert.ok(!ciStatusBlock.includes(CONTRACT_ONLY_GATE));
});

test("the ci-status contract-only default matches every job gate", () => {
  const defaultBlock =
    /^ {2}contract-only:[\s\S]*?^ {4}default: >-\n(?<value>(?: {6}.*\n)+)/mu.exec(
      ciStatusAction,
    );
  assert.ok(
    defaultBlock !== null,
    "ci-status action.yml has no folded contract-only default",
  );
  const actionDefault = normalizeExpression(defaultBlock.groups.value);
  assert.equal(actionDefault, normalizeExpression(CONTRACT_ONLY_PREDICATE));

  let compared = 0;
  for (const block of jobBlocks) {
    const name = jobName(block);
    if (name === undefined || name === "ci-status") {
      continue;
    }
    const body = /^ {4}if: \$\{\{ (?<body>.*) \}\}$/mu.exec(block)?.groups
      ?.body;
    assert.ok(body !== undefined, `job ${name} has no inline if:`);
    const condition = body.replace(
      /^(?:github\.event_name [!=]= '[a-z_]+' && )+/u,
      "",
    );
    const gate = condition.startsWith(CONTRACT_ONLY_GATE)
      ? CONTRACT_ONLY_GATE
      : condition;
    assert.equal(
      normalizeExpression(gate),
      actionDefault,
      `job ${name} gates on an expression the composite default does not match`,
    );
    compared += 1;
  }
  assert.ok(compared > 0);
});

const ciStatusCompositePath = path.join(
  repositoryRoot,
  ".github",
  "actions",
  "pr-require-checks/report-ci-status",
  "action.yml",
);
const ciStatusComposite = fs.readFileSync(ciStatusCompositePath, "utf8");
const compositeSteps = ciStatusComposite
  .slice(ciStatusComposite.search(/^ {2}steps:$/mu))
  .split(/^ {4}- /mu)
  .slice(1);
const compositeStep = (uses) => {
  const step = compositeSteps.find((candidate) =>
    candidate.includes(`uses: $/.github/actions/pr-require-checks/${uses}\n`),
  );
  assert.ok(
    step !== undefined,
    `the report-ci-status composite has no ${uses} step`,
  );
  return step;
};
const foldedValue = (block, key) => {
  const match = new RegExp(
    `^ +${key}: >-\\n(?<value>(?: {10}.*\\n)+)`,
    "mu",
  ).exec(block);
  assert.ok(match !== null, `no folded ${key}`);
  return match.groups.value;
};

test("the ci-status job runs the report-ci-status composite from this commit", () => {
  const ciStatusJob = ciWorkflow.slice(ciWorkflow.search(/^ {2}ci-status:$/mu));
  assert.match(ciStatusJob, /^ {6}statuses: write$/mu);
  assert.match(ciStatusJob, /^ {6}pull-requests: write$/mu);
  assert.match(ciStatusJob, /^ {6}actions: write$/mu);
  assert.match(
    ciStatusJob,
    /^ {8}uses: \$\/\.github\/actions\/pr-require-checks\/report-ci-status$/mu,
  );
  assert.doesNotMatch(
    ciStatusJob,
    /pr-require-checks\/(?:check-contract|aggregate-results)/u,
  );
  assert.match(
    ciStatusJob,
    /^ {10}options-json: '.*"treat-skipped-as":"pass".*'$/mu,
  );
  const reportStep =
    /^ {6}- name: (?<name>.+)\n {8}id: (?<id>[a-z-]+)\n {8}uses: \$\/\.github\/actions\/pr-require-checks\/report-ci-status$/mu.exec(
      ciStatusJob,
    )?.groups;
  assert.equal(reportStep?.name, "Aggregate lane results");
  assert.match(
    ciStatusJob,
    new RegExp(`^ {10}step-name: ${reportStep.name}$`, "mu"),
  );
  const afterReport = ciStatusJob.slice(
    ciStatusJob.indexOf("pr-require-checks/report-ci-status\n"),
  );
  assert.match(
    afterReport,
    new RegExp(
      String.raw`^ {8}if: \$\{\{ !cancelled\(\) && \(steps\.${reportStep.id}\.outputs\.contract != 'success' \|\| steps\.${reportStep.id}\.outputs\.draft != 'success'\) \}\}\n {8}run: \|\n(?: {10}.*\n)*? {10}exit 1$`,
      "mu",
    ),
  );

  const timeoutMinutes = Number(
    /^ {4}timeout-minutes: (?<minutes>\d+)$/mu.exec(ciStatusJob)?.groups
      ?.minutes,
  );
  assert.ok(
    Number.isInteger(timeoutMinutes),
    "ci-status has no timeout-minutes",
  );
  assert.doesNotMatch(
    ciStatusJob,
    /"yield-wait-seconds"/u,
    "ci-status must not hold runners with yield-wait-seconds: 420",
  );
  assert.ok(
    ciStatusNeeds.includes("check-managed-files"),
    "ci-status must wait on check-managed-files",
  );
  assert.match(
    ciStatusJob,
    /needs\.check-managed-files\.result/u,
    "ci-status results must include check-managed-files",
  );
  const aggAction = parseWorkflow(ciStatusAction);
  assert.equal(aggAction.runs.steps.length, 2);
  assert.equal(aggAction.runs.steps[0].env.RERUN_SIBLINGS_DEFER, "true");
  assert.equal(aggAction.runs.steps[1].env.RERUN_SIBLINGS_ONLY, "true");
});

test("the report-ci-status composite runs the contract, then the draft policy, then the aggregation", () => {
  const contract = ciStatusComposite.indexOf(
    "uses: $/.github/actions/pr-require-checks/check-contract\n",
  );
  const draft = ciStatusComposite.indexOf(
    'run: bash "$GITHUB_ACTION_PATH/draft.sh"',
  );
  const aggregate = ciStatusComposite.indexOf(
    "uses: $/.github/actions/pr-require-checks/aggregate-results\n",
  );
  assert.ok(contract !== -1 && draft !== -1 && aggregate !== -1);
  assert.ok(contract < draft && draft < aggregate);

  const contractStep = compositeStep("check-contract");
  const draftStep = compositeSteps.find((step) => step.includes("draft.sh"));
  assert.ok(draftStep !== undefined);
  for (const [step, id] of [
    [contractStep, "contract"],
    [draftStep, "draft"],
  ]) {
    assert.doesNotMatch(step, /^ {6}if:/mu);
    assert.match(step, /^ {6}continue-on-error: true$/mu);
    assert.match(step, new RegExp(`^ {6}id: ${id}$`, "mu"));
    assert.match(
      ciStatusComposite,
      new RegExp(
        String.raw`^ {2}${id}:\n(?: {4}.*\n)*? {4}value: \$\{\{ steps\.${id}\.outcome \}\}$`,
        "mu",
      ),
    );
  }
  const aggregateStep = compositeStep("aggregate-results");
  assert.match(aggregateStep, /^ {6}if: \$\{\{ !cancelled\(\) \}\}$/mu);
  assert.match(
    aggregateStep,
    /^ {8}options-json: \$\{\{ steps\.aggregate-options\.outputs\.options-json \}\}$/mu,
  );
  const buildOptionsStep = compositeSteps.find((step) =>
    step.includes("build-aggregate-options.sh"),
  );
  assert.ok(buildOptionsStep !== undefined);
  assert.match(buildOptionsStep, /^ {6}if: \$\{\{ !cancelled\(\) \}\}$/mu);
  assert.match(
    ciStatusComposite,
    /^ {2}draft:\n(?: {4}.*\n)*? {4}default: allow$/mu,
  );
  assert.match(
    ciStatusComposite,
    /^ {2}options-json:\n(?: {4}.*\n)*? {4}default: '\{\}'$/mu,
  );
});

test("the report-ci-status composite's contract-only copies match the aggregation default", () => {
  const draftStep = compositeSteps.find((step) => step.includes("draft.sh"));
  assert.ok(draftStep !== undefined);
  assert.equal(
    normalizeExpression(foldedValue(draftStep, "CONTRACT_ONLY")),
    normalizeExpression(CONTRACT_ONLY_PREDICATE),
  );
  const buildOptionsStep = compositeSteps.find((step) =>
    step.includes("build-aggregate-options.sh"),
  );
  assert.ok(buildOptionsStep !== undefined);
  assert.equal(
    normalizeExpression(foldedValue(buildOptionsStep, "CONTRACT_ONLY")),
    normalizeExpression(CONTRACT_ONLY_PREDICATE),
  );
});

function runBuildAggregateOptions({
  contractOnly,
  jobStatus = "success",
  contract,
  draft,
  readAt = "2026-11-19T12:00:00Z",
  yieldWait = "420",
  rerunSiblings = "true",
  stepName = "Aggregate lane results",
  aliasJobs = "",
}) {
  const dir = makeTemporaryDirectory("report-aggregate-opts-");
  const out = path.join(dir, "github-output");
  fs.writeFileSync(out, "");
  const script = path.join(
    repositoryRoot,
    ".github",
    "actions",
    "pr-require-checks",
    "report-ci-status",
    "build-aggregate-options.sh",
  );
  execFileSync("bash", [script], {
    env: {
      PATH: process.env.PATH,
      GITHUB_OUTPUT: out,
      AGGREGATE_BASE_JSON: JSON.stringify({
        "rerun-contract-only-siblings": rerunSiblings,
        "yield-wait-seconds": yieldWait,
        "step-name": stepName,
        "alias-jobs": aliasJobs,
      }),
      CONTRACT_ONLY: String(contractOnly),
      JOB_STATUS: jobStatus,
      CONTRACT_OUTCOME: contract,
      DRAFT_OUTCOME: draft,
      CONTRACT_READ_AT: readAt,
    },
    encoding: "utf8",
  });
  const line = fs
    .readFileSync(out, "utf8")
    .split("\n")
    .find((entry) => entry.startsWith("options-json="));
  assert.ok(line, "build-aggregate-options.sh must emit options-json");
  return JSON.parse(line.slice("options-json=".length));
}

test("the report-ci-status composite passes alias-jobs to the aggregation", () => {
  const resolveStep = compositeSteps.find((step) =>
    step.includes("resolve-options.sh"),
  );
  assert.ok(resolveStep !== undefined);
  assert.match(
    resolveStep,
    /^ {8}OPTIONS_JSON: \$\{\{ inputs\.options-json \}\}$/mu,
  );
  const built = runBuildAggregateOptions({
    contractOnly: false,
    contract: "success",
    draft: "success",
    aliasJobs: "Legacy Gate\nExtra Gate",
  });
  assert.equal(built["alias-jobs"], "Legacy Gate\nExtra Gate");
  assert.equal(built["yield-to-full-run"], "true");
  assert.equal(built["carry-forward-wait-seconds"], "0");
});

test("the report-ci-status composite drops the hold only on a failed contract-only run", () => {
  const buildOptionsStep = compositeSteps.find((step) =>
    step.includes("build-aggregate-options.sh"),
  );
  const contractOnlyExpr = foldedValue(buildOptionsStep, "CONTRACT_ONLY");
  const event = (action) => ({
    action,
    pull_request: { head: { repo: { full_name: "o/r" } } },
  });
  const holdFor = ({ action, jobStatus = "success", contract, draft }) => {
    const isContractOnly = evaluate(contractOnlyExpr, {
      github: { repository: "o/r", event: event(action) },
    });
    return runBuildAggregateOptions({
      contractOnly: isContractOnly,
      jobStatus,
      contract,
      draft,
      yieldWait: "420",
    })["yield-wait-seconds"];
  };
  assert.equal(
    holdFor({ action: "labeled", contract: "failure", draft: "skipped" }),
    "0",
  );
  assert.equal(
    holdFor({ action: "unlabeled", contract: "success", draft: "failure" }),
    "0",
  );
  assert.equal(
    holdFor({
      action: "edited",
      jobStatus: "failure",
      contract: "success",
      draft: "success",
    }),
    "0",
  );
  assert.equal(
    holdFor({ action: "labeled", contract: "success", draft: "success" }),
    "420",
  );
  assert.equal(
    holdFor({ action: "synchronize", contract: "failure", draft: "skipped" }),
    "420",
  );
});

test("the report-ci-status composite limits sibling re-runs to after a failed contract read", () => {
  const resolveStep = compositeSteps.find((step) =>
    step.includes("resolve-options.sh"),
  );
  assert.ok(resolveStep !== undefined);
  assert.match(
    resolveStep,
    /^ {8}OPTIONS_JSON: \$\{\{ inputs\.options-json \}\}$/mu,
  );
  const readStep = compositeSteps.find((step) =>
    /^ {6}id: contract-read$/mu.test(step),
  );
  assert.ok(readStep !== undefined, "no contract-read step");
  assert.match(readStep, /^ {6}continue-on-error: true$/mu);
  assert.ok(
    ciStatusComposite.indexOf("id: contract-read\n") <
      ciStatusComposite.indexOf("id: contract\n"),
    "the read time is recorded after the contract step",
  );
  const createdAfterFor = (contract) =>
    runBuildAggregateOptions({
      contractOnly: false,
      contract,
      draft: "success",
      readAt: "2026-11-19T12:00:00Z",
    })["rerun-created-after"];
  assert.equal(
    createdAfterFor("failure"),
    "2026-11-19T12:00:00Z",
    "a failed contract limits re-runs to siblings created after its read",
  );
  assert.equal(
    createdAfterFor("success"),
    "",
    "a passing contract re-runs every candidate",
  );
});

test("pr-require-checks.yml consolidates the hygiene composites into the checks reusable", () => {
  assert.match(ciWorkflow, /^ {2}pr-run-checks:$/mu);
  assert.match(
    ciWorkflow,
    /^ {4}uses: \$\/\.github\/workflows\/run-checks\.yml$/mu,
  );

  // A called workflow cannot elevate permissions, so the caller grants pull-requests: read
  // (https://docs.github.com/en/actions/how-tos/reuse-automations/reuse-workflows).
  const checksJob = ciWorkflow.slice(
    ciWorkflow.search(/^ {2}pr-run-checks:$/mu),
    ciWorkflow.search(/^ {2}check-managed-files:$/mu),
  );
  assert.match(checksJob, /^ {6}contents: read$/mu);
  assert.match(checksJob, /^ {6}pull-requests: read$/mu);
  assert.match(checksJob, /^ {6}runner: ubuntu-24\.04$/mu);
  const automationConfig = JSON.parse(
    fs.readFileSync(path.join(repositoryRoot, "automation.json"), "utf8"),
  );
  assert.equal(automationConfig.checks?.runChecks?.commentLint, true);
  assert.equal(automationConfig.checks?.runChecks?.biome, false);

  for (const job of [
    "hygiene",
    "editorconfig",
    "exec-bit",
    "machine-specific-paths",
    "eol-renormalize",
    "comment-hygiene",
    "typos",
    "gitleaks",
    "markdown",
    "links",
    "psscriptanalyzer",
    "check-markdown-references",
    "check-python",
    "biome",
    "check-dotnet",
    "actionlint",
    "check-schemas",
    "check-workflow-naming",
    "shfmt",
    "zizmor-fleet-check",
  ]) {
    assert.doesNotMatch(ciWorkflow, new RegExp(`^ {2}${job}:$`, "mu"));
  }

  assert.match(ciWorkflow, /^ {4}needs: \[[^\n]*\bpr-run-checks\b[^\n]*\]$/mu);
  assert.match(
    ciWorkflow,
    /^ {10}results: [^\n]*\$\{\{ needs\.pr-run-checks\.result \}\}[^\n]*$/mu,
  );
  for (const lane of [
    "hygiene",
    "editorconfig",
    "exec-bit",
    "comment-hygiene",
    "typos",
    "gitleaks",
    "markdown",
    "links",
  ]) {
    assert.doesNotMatch(
      ciWorkflow,
      new RegExp(`needs\\.${lane}\\.result`, "u"),
    );
  }

  const flattenSteps = (steps) =>
    (Array.isArray(steps) ? steps : []).flatMap((step) =>
      Array.isArray(step?.parallel) ? flattenSteps(step.parallel) : [step],
    );
  const testContractsWorkflow = fs.readFileSync(
    path.join(repositoryRoot, ".github", "workflows", "_pr-test-contracts.yml"),
    "utf8",
  );
  const parsedCiWorkflow = parseWorkflow(ciWorkflow);
  const parsedTestContracts = parseWorkflow(testContractsWorkflow);
  assert.equal(
    parsedCiWorkflow.jobs?.["test-contracts"]?.uses,
    "$/" + ".github/workflows/_pr-test-contracts.yml",
  );
  const allSteps = [
    ...Object.values(parsedCiWorkflow.jobs ?? {}),
    ...Object.values(parsedTestContracts.jobs ?? {}),
  ].flatMap((job) => flattenSteps(job?.steps));
  assert.ok(
    allSteps.some(
      (step) =>
        typeof step?.run === "string" &&
        step.run.trim() ===
          "bash .github/actions/check-comment-markers/superset-test.sh",
    ),
    "pr-require-checks.yml (via _pr-test-contracts.yml) must run check-comment-markers/superset-test.sh as a job step",
  );
});

function yamlFilesUnder(directory) {
  return execFileSync("git", ["-C", directory, "ls-files", "-z"], {
    encoding: "utf8",
  })
    .split("\0")
    .filter((file) => /\.ya?ml$/u.test(file))
    .map((file) => path.join(directory, file))
    .sort();
}

const movingLabels = /\b(?:ubuntu|windows)-latest\b/u;

test("the label check reads tracked files, not packages installed under .github", () => {
  const root = makeTemporaryDirectory("ci-fanout-labels-");
  for (const file of [
    ".github/workflows/tracked.yml",
    ".github/actions/pkg/node_modules/dep/.github/workflows/ci.yml",
  ]) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), "runs-on: ubuntu-latest\n");
  }
  execFileSync("git", ["-C", root, "init", "-q"]);
  execFileSync("git", ["-C", root, "add", ".github/workflows/tracked.yml"]);
  const githubRoot = path.join(root, ".github");
  const offenders = yamlFilesUnder(githubRoot)
    .filter((file) => movingLabels.test(fs.readFileSync(file, "utf8")))
    .map((file) => path.relative(githubRoot, file));
  assert.deepEqual(offenders, [path.join("workflows", "tracked.yml")]);
});

test("hosted workflow contracts use explicit GA operating-system labels", () => {
  const githubRoot = path.join(repositoryRoot, ".github");
  const files = yamlFilesUnder(githubRoot);
  assert.ok(files.length > 0, "the .github tree must not be empty");
  for (const file of files) {
    assert.doesNotMatch(
      fs.readFileSync(file, "utf8"),
      movingLabels,
      `${path.relative(githubRoot, file)} uses a moving hosted image label`,
    );
  }
});

test("reusable workflows never recommend broad secret inheritance", () => {
  const workflowsRoot = path.join(repositoryRoot, ".github", "workflows");
  const files = yamlFilesUnder(workflowsRoot);
  assert.ok(files.length > 0, "the workflows directory must not be empty");
  for (const file of files) {
    assert.doesNotMatch(
      fs.readFileSync(file, "utf8"),
      /\bsecrets:\s*inherit\b/u,
      `${path.relative(workflowsRoot, file)} recommends broad secret inheritance`,
    );
  }
});

test("root CI runs this repository's own test suite in a gating lane", () => {
  const laneStart = ciWorkflow.indexOf("\n  test-contracts:");
  const laneEnd = ciWorkflow.indexOf("\n  pr-audit-workflows:");
  assert.ok(
    laneStart !== -1 && laneEnd > laneStart,
    "pr-require-checks.yml must declare the test-execution lane before the zizmor lane",
  );
  const lane = ciWorkflow.slice(laneStart, laneEnd);
  assert.match(lane, /uses: \$\/\.github\/workflows\/_pr-test-contracts\.yml/u);
  const childWorkflow = fs.readFileSync(
    path.join(repositoryRoot, ".github", "workflows", "_pr-test-contracts.yml"),
    "utf8",
  );
  assert.match(childWorkflow, /node --test \.github\/scripts\/\*\.test\.cjs/u);
  assert.match(
    childWorkflow,
    /bash \.github\/scripts\/osv-scan-guard\.test\.sh/u,
  );
  assert.match(ciWorkflow, /needs: \[[^\]]*test-contracts[^\]]*\]/u);
  assert.match(
    ciWorkflow,
    /^ {12}selector-contract:\n {14}\.github\/\*\*$/mu,
    "the lane's path filter must admit a .github/scripts change",
  );
  assert.match(
    childWorkflow,
    /- name: Check shell formatting\n {8}uses: \S+\/\.github\/actions\/shfmt\n {6}- /u,
    "shfmt must take no paths input, so its tracked-file discovery covers .github/scripts",
  );
});
