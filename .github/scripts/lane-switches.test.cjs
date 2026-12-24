"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { evaluate, evaluateTemplate } = require("./actions-expression.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const WORKFLOWS = path.join(__dirname, "../workflows");
const AGENT = "_execute-agent.yml";
const LANE_TOKEN = /(?:^|\/)\.github\/actions\/request-lane-token(?:@.*)?$/u;
const CALLED_WORKFLOW = /(?:^|\/)\.github\/workflows\/([^/@]+)(?:@.*)?$/u;
const SWITCHES = ["AUTOMATION_LANES_ENABLED", "AUTOMATION_LANES_REPO_ENABLED"];
const BOTH_ON = Object.fromEntries(SWITCHES.map((name) => [name, "true"]));
const VALUES_THAT_MEAN_OFF = ["", "false", "1"];
const SWITCH_CHECKERS = [
  "$/.github/actions/check-merge-kill-switch",
  "automation-pr-switch-matrix.sh",
];
const STOPPED_BY_THE_BROKER = ["review-pull-request.yml, job publish-pipeline-verdict"];
const CONTEXT_PATH = /\b(?:github|inputs|needs|steps|vars|env|runner)(?:\.[\w-]+)+/gu;
const STATUS_FUNCTION = /\b(?:always|cancelled|failure|success)\(\)/u;

const SOURCES = Object.freeze(
  Object.fromEntries(
    fs
      .readdirSync(WORKFLOWS)
      .filter((file) => file.endsWith(".yml"))
      .map((file) => [file, fs.readFileSync(path.join(WORKFLOWS, file), "utf8")]),
  ),
);
const parsed = new Map();
const parseOnce = (source) => {
  if (!parsed.has(source)) parsed.set(source, parseWorkflow(source));
  return parsed.get(source);
};
const parseAll = (sources) =>
  Object.fromEntries(Object.entries(sources).map(([file, source]) => [file, parseOnce(source)]));
const needsOf = (job) => [job.needs ?? []].flat();
const stepsOf = (job) => job.steps ?? [];
const conditionOf = ({ if: condition = "true" }) => String(condition);
const calledFile = (job) => CALLED_WORKFLOW.exec(job.uses ?? "")?.[1];
const requestsLaneToken = (step) => LANE_TOKEN.test(step.uses ?? "");
const isInternal = (file) => file.startsWith("_");
const isReusable = ({ on }) => [on, Object.keys(on)].flat().includes("workflow_call");

const actsForALane = (file, workflows) =>
  file === AGENT ||
  Object.values(workflows[file]?.jobs ?? {}).some((job) => {
    const called = calledFile(job);
    return (
      stepsOf(job).some(requestsLaneToken) ||
      (called !== undefined && isInternal(called) && actsForALane(called, workflows))
    );
  });

const canRun = (condition, knownValue) => {
  const body = condition.replaceAll(/\['([\w-]+)'\]/gu, ".$1");
  const literals = [...body.matchAll(/'([^']*)'/gu)].map(([, text]) => text);
  const anyValue = [...new Set(["", "1", ...literals])];
  const paths = [...new Set(body.match(CONTEXT_PATH) ?? [])];
  const assignments = paths.reduce(
    (known, name) => {
      const value = knownValue(name);
      const values = value === undefined ? anyValue : [value];
      return known.flatMap((others) => values.map((one) => ({ ...others, [name]: one })));
    },
    [{}],
  );
  return assignments.some((values) =>
    Boolean(
      evaluate(
        body.replace(CONTEXT_PATH, (name) => JSON.stringify(values[name])),
        {},
      ),
    ),
  );
};

const jobsBehind = (job, workflows) => {
  const called = workflows[calledFile(job)];
  return called ? Object.values(called.jobs) : [job];
};
const checkerIn = (steps) =>
  steps.find((step) =>
    [step.uses, step.with?.script].some((name) => SWITCH_CHECKERS.includes(name)),
  );

const idsThatFollowChecker = (steps, checker) => {
  const ids = [checker.id];
  for (const step of steps.slice(steps.indexOf(checker) + 1)) {
    const text = JSON.stringify(step);
    if (ids.some((id) => text.includes(`steps.${id}.outputs.`))) ids.push(step.id);
  }
  return ids;
};

