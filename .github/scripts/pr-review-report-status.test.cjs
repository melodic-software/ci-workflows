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
  const paused = { WORKFLOWS_DISABLED: "true" };
  assert.equal(runs(paused, hold), true, "a new hold withdraws the success of a pause");

  const github = (event_name, event) => ({ event_name, event });
  const pausedRun = (event_name, event, more = {}) =>
    evaluate(jobs["report-review-status"].if, {
      vars: { ...lanes, WORKFLOWS_DISABLED: "true", ...more },
      github: github(event_name, event),
      inputs: { "review-outcome": "" },
    });
  const pullRequest = { workflow_run: { event: "pull_request" } };
  assert.equal(pausedRun("workflow_run", pullRequest), true);
  assert.equal(pausedRun("workflow_run", queue), true);
  assert.equal(pausedRun("workflow_run", queue, { PR_REVIEW_STATUS_DISABLED: "true" }), false);
  assert.equal(pausedRun("pull_request", hold), true);

  const skipped = { "report-review-status": { result: "skipped", outputs: {} } };
  assert.equal(evaluate(jobs["approve-merge"].if, { needs: skipped }), false);
});

test("the trigger workflow says when a status is due although no review starts", () => {
  const { value } = readWorkflow("pr-review-resolve-trigger.yml").on.workflow_call.outputs[
    "report-status"
  ];
  const isDue = (event, vars = {}) =>
    evaluateTemplate(value, {
      github: { event_name: event.workflow_run ? "workflow_run" : "pull_request", event },
      vars,
    });
  const runOf = (event, login = "maintainer", path = "") => ({
    workflow_run: { event, actor: { login }, path },
  });
  assert.equal(isDue({ label: { name: "needs-human" } }), "true");
  assert.equal(isDue({ label: { name: "documentation" } }), "false");
  assert.equal(isDue(runOf("merge_group")), "true");
  assert.equal(isDue(runOf("pull_request_review")), "true");
  assert.equal(isDue(runOf("pull_request", "sync[bot]")), "true");
  const ownRun = runOf("pull_request", "sync[bot]", ".github/workflows/on-pull-request-review.yml");
  for (const vars of [{}, { WORKFLOWS_DISABLED: "true" }, { PR_REVIEW_DISABLED: "true" }]) {
    assert.equal(isDue(ownRun, vars), "false", "the run of the review reported its own status");
  }
  assert.equal(isDue(runOf("pull_request")), "false");
  assert.equal(isDue(runOf("pull_request"), { WORKFLOWS_DISABLED: "true" }), "true");
  assert.equal(isDue(runOf("pull_request"), { PR_REVIEW_DISABLED: "true" }), "true");
  const paused = { WORKFLOWS_DISABLED: "true" };
  assert.equal(isDue({ label: { name: "needs-human" } }, paused), "true");
  assert.equal(isDue({ label: { name: "documentation" } }, paused), "false");
});

test("a start by hand runs only from main", () => {
  const { jobs, on } = readWorkflow("pr-review-resolve-trigger.yml");
  const callerJobs = readWorkflow("on-pull-request-review.yml").jobs;
  const startsFrom = (ref, switches) => {
    const context = {
      github: {
        event_name: "workflow_dispatch",
        ref,
        event: { repository: { default_branch: "main" } },
      },
      vars: {
        AUTOMATION_LANES_ENABLED: "true",
        AUTOMATION_LANES_REPO_ENABLED: "true",
        ...switches,
      },
    };
    const isDue = evaluateTemplate(on.workflow_call.outputs["report-status"].value, context);
    const needs = {
      "resolve-review-trigger": { outputs: { "report-status": isDue } },
      "review-pull-request": { outputs: { "pipeline-outcome": "" } },
    };
    return {
      resolves: evaluate(jobs["resolve-dispatch-review"].if, context),
      reports: evaluate(callerJobs["report-review-status"].if, { ...context, needs }),
    };
  };
  for (const reviews of ["true", "false"]) {
    for (const workflows of ["true", "false"]) {
      const switches = { PR_REVIEW_DISABLED: reviews, WORKFLOWS_DISABLED: workflows };
      const label = JSON.stringify(switches);
      for (const ref of ["refs/heads/feature", "refs/heads/main-2", "refs/tags/main"]) {
        assert.deepEqual(startsFrom(ref, switches), { resolves: false, reports: false }, label);
      }
      const reports = reviews === "true" || workflows === "true";
      assert.deepEqual(startsFrom("refs/heads/main", switches), { resolves: true, reports }, label);
    }
  }
});

