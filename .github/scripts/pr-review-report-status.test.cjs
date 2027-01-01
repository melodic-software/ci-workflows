const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { evaluate, evaluateTemplate } = require("./actions-expression.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const readYaml = (relativePath) =>
  parseWorkflow(fs.readFileSync(path.join(__dirname, "..", relativePath), "utf8"));
const readWorkflow = (name) => readYaml(`workflows/${name}`);
const readAction = (name) => readYaml(`actions/${name}/action.yml`);

test("PR_REVIEW_STATUS_DISABLED leaves out a pass, never what withdraws one", () => {
  const { jobs } = readWorkflow("pr-review-report-status.yml");
  const lanes = { AUTOMATION_LANES_ENABLED: "true", AUTOMATION_LANES_REPO_ENABLED: "true" };
  const runs = (vars, event = {}, outcome = "") =>
    evaluate(jobs["report-review-status"].if, {
      vars: { ...lanes, ...vars },
      github: { event_name: "pull_request", event },
      inputs: { "review-outcome": outcome },
    });
  assert.equal(runs({}), true);
  assert.equal(runs({ PR_REVIEW_STATUS_DISABLED: "false" }), true);
  const queue = { workflow_run: { event: "merge_group" } };
  assert.equal(runs({}, queue), true);
  assert.equal(runs({ PR_REVIEW_STATUS_DISABLED: "true" }, queue), false);
  assert.equal(runs({ PR_REVIEW_STATUS_DISABLED: "true" }, {}, "pass"), false);
  for (const outcome of ["fail", "hold", "waiting", "unknown"]) {
    assert.equal(runs({ PR_REVIEW_STATUS_DISABLED: "true" }, {}, outcome), true, outcome);
  }
  const hold = { label: { name: "needs-human" } };
  assert.equal(runs({ PR_REVIEW_STATUS_DISABLED: "true" }, hold), true);
  assert.equal(
    runs({ PR_REVIEW_STATUS_DISABLED: "true", WORKFLOWS_DISABLED: "true" }, hold),
    false,
  );

  const skipped = { "report-review-status": { result: "skipped", outputs: {} } };
  assert.equal(evaluate(jobs["approve-merge"].if, { needs: skipped }), false);
});

test("the approval request waits only for a written hold and is withdrawn by the next review", () => {
  const { jobs } = readWorkflow("pr-review-report-status.yml");
  const approve = jobs["approve-merge"];
  const contexts = (result, environment) => ({
    github: { workflow: "PR Review" },
    needs: {
      "report-review-status": {
        result,
        outputs: { "approval-environment": environment, "pr-number": "7", sha: "abc" },
      },
      "resolve-review-trigger": { outputs: { "pr-number": "7" } },
    },
  });
  const waiting = contexts("success", "merge-approval");
  assert.equal(evaluate(approve.if, waiting), true);
  assert.equal(evaluate(approve.if, contexts("success", "")), false);
  assert.equal(evaluate(approve.if, contexts("failure", "merge-approval")), false);

  const reviewCaller = Object.values(readWorkflow("on-pull-request-review.yml").jobs).find(
    ({ uses }) => uses?.includes("/review-pull-request.yml"),
  );
  assert.equal(
    evaluateTemplate(approve.concurrency.group, waiting),
    evaluateTemplate(reviewCaller.concurrency.group, waiting),
  );
  assert.equal(reviewCaller.concurrency["cancel-in-progress"], true);
  assert.equal(
    approve.concurrency["cancel-in-progress"],
    false,
    "a late request must not stop the review of a newer commit",
  );
  assert.equal(approve.environment.deployment, false);
});

test("only a full review of a caller that names an environment asks for approval", () => {
  const { steps } = readAction("publish-pr-verdict").runs;
  const stepOf = (wanted) => steps.find(({ id }) => id === wanted);
  const asks = (stage, environment, status = "true") => {
    const outputs = { stage, "approval-environment": environment, "ctx-result": "success" };
    const isChecked = evaluate(stepOf("review-status").if, { steps: { opts: { outputs } } });
    const required = isChecked ? status : "";
    const known = { steps: { opts: { outputs }, "review-status": { outputs: { required } } } };
    assert.equal(
      evaluateTemplate(stepOf("publish").env.REVIEW_STATUS_REQUIRED, known),
      required,
      "the publish step learns whether the status is required",
    );
    return [isChecked, evaluate(stepOf("approval").if, known)];
  };
  assert.deepEqual(asks("all", "merge-approval"), [true, true]);
  assert.deepEqual(asks("all", "merge-approval", ""), [true, false]);
  assert.deepEqual(asks("security-review", "merge-approval"), [false, false]);
  assert.deepEqual(asks("all", ""), [true, false]);
  assert.equal(
    stepOf("approval").with["github-token"],
    `\${{ github.token }}`,
    "the lane token cannot read environments",
  );
});

test("an approval starts the merge only where the merge stage may merge", () => {
  const { jobs } = readWorkflow("pr-review-report-status.yml");
  const merge = jobs["merge-approved"];
  const starts = (allowed, state) =>
    evaluate(merge.if, {
      inputs: { "merge-after-approval": allowed },
      needs: { "record-approval": { outputs: { state } } },
    });
  assert.equal(starts("true", "success"), true);
  assert.equal(starts("false", "success"), false);
  assert.equal(starts("true", "failure"), false);
  assert.equal(starts("true", ""), false);
  assert.equal(
    evaluateTemplate(jobs["record-approval"].outputs.state, {
      steps: { status: { outputs: { state: "success" } } },
    }),
    "success",
  );
  assert.equal(merge.uses, "$/.github/workflows/merge-pull-request.yml");
  assert.equal(merge.with["pipeline-outcome"], "pass");

  const { outputs } = readWorkflow("review-pull-request.yml").on.workflow_call;
  const allowed = (stage, policy, branch) => {
    const known = { "run-auto-merge": stage, "merge-enabled": policy, "is-same-repo": branch };
    return evaluateTemplate(outputs["merge-after-approval"].value, {
      jobs: { "resolve-pr-context": { outputs: known } },
    });
  };
  assert.equal(allowed("true", "true", "true"), "true");
  assert.equal(allowed("false", "true", "true"), "false");
  assert.equal(allowed("true", "false", "true"), "false");
  assert.equal(allowed("true", "true", "false"), "false");
  assert.equal(allowed("", "", ""), "false");
});

test("the answer of an approval request is recorded, a withdrawn request is not", () => {
  const record = readWorkflow("pr-review-report-status.yml").jobs["record-approval"];
  const recorded = (result) => evaluate(record.if, { needs: { "approve-merge": { result } } });
  assert.deepEqual(["success", "failure", "cancelled", "skipped"].map(recorded), [
    true,
    true,
    false,
    false,
  ]);
  const needs = { "report-review-status": { outputs: { sha: "abc" } } };
  const report = readWorkflow("pr-review-report-status.yml").jobs["report-review-status"];
  assert.equal(
    evaluateTemplate(record.concurrency.group, { needs }),
    evaluateTemplate(report.concurrency.group, { inputs: { "head-sha": "abc" }, github: {} }),
  );
  for (const { concurrency } of [report, record]) {
    assert.deepEqual(
      [concurrency["cancel-in-progress"], concurrency.queue],
      [false, "max"],
      "reports on one commit run one after the other, or a success could follow a failure it never read",
    );
  }
});

test("a repository without the token service ends the report without a token", () => {
  const { jobs } = readWorkflow("pr-review-report-status.yml");
  for (const id of ["report-review-status", "record-approval"]) {
    const stepOf = (wanted) => jobs[id].steps.find(({ name }) => name === wanted);
    const mints = (state, url) =>
      evaluate(stepOf("Mint status token").if, {
        steps: { status: { outputs: { state } } },
        vars: { LANES_BROKER_URL: url },
      });
    assert.equal(mints("pending", "https://broker.example"), true, id);
    assert.equal(mints("pending", ""), false, id);
    assert.equal(mints("", "https://broker.example"), false, id);
    const withoutToken = { steps: { mint: { outputs: { token: "" } } } };
    assert.equal(evaluate(stepOf("Write review status").if, withoutToken), false, id);
  }
});
