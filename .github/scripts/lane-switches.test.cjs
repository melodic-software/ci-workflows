"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { evaluate } = require("./actions-expression.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const WORKFLOWS = path.join(__dirname, "../workflows");
const LOCAL_WORKFLOW = "$/.github/workflows/";
const LANE_TOKEN = "$/.github/actions/request-lane-token";
const AGENT_STAGES = ["_execute-agent.yml", "_partitioned-agent-stage.yml"].map(
  (file) => `${LOCAL_WORKFLOW}${file}`,
);
const SWITCHES = ["AUTOMATION_LANES_ENABLED", "AUTOMATION_LANES_REPO_ENABLED"];
const BOTH_ON = Object.fromEntries(SWITCHES.map((name) => [name, "true"]));
const VALUES_THAT_MEAN_OFF = ["", "false", "1"];
const EVENTS = ["workflow_dispatch", "workflow_run", "schedule"];
const RUNS_AFTER_A_SKIPPED_JOB = /\b(?:always|cancelled|failure)\(\)/u;
const NO_OUTPUTS = new Proxy({}, { get: () => "" });

const readSources = () =>
  Object.fromEntries(
    fs
      .readdirSync(WORKFLOWS)
      .filter((file) => file.endsWith(".yml"))
      .map((file) => [file, fs.readFileSync(path.join(WORKFLOWS, file), "utf8")]),
  );
const needsOf = (job) => [job.needs ?? []].flat();
const stepsOf = (job) => job.steps ?? [];
const conditionOf = ({ if: condition = "true" }) => String(condition);
const startsAgent = (job) => AGENT_STAGES.includes(job.uses);
const requestsLaneToken = (step) => step.uses === LANE_TOKEN;
const testsSwitchInCondition = (job) => conditionOf(job).includes("vars.AUTOMATION_LANES_");

const isLane = ([file, { on, jobs }]) =>
  !file.startsWith("_") &&
  Object.hasOwn(on, "workflow_call") &&
  Object.values(jobs).some((job) => startsAgent(job) || stepsOf(job).some(requestsLaneToken));

const callsOf = ({ on }) =>
  EVENTS.flatMap((event) =>
    [undefined, "true"].map((passed) => ({
      github: { event_name: event, event: { workflow_run: { event: "push" } } },
      inputs: Object.fromEntries(
        Object.entries(on.workflow_call.inputs).map(([name, input]) => [
          name,
          passed ?? input.default ?? "",
        ]),
      ),
    })),
  );

const switchesInOneStep = (job, workflows) => {
  const steps = job.uses?.startsWith(LOCAL_WORKFLOW)
    ? Object.values(workflows[job.uses.slice(LOCAL_WORKFLOW.length)].jobs).flatMap(stepsOf)
    : stepsOf(job);
  return steps
    .map((step) => Object.values({ ...step.env, ...step.with }))
    .map((values) => SWITCHES.filter((name) => values.includes(`\${{ vars.${name} }}`)))
    .reduce((most, names) => (names.length > most.length ? names : most), []);
};

const untestedSwitches = (job, workflow, workflows) => {
  if (!testsSwitchInCondition(job)) {
    const tested = switchesInOneStep(job, workflows);
    return SWITCHES.filter((name) => !tested.includes(name));
  }
  const starts = (vars) =>
    callsOf(workflow).some((call) => Boolean(evaluate(conditionOf(job), { ...call, vars })));
  return SWITCHES.filter((name) =>
    VALUES_THAT_MEAN_OFF.some((value) => starts({ ...BOTH_ON, [name]: value })),
  );
};

const runsWithoutResults = (jobOrStep, needs) =>
  Boolean(
    evaluate(conditionOf(jobOrStep), {
      github: { event_name: "workflow_dispatch" },
      inputs: {},
      steps: {},
      vars: BOTH_ON,
      needs: Object.fromEntries(
        needs.map((id) => [id, { result: "skipped", outputs: NO_OUTPUTS }]),
      ),
    }),
  );

const ignoresTheSwitches = (job, stopsInCondition) => {
  const needs = needsOf(job);
  if (needs.length > 0 && stopsInCondition) {
    return RUNS_AFTER_A_SKIPPED_JOB.test(conditionOf(job)) && runsWithoutResults(job, needs);
  }
  if (needs.length > 0) {
    return startsAgent(job) && runsWithoutResults(job, needs);
  }
  return (
    !testsSwitchInCondition(job) &&
    stepsOf(job).some((step) => requestsLaneToken(step) && runsWithoutResults(step, needs))
  );
};

const NOT_A_FIX =
  "Not a fix: relying on the caller to test the switches, or changing this test so that it leaves the job out.";