test("PR_REVIEW_DISABLED starts no AI review, whatever the trigger says", () => {
  const { value } = readWorkflow("pr-review-resolve-trigger.yml").on.workflow_call.outputs.proceed;
  const ids = [
    "resolve-review-trigger",
    "resolve-workflow-run-review",
    "resolve-dependabot-review",
    "resolve-dispatch-review",
  ];
  for (const started of ids) {
    const jobs = Object.fromEntries(
      ids.map((id) => [id, { outputs: { proceed: id === started ? "true" : "" } }]),
    );
    const starts = (vars) => evaluateTemplate(value, { jobs, vars });
    assert.equal(starts({}), "true", started);
    assert.equal(starts({ PR_REVIEW_DISABLED: "false" }), "true", started);
    assert.equal(starts({ PR_REVIEW_DISABLED: "true" }), "false", started);
  }
});

test("PR_REVIEW_STATUS_DISABLED leaves out the success of an unreviewed change, never what blocks", async () => {
  const { describeUnreviewed } = await import("#automation-core/types");
  const { steps } = readWorkflow("pr-review-report-status.yml").jobs["report-review-status"];
  const mint = steps.find(({ id }) => id === "mint");
  const writes = (state, description, disabled) =>
    evaluate(mint.if, {
      steps: { status: { outputs: { state, description } } },
      vars: { PR_REVIEW_STATUS_DISABLED: disabled },
    });
  const unreviewed = describeUnreviewed("AI review is down");
  assert.equal(writes("success", unreviewed, ""), true);
  assert.equal(writes("success", unreviewed, "true"), false);
  assert.equal(writes("pending", unreviewed, "true"), true);
  assert.equal(writes("success", "No review needed: release pull request", "true"), true);
  assert.equal(writes("", "", ""), false);
  const resolve = steps.find(({ id }) => id === "status");
  const passed = (vars) => evaluateTemplate(resolve.with["no-review"], { vars });
  assert.equal(passed({}), "");
  assert.equal(passed({ WORKFLOWS_DISABLED: "true" }), "paused");
  assert.equal(passed({ PR_REVIEW_DISABLED: "true", WORKFLOWS_DISABLED: "true" }), "off");
});

test("a submitted or dismissed review writes a status and starts no AI review", () => {
  const { jobs, on } = readWorkflow("pr-review-resolve-trigger.yml");
  const outputs = on.workflow_call.outputs;
  const caller = readWorkflow("on-pull-request-review.yml").jobs;
  for (const login of ["maintainer", "melodic-automation-lanes[bot]"]) {
    for (const conclusion of ["skipped", "success"]) {
      const workflow_run = {
        event: "pull_request_review",
        conclusion,
        actor: { login },
        head_repository: { full_name: "acme/app" },
      };
      const context = {
        github: {
          event_name: "workflow_run",
          repository: "acme/app",
          ref: "refs/heads/main",
          event: { workflow_run, repository: { default_branch: "main" } },
        },
        vars: {
          AUTOMATION_LANES_ENABLED: "true",
          AUTOMATION_LANES_REPO_ENABLED: "true",
          DEPENDABOT_REVIEW_ENABLED: "true",
        },
      };
      const label = `${login} ${conclusion}`;
      const started = Object.keys(jobs).filter((id) => evaluate(jobs[id].if, context));
      assert.deepEqual(started, [], label);
      const skipped = Object.fromEntries(Object.keys(jobs).map((id) => [id, { outputs: {} }]));
      const read = (name) => evaluateTemplate(outputs[name].value, { ...context, jobs: skipped });
      const needs = {
        "resolve-review-trigger": {
          outputs: { proceed: read("proceed"), "report-status": read("report-status") },
        },
        "review-pull-request": { outputs: {} },
      };
      assert.equal(evaluate(caller["review-pull-request"].if, { ...context, needs }), false, label);
      assert.equal(evaluate(caller["report-review-status"].if, { ...context, needs }), true, label);
    }
  }
});