const inspectFirstJob = (job, workflows) => {
  const steps = jobsBehind(job, workflows).flatMap(stepsOf);
  const outputs = Object.assign({}, ...jobsBehind(job, workflows).map((behind) => behind.outputs));
  const ignored = SWITCHES.filter((name) =>
    VALUES_THAT_MEAN_OFF.some((off) =>
      canRun(conditionOf(job), (known) => (known === `vars.${name}` ? off : undefined)),
    ),
  );
  const checker = checkerIn(steps);
  if (ignored.length === 0 || !checker) return { untested: ignored };

  const received = Object.values({ ...checker.env, ...checker.with });
  const stopped = idsThatFollowChecker(steps, checker);
  const isStopped = (name) => stopped.includes(name.split(".")[1]);
  const stepValue = (name) => (name.startsWith("steps.") && isStopped(name) ? "" : undefined);
  const outputValue = (name) => {
    const expression = String(outputs[name] ?? "");
    const sources = expression.match(CONTEXT_PATH) ?? [];
    if (sources.length === 0 || !sources.every(isStopped)) return undefined;
    return String(evaluate(expression.replace(CONTEXT_PATH, "''"), {}));
  };
  return {
    checker,
    untested: ignored.filter((name) => !received.includes(`\${{ vars.${name} }}`)),
    knownValue: ([kind, name]) => (kind === "result" ? "success" : outputValue(name)),
    unstoppedTokens: steps.filter(
      (step) => requestsLaneToken(step) && canRun(conditionOf(step), stepValue),
    ),
  };
};

const goesOn = (job, firstJobs, isStoppedByTheBroker) => {
  const valueInNeed = (id, rest) => {
    if (firstJobs[id]?.checker) return firstJobs[id].knownValue(rest);
    if (isStoppedByTheBroker(id)) return rest[0] === "result" ? "success" : undefined;
    return rest[0] === "result" ? "skipped" : "";
  };
  const succeeded = needsOf(job).every((id) => valueInNeed(id, ["result"]) === "success");
  const condition = conditionOf(job);
  if (!succeeded && !STATUS_FUNCTION.test(condition)) return false;
  return canRun(condition.replaceAll("success()", String(succeeded)), (name) => {
    const [context, id, ...rest] = name.split(".");
    return context === "needs" ? valueInNeed(id, rest) : undefined;
  });
};

const NOT_A_FIX =
  "Not a fix: relying on the caller to test the switches, or changing this test so that it leaves the job out.";

const missingSwitch = (at, name, checker) =>
  checker
    ? `${at}: the step "${checker.name}" tests the lane switches but does not receive vars.${name}. Fix: pass "\${{ vars.${name} }}" to that step again, in the env variable or input for this switch. ${NOT_A_FIX}`
    : `${at}: vars.${name} does not stop this job, and no earlier job tests it. Fix: let the if condition of the job test only the two switches, "${SWITCHES.map((each) => `vars.${each} == 'true'`).join(" && ")}", and move every other condition into its steps, as job judge-trigger in recover-red-main.yml does. If the job has no steps, put such a job before it. ${NOT_A_FIX}`;

const runsAnyway = (at, what, source) =>
  `${at}: ${what} goes on when the lane switches are off. Fix: require in its if condition an output of ${source} or of a job that waits for it, that is set only while both switches are on, as "needs.judge-trigger.outputs.proceed == 'true'" does in recover-red-main.yml. If that makes more than two operators, compute the other conditions in an earlier step. ${NOT_A_FIX}`;

const problemsOf = (sources, stoppedByTheBroker = STOPPED_BY_THE_BROKER) => {
  const workflows = parseAll(sources);
  const isLane = ([file, workflow]) =>
    !isInternal(file) && isReusable(workflow) && actsForALane(file, workflows);
  return Object.entries(workflows)
    .filter(isLane)
    .flatMap(([file, { jobs }]) => {
      const isStoppedByTheBroker = (id) => stoppedByTheBroker.includes(`${file}, job ${id}`);
      const at = (id) => `.github/workflows/${file}, job ${id}`;
      const ids = Object.keys(jobs);
      const firstJobs = Object.fromEntries(
        ids
          .filter((id) => needsOf(jobs[id]).length === 0)
          .map((id) => [id, inspectFirstJob(jobs[id], workflows)]),
      );
      const [first] = Object.entries(firstJobs);
      const source = first[1].checker
        ? `the step "${first[1].checker.name}"`
        : `the first job ${first[0]}`;
      return [
        ...Object.entries(firstJobs).flatMap(
          ([id, { untested, unstoppedTokens = [], checker }]) => [
            ...untested.map((name) => missingSwitch(at(id), name, checker)),
            ...unstoppedTokens.map((step) =>
              runsAnyway(at(id), `the step "${step.name ?? step.uses}"`, source),
            ),
          ],
        ),
        ...ids
          .filter((id) => !Object.hasOwn(firstJobs, id) && !isStoppedByTheBroker(id))
          .filter((id) => goesOn(jobs[id], firstJobs, isStoppedByTheBroker))
          .map((id) => runsAnyway(at(id), "this job", source)),
      ];
    });
};