const problemsOf = (sources) => {
  const workflows = Object.fromEntries(
    Object.entries(sources).map(([file, source]) => [file, parseWorkflow(source)]),
  );
  return Object.entries(workflows)
    .filter(isLane)
    .flatMap(([file, workflow]) => {
      const jobs = Object.entries(workflow.jobs);
      const firstJobs = jobs.filter(([, job]) => needsOf(job).length === 0);
      const stopsInCondition = firstJobs.every(([, job]) => testsSwitchInCondition(job));
      const at = (id) => `.github/workflows/${file}, job ${id}`;
      return [
        ...firstJobs.flatMap(([id, job]) =>
          untestedSwitches(job, workflow, workflows).map(
            (name) =>
              `${at(id)}: vars.${name} does not stop this job, and no earlier job tests it. Fix: make the if condition of the job "vars.${name} == 'true' && (<the condition it has now>)". ${NOT_A_FIX}`,
          ),
        ),
        ...jobs
          .filter(([, job]) => ignoresTheSwitches(job, stopsInCondition))
          .map(
            ([id]) =>
              `${at(id)}: this job, or its request for a lane token, goes on when the job or step that tests the lane switches has stopped. Fix: require an output that is set only while both switches are on: in the if condition of the job "needs.<first job>.outputs.<name> == 'true'", or, when a step of this same job tests the switches, in the if condition of the lane token step "steps.<that step>.outputs.<name> == 'true'". ${NOT_A_FIX}`,
          ),
      ];
    });
};

test("both lane switches stop every lane workflow, whatever its caller tests", () => {
  assert.deepEqual(problemsOf(readSources()), []);
});

test("a switch that recover-red-main.yml no longer tests is reported with its fix", () => {
  const sources = readSources();
  const removed = "vars.AUTOMATION_LANES_REPO_ENABLED == 'true'";
  assert.ok(sources["recover-red-main.yml"].includes(removed));
  sources["recover-red-main.yml"] = sources["recover-red-main.yml"].replace(removed, "true");
  const [problem, ...others] = problemsOf(sources);
  assert.deepEqual(others, []);
  assert.match(
    problem,
    /recover-red-main\.yml, job judge-trigger: vars\.AUTOMATION_LANES_REPO_ENABLED .*Fix: .*Not a fix: /u,
  );
});

const DISPATCH = { event: "workflow_dispatch" };
const SCHEDULE = { event: "schedule" };
const runOf = (event, pullRequest = "") => ({ event: "workflow_run", run: event, pullRequest });

const TRIGGERS = {
  "unblock-pull-request.yml": {
    automatic: [runOf("pull_request", "7")],
    refused: [runOf("push"), SCHEDULE],
  },
  "recover-red-main.yml": {
    automatic: [runOf("push"), runOf("schedule")],
    refused: [runOf("pull_request"), runOf("workflow_dispatch"), SCHEDULE],
  },
  "analyze-telemetry.yml": { automatic: [SCHEDULE], refused: [runOf("push")] },
};

for (const [file, { automatic, refused }] of Object.entries(TRIGGERS)) {
  test(`${file} accepts a manual run only when it is verified, and only its own automatic runs`, () => {
    const { on, jobs } = parseWorkflow(readSources()[file]);
    const { "judge-trigger": judge, ...otherJobs } = jobs;
    const firstJob = Object.values(otherJobs).find((job) => needsOf(job).includes("judge-trigger"));
    const starts = (proceed, { event, run, pullRequest = "7" }) => {
      const contexts = {
        github: { event_name: event, event: { workflow_run: run && { event: run } } },
        inputs: { "pr-number": pullRequest, "verify-proceed": proceed },
        vars: BOTH_ON,
      };
      const passed = evaluate(conditionOf(judge), contexts)
        ? judge.steps.filter((step) => evaluate(conditionOf(step), contexts))
        : [];
      const steps = Object.fromEntries(
        passed.map(({ id }) => [id, { outputs: { proceed: "true" } }]),
      );
      const outputs = { proceed: evaluate(judge.outputs.proceed, { steps }) };
      return evaluate(conditionOf(firstJob), { needs: { "judge-trigger": { outputs } } });
    };
    const startedBy = (proceed) =>
      [DISPATCH, ...automatic, ...refused].filter((trigger) => starts(proceed, trigger));
    assert.deepEqual(startedBy("true"), [DISPATCH, ...automatic]);
    assert.deepEqual(startedBy("false"), automatic);
    assert.deepEqual(startedBy(""), automatic);
    assert.equal(on.workflow_call.inputs["verify-proceed"].default, "true");
  });
}