test("an approving review starts the merge, and requested changes with a text fail the run", async () => {
  const { CHANGES_REQUESTED_JOB_NAME } = await import(
    "../actions/resolve-review-status/approving-review.mjs"
  );
  const { jobs } = readWorkflow("pr-review-report-status.yml");
  assert.equal(jobs["report-requested-changes"].name, CHANGES_REQUESTED_JOB_NAME);
  const context = (outputs, result = "success") => ({
    inputs: { "merge-after-approval": "false" },
    needs: {
      "report-review-status": { result, outputs },
      "record-approval": { result: "skipped", outputs: {} },
    },
  });
  const starts = (id, ...given) => evaluate(jobs[id].if, context(...given));
  const none = { "approval-environment": "", "start-merge": "", "changes-requested": "" };
  const approved = { ...none, "start-merge": "true" };
  const requested = { ...none, "changes-requested": "true" };
  const ids = ["merge-approved", "report-requested-changes", "approve-merge"];
  const started = (...given) => ids.filter((id) => starts(id, ...given));
  assert.deepEqual(started(none), []);
  assert.deepEqual(started(approved), ["merge-approved"]);
  assert.deepEqual(started(approved, "failure"), [], "the status was not written");
  assert.deepEqual(started(requested), ["report-requested-changes"]);
  assert.deepEqual(started(requested, "failure"), []);
  assert.match(jobs["report-requested-changes"].steps[0].run, /\nexit 1\n?$/u);
  for (const name of ["start-merge", "changes-requested"]) {
    const outputs = { status: { outputs: { [name]: "true" } } };
    const output = jobs["report-review-status"].outputs[name];
    assert.equal(evaluateTemplate(output, { steps: outputs }), "true");
  }
});

test("a hold waits for an approving review only for a caller that asks for it", () => {
  const { steps } = readAction("publish-pr-verdict").runs;
  const check = steps.find(({ id }) => id === "approving-review");
  const request = steps.find(({ name }) => name === "Request a review of the held pull request");
  const checks = (option, required) =>
    evaluate(check.if, {
      steps: {
        opts: { outputs: { "approving-review": option } },
        "review-status": { outputs: { required } },
      },
    });
  assert.deepEqual(
    [checks("true", "true"), checks("true", ""), checks("", "true")],
    [true, false, false],
  );
  const requests = (waits) =>
    evaluate(request.if, { steps: { publish: { outputs: { "approving-review": waits } } } });
  assert.deepEqual([requests("true"), requests("")], [true, false]);
  assert.equal(request["continue-on-error"], true);
  const caller = readWorkflow("on-pull-request-review.yml").jobs["review-pull-request"];
  assert.doesNotMatch(caller.with["options-json"], /approving-review/u);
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

test("a repository without the token service writes no status, asks nobody and says so", () => {
  const { jobs } = readWorkflow("pr-review-report-status.yml");
  const [notice, status] = jobs["report-review-status"].steps;
  assert.match(notice.run, /^echo "::notice::.*LANES_BROKER_URL/u);
  const runs = (step, url) => evaluate(step.if, { vars: { LANES_BROKER_URL: url } });
  assert.deepEqual([runs(notice, ""), runs(status, "")], [true, false]);
  const url = "https://broker.example";
  assert.deepEqual([runs(notice, url), runs(status, url)], [false, true]);

  const needs = {
    "report-review-status": { result: "success", outputs: { "approval-environment": "" } },
  };
  assert.equal(evaluate(jobs["approve-merge"].if, { needs }), false);
});