const withChange = (file, from, to) => {
  assert.ok(SOURCES[file].includes(from), `${file}: ${from}`);
  return { ...SOURCES, [file]: SOURCES[file].replace(from, () => to) };
};
const REPO_SWITCH = "vars.AUTOMATION_LANES_REPO_ENABLED == 'true'";
const BOTH_SWITCHES = `vars.AUTOMATION_LANES_ENABLED == 'true' && ${REPO_SWITCH}`;

test("both lane switches stop every agent, lane token and later job of a lane workflow", () => {
  assert.deepEqual(problemsOf(SOURCES), []);
});

test("only the review verdict goes on to the broker, which refuses its token when a switch is off", () => {
  const [problem, ...others] = problemsOf(SOURCES, []);
  assert.deepEqual(others, []);
  assert.ok(problem.includes(STOPPED_BY_THE_BROKER[0]), problem);
  const verdict = parseAll(SOURCES)["review-pull-request.yml"].jobs["publish-pipeline-verdict"];
  for (const step of stepsOf(verdict).filter(requestsLaneToken)) {
    assert.equal(step.with["allow-kill-switch-skip"], "true");
  }
});

for (const [name, sources, expected] of [
  [
    "a switch that the first job no longer tests",
    withChange("recover-red-main.yml", REPO_SWITCH, "true"),
    /recover-red-main\.yml, job judge-trigger: vars\.AUTOMATION_LANES_REPO_ENABLED .*Fix: .*Not a fix: /u,
  ],
  [
    "a switch that the checking step no longer receives",
    withChange(
      "_resolve-pr-context.yml",
      `REPO_ON: \${{ vars.AUTOMATION_LANES_REPO_ENABLED }}`,
      "REPO_ON: 'true'",
    ),
    /review-pull-request\.yml, job resolve-pr-context: the step .*AUTOMATION_LANES_REPO_ENABLED\. Fix: /u,
  ],
  [
    "a later job that ignores the switches for one event only",
    withChange(
      "recover-red-main.yml",
      "!cancelled() && needs.assess-red-main.outputs.should-revert == 'true'",
      "!cancelled() && github.event_name == 'workflow_run'",
    ),
    /recover-red-main\.yml, job push-revert-branch: this job goes on .*Fix: .*Not a fix: /u,
  ],
  [
    "a later job that runs unless an earlier one failed",
    withChange(
      "recover-red-main.yml",
      "!cancelled() && needs.assess-red-main.outputs.should-revert == 'true'",
      "!failure()",
    ),
    /recover-red-main\.yml, job push-revert-branch: this job goes on /u,
  ],
  [
    "a lane token step that does not wait for the checking step",
    withChange(
      "merge-pull-request.yml",
      "steps.gate.outputs.enabled == 'true' && steps.broker.outputs.skip-status == '' }}",
      "steps.opts.outputs.broker-url != '' }}",
    ),
    /merge-pull-request\.yml, job merge-pull-request: the step "Mint OIDC merge token" goes on /u,
  ],
]) {
  test(`${name} is reported once, with its fix`, () => {
    const [problem, ...others] = problemsOf(sources);
    assert.deepEqual(others, []);
    assert.match(problem, expected);
  });
}

test("switches that a step receives but does not check do not count as tested", () => {
  const unused = SWITCHES.map((name) => `${name}: "\${{ vars.${name} }}"`).join(", ");
  const sources = withChange("analyze-telemetry.yml", REPO_SWITCH, `${REPO_SWITCH} || true`);
  sources["analyze-telemetry.yml"] = sources["analyze-telemetry.yml"].replace(
    "id: automatic",
    `id: automatic\n        env: { ${unused} }`,
  );
  assert.equal(problemsOf(sources).length, SWITCHES.length);
});

test("a lane is found through a new stage, whatever the form of the call", () => {
  const laneThatCalls = (stage, condition) => `
on:
  workflow_call:
jobs:
  start:
    if: ${condition}
    uses: ${stage}
`;
  for (const root of ["$/", "./", "melodic-software/ci-workflows/"]) {
    const ref = root.startsWith("m") ? "@main" : "";
    const problemsWith = (condition) =>
      problemsOf({
        ...SOURCES,
        "_new-stage.yml": laneThatCalls(`${root}.github/workflows/${AGENT}${ref}`, true),
        "new-lane.yml": laneThatCalls(`${root}.github/workflows/_new-stage.yml${ref}`, condition),
      });
    assert.equal(problemsWith(true).length, SWITCHES.length);
    assert.deepEqual(problemsWith(`\${{ success() && ${BOTH_SWITCHES} }}`), []);
  }
});

