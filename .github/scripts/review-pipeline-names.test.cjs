"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { REVIEW_WORKFLOW_FILE } = require("../actions/automerge-dependabot/constants.cjs");
const { HOLD_LABELS } = require("../actions/automerge-dependabot/pull-facts.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const ROOT = path.join(__dirname, "..", "..");
const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");
const jobsOf = (file) => parseWorkflow(read(`.github/workflows/${file}`)).jobs;
const nameOfCall = (file, called) =>
  Object.values(jobsOf(file)).find(({ uses }) => uses?.includes(`/.github/workflows/${called}`))
    .name;

test("the review names in automation-core are the job names of the workflows", async () => {
  const names = await import("#automation-core/code-hosting");
  const caller = nameOfCall(names.REVIEW_CALLER_FILE, "review-pull-request.yml");
  const verdict = Object.values(jobsOf("review-pull-request.yml")).map(({ name }) => name);
  assert.equal(names.REVIEW_JOB_PREFIX, `${caller} / `);
  assert.ok(verdict.includes(names.PUBLISH_VERDICT_JOB_NAME));
  assert.equal(names.REVIEW_VERDICT_JOB_NAME, `${caller} / ${names.PUBLISH_VERDICT_JOB_NAME}`);
  const context = nameOfCall("review-pull-request.yml", "_resolve-pr-context.yml");
  const nested = Object.values(jobsOf("_resolve-pr-context.yml")).map(
    ({ name }) => `${caller} / ${context} / ${name}`,
  );
  assert.ok(nested.includes(names.RESOLVE_CONTEXT_CHECK_NAME));
  assert.equal(names.CI_STATUS_CHECK_NAME, jobsOf("pr-require-checks.yml")["ci-status"].name);
});

test("only a job after the context jobs counts as the review itself", async () => {
  const { isPostContextReviewJob, isReviewContextJob } = await import(
    "#automation-core/code-hosting"
  );
  for (const [name, context, review] of [
    ["Review Pull Request / Resolve PR Context", true, false],
    ["Review Pull Request / Resolve PR Context / Resolve", true, false],
    ["Review Pull Request / Resolve PR Contextual", false, true],
    ["Review Pull Request / Review Code / Run", false, true],
    ["Verify Trigger / Verify Trigger", false, false],
  ]) {
    assert.deepEqual([isReviewContextJob(name), isPostContextReviewJob(name)], [context, review]);
  }
});

test("copies of the review names and labels that cannot import the shared ones agree with them", async () => {
  const { CI_STATUS_CHECK_NAME, REVIEW_CALLER_FILE, REVIEW_CALLER_PATH } = await import(
    "#automation-core/code-hosting"
  );
  const { MERGE_HOLD_LABELS, PR_LABEL_POLICIES } = await import("#automation-core/work-tracking");
  assert.equal(REVIEW_WORKFLOW_FILE, REVIEW_CALLER_FILE);
  assert.ok(
    read(".github/actions/zizmor/check-review-trigger.cjs").includes(`"${REVIEW_CALLER_PATH}"`),
  );
  assert.ok(
    read(".github/actions/detect-earlier-pass/detect.mjs").includes(
      `GATE_JOB = "${CI_STATUS_CHECK_NAME}"`,
    ),
  );
  const byName = (a, b) => a.localeCompare(b);
  assert.deepEqual([...HOLD_LABELS].sort(byName), [...MERGE_HOLD_LABELS].sort(byName));

  const contract = read(".github/actions/pr-require-checks/check-contract/run.sh");
  const defaults = [...contract.matchAll(/^(?:DO_NOT_MERGE|HOLD)_LABEL="\$\{\w+:-([^}]+)\}"$/gmu)];
  assert.deepEqual(
    defaults.map(([, label]) => label).sort(byName),
    PR_LABEL_POLICIES.filter(({ blocks }) => blocks.includes("contract"))
      .map(({ label }) => label)
      .sort(byName),
  );
});