const DISPATCH = { event: "workflow_dispatch" };
const SCHEDULE = { event: "schedule" };
const runOf = (event, pullRequest = "") => ({
  event: "workflow_run",
  run: event,
  pullRequest,
});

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

const contextsOf = (proceed, { event, run, pullRequest = "7" }, runId = 1) => ({
  github: {
    event_name: event,
    event: { workflow_run: run && { event: run } },
    ref_name: "main",
    run_id: runId,
    sha: "c0ffee",
  },
  inputs: { "pr-number": pullRequest, "verify-proceed": proceed },
  vars: BOTH_ON,
});

const startsLane = ({ jobs }, contexts) => {
  const { "judge-trigger": judge, ...otherJobs } = jobs;
  const firstJob = Object.values(otherJobs).find((job) => needsOf(job).includes("judge-trigger"));
  const passed = evaluate(conditionOf(judge), contexts)
    ? judge.steps.filter((step) => evaluate(conditionOf(step), contexts))
    : [];
  const steps = Object.fromEntries(passed.map(({ id }) => [id, { outputs: { proceed: "true" } }]));
  const outputs = { proceed: evaluate(judge.outputs.proceed, { steps }) };
  return evaluate(conditionOf(firstJob), { needs: { "judge-trigger": { outputs } } });
};

for (const [file, { automatic, refused }] of Object.entries(TRIGGERS)) {
  const workflow = parseOnce(SOURCES[file]);
  const triggers = [DISPATCH, ...automatic, ...refused];

  test(`${file} accepts a manual run only when it is verified, and only its own automatic runs`, () => {
    const startedBy = (proceed) =>
      triggers.filter((trigger) => startsLane(workflow, contextsOf(proceed, trigger)));
    assert.deepEqual(startedBy("true"), [DISPATCH, ...automatic]);
    assert.deepEqual(startedBy("false"), automatic);
    assert.deepEqual(startedBy(""), automatic);
    const { default: whenLeftOut } = workflow.on.workflow_call.inputs["verify-proceed"];
    assert.deepEqual(startedBy(whenLeftOut), automatic);
  });

  test(`${file} lets accepted runs wait for each other, and no refused run can replace a waiting one`, () => {
    const groupsOf = (proceed, runs) =>
      runs.flatMap((trigger) =>
        [1, 2].map((id) =>
          evaluateTemplate(workflow.concurrency.group, contextsOf(proceed, trigger, id)),
        ),
      );
    const accepted = new Set([...groupsOf("true", [DISPATCH]), ...groupsOf("false", automatic)]);
    assert.equal(accepted.size, 1);
    assert.deepEqual(
      groupsOf("false", [DISPATCH, ...refused]).filter((group) => accepted.has(group)),
      [],
    );
  });
}

test("each caller in this repository passes the verdict of verify-trigger", () => {
  const calls = Object.entries(parseAll(SOURCES)).flatMap(([file, { jobs }]) =>
    Object.values(jobs)
      .filter((job) => Object.hasOwn(TRIGGERS, calledFile(job)))
      .map((job) => [file, job]),
  );
  assert.notEqual(calls.length, 0);
  for (const [file, job] of calls) {
    assert.equal(
      job.with["verify-proceed"],
      `\${{ needs.verify-trigger.outputs.proceed || 'false' }}`,
      file,
    );
  }
});

test("a refused manual run does not enter the group where accepted unblock runs wait", () => {
  const { jobs } = parseOnce(SOURCES["on-pull-request-unblock.yml"]);
  const groupOf = ({ event, pullRequest }, proceed) =>
    evaluateTemplate(jobs["unblock-pull-request"].concurrency.group, {
      github: {
        event_name: event,
        event: { workflow_run: pullRequest && { pull_requests: [{ number: pullRequest }] } },
        run_id: 1,
        workflow: "On Pull Request Unblock",
      },
      inputs: { "pr-number": event === DISPATCH.event ? "7" : undefined },
      needs: { "verify-trigger": { outputs: { proceed } } },
    });
  const accepted = groupOf(DISPATCH, "true");
  assert.equal(groupOf(runOf("pull_request", "7")), accepted);
  assert.notEqual(groupOf(DISPATCH), accepted);
});
