"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { evaluate, evaluateTemplate, readAssignments } = require("./actions-expression.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { flattenSteps } = require("./workflow-steps.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const WORKFLOWS = path.join(__dirname, "../workflows");
const AGENT = "_execute-agent.yml";
const VERIFY_TRIGGER = "verify-trigger.yml";
const REVIEW_TRIGGER = "pr-review-resolve-trigger.yml";
const LANE_TOKEN = /(?:^|\/)\.github\/actions\/request-lane-token(?:@.*)?$/u;
const CALLED_WORKFLOW = /(?:^|\/)\.github\/workflows\/([^/@]+)(?:@.*)?$/u;
const SWITCHES = ["AUTOMATION_LANES_ENABLED", "AUTOMATION_LANES_REPO_ENABLED"];
const BOTH_ON = Object.fromEntries(SWITCHES.map((name) => [name, "true"]));
const VALUES_THAT_MEAN_OFF = ["", "false", "1"];
const SWITCH_CHECKERS = ["$/.github/actions/check-kill-switch", "automation-pr-switch-matrix.sh"];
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
const stepsOf = (job) => flattenSteps(job.steps);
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

const valuesThatMatter = (body, name, anyValue) => {
  const path = name.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const edge = String.raw`(?<![\w.-])${path}(?![\w.-])`;
  const comparison = new RegExp(
    String.raw`${edge}\s*[!=]=\s*'([^']*)'|'([^']*)'\s*[!=]=\s*${edge}`,
    "gu",
  );
  const compared = [...body.matchAll(comparison)].map(([, after, before]) => after ?? before);
  const elsewhere = new RegExp(edge, "u").test(body.replace(comparison, ""));
  return elsewhere ? anyValue : [...new Set(["", "1", ...compared])];
};

const canRun = (condition, knownValue) => {
  const body = condition.replaceAll(/\['([\w-]+)'\]/gu, ".$1");
  const literals = [...body.matchAll(/'([^']*)'/gu)].map(([, text]) => text);
  const anyValue = [...new Set(["", "1", ...literals])];
  const paths = [...new Set(body.match(CONTEXT_PATH) ?? [])];
  const assignments = paths.reduce(
    (known, name) => {
      const value = knownValue(name);
      const values = value === undefined ? valuesThatMatter(body, name, anyValue) : [value];
      return known.flatMap((others) => values.map((one) => ({ ...others, [name]: one })));
    },
    [{}],
  );
  const placeholders = new Map(paths.map((name, index) => [name, `env.p${index}`]));
  const expression = body.replace(CONTEXT_PATH, (name) => placeholders.get(name));
  return assignments.some((values) => {
    const env = Object.fromEntries(paths.map((name, index) => [`p${index}`, values[name]]));
    return Boolean(evaluate(expression, { env }));
  });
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
  const runnable = condition.replaceAll("success()", String(succeeded));
  return SWITCHES.some((off) =>
    VALUES_THAT_MEAN_OFF.some((offValue) =>
      canRun(runnable, (name) => {
        const [context, id, ...rest] = name.split(".");
        if (context === "vars" && SWITCHES.includes(id)) return id === off ? offValue : "true";
        return context === "needs" ? valueInNeed(id, rest) : undefined;
      }),
    ),
  );
};

const NOT_A_FIX =
  "Not a fix: relying on the caller to test the switches, or changing this test so that it leaves the job out.";

const missingSwitch = (at, name, checker) =>
  checker
    ? `${at}: the step "${checker.name}" tests the lane switches but does not receive vars.${name}. Fix: pass "\${{ vars.${name} }}" to that step again, in the env variable or input for this switch. ${NOT_A_FIX}`
    : `${at}: vars.${name} does not stop this job, and no earlier job tests it. Fix: require "${SWITCHES.map((each) => `vars.${each} == 'true'`).join(" && ")}" directly in the job's if condition alongside its trigger guard, as job assess-red-main in recover-red-main.yml does (do not boot a separate gate runner). ${NOT_A_FIX}`;

const runsAnyway = (at, what, source) =>
  `${at}: ${what} goes on when the lane switches are off. Fix: require in its if condition an output of ${source} or of a job that waits for it, that is set only while both switches are on, as "needs.assess-red-main.outputs.should-revert == 'true'" does in recover-red-main.yml. ${NOT_A_FIX}`;

const problemsOf = (sources, stoppedByTheBroker = STOPPED_BY_THE_BROKER) => {
  const workflows = parseAll(sources);
  const isLane = ([file, workflow]) =>
    !isInternal(file) && isReusable(workflow) && actsForALane(file, workflows);
  const mustStop = (entry) => entry[0] === REVIEW_TRIGGER || isLane(entry);
  return Object.entries(workflows)
    .filter(mustStop)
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

test("both lane switches stop the review trigger and every agent, lane token and later job of a lane workflow", () => {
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
    "a review trigger job that ignores a switch",
    withChange(REVIEW_TRIGGER, REPO_SWITCH, "true"),
    /pr-review-resolve-trigger\.yml, job resolve-review-trigger: vars\.AUTOMATION_LANES_REPO_ENABLED .*Fix: /u,
  ],
  [
    "a switch that the first job no longer tests",
    withChange("recover-red-main.yml", REPO_SWITCH, "true"),
    /recover-red-main\.yml, job assess-red-main: vars\.AUTOMATION_LANES_REPO_ENABLED .*Fix: .*Not a fix: /u,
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
      "steps.gate.outputs.proceed == 'true' && steps.broker.outputs.skip-status == '' }}",
      "steps.opts.outputs.broker-url != '' }}",
    ),
    /merge-pull-request\.yml, job merge-pull-request: the step "Mint OIDC merge token" goes on /u,
  ],
  [
    "a lane token step in a parallel group that does not wait for the checking step",
    withChange(
      "merge-pull-request.yml",
      "      - name: Mint OIDC merge token\n",
      "      - parallel:\n          - name: Mint early\n            uses: $/.github/actions/request-lane-token\n      - name: Mint OIDC merge token\n",
    ),
    /merge-pull-request\.yml, job merge-pull-request: the step "Mint early" goes on /u,
  ],
]) {
  test(`${name} is reported once, with its fix`, () => {
    const [problem, ...others] = problemsOf(sources);
    assert.deepEqual(others, []);
    assert.match(problem, expected);
  });
}

const MERGE = "merge-pull-request.yml";
const KILL_SWITCH_ACTION = path.join(__dirname, "../actions/check-kill-switch");
const MERGE_STEPS = ["request-lane-token", "reconcile-auto-merge"];

const runScript = (script, env) => {
  const directory = makeTemporaryDirectory("merge-switches-");
  const files = {
    GITHUB_OUTPUT: path.join(directory, "output"),
    GITHUB_STEP_SUMMARY: path.join(directory, "summary"),
  };
  for (const file of Object.values(files)) fs.writeFileSync(file, "");
  execFileSync("bash", ["-eo", "pipefail", "-c", script], {
    env: { PATH: process.env.PATH, ...env, ...files },
  });
  const [output, summary] = Object.values(files).map((file) => fs.readFileSync(file, "utf8"));
  return { outputs: output ? readAssignments(output.trimEnd()) : {}, summary };
};

const fill = (templates, contexts) =>
  Object.fromEntries(
    Object.entries(templates ?? {}).map(([name, text]) => [
      name,
      evaluateTemplate(String(text), contexts),
    ]),
  );

const runKillSwitch = (step, contexts) => {
  const action = parseWorkflow(
    fs.readFileSync(path.join(KILL_SWITCH_ACTION, "action.yml"), "utf8"),
  );
  const defaults = Object.entries(action.inputs).map(([name, input]) => [name, input.default]);
  const inputs = { ...Object.fromEntries(defaults), ...fill(step.with, contexts) };
  const [inner] = action.runs.steps;
  const { outputs, summary } = runScript(inner.run, {
    ...fill(inner.env, { inputs }),
    GITHUB_ACTION_PATH: KILL_SWITCH_ACTION,
  });
  const values = Object.entries(action.outputs).map(([name, { value }]) => [name, value]);
  const steps = { [inner.id]: { outputs } };
  return { outputs: fill(Object.fromEntries(values), { steps }), summary };
};

const runMergeStep = (step, contexts) => {
  if (step.run) return runScript(step.run, fill(step.env, contexts));
  if (step.uses.endsWith("/check-kill-switch")) return runKillSwitch(step, contexts);
  const outputs = step.id === "reconcile" ? { status: "armed" } : {};
  return { outputs, summary: "" };
};

const withEmptyDefault = (outputs) =>
  new Proxy(outputs, { get: (values, name) => values[name] ?? "" });

const runMergeJob = (source, vars) => {
  const job = parseOnce(source).jobs["merge-pull-request"];
  const options = { "base-ref": "main", "broker-url": "https://b.example", "broker-audience": "b" };
  const steps = { opts: { outputs: withEmptyDefault(options), outcome: "success" } };
  const contexts = { github: {}, inputs: { "pr-number": "42" }, runner: {}, steps, vars };
  const started = [];
  let summary = "";
  for (const step of stepsOf(job).filter(({ id }) => id !== "opts")) {
    const runs = Boolean(evaluate(conditionOf(step), contexts));
    const result = runs ? runMergeStep(step, contexts) : { outputs: {}, summary: "" };
    const outcome = runs ? "success" : "skipped";
    if (step.id) steps[step.id] = { outputs: withEmptyDefault(result.outputs), outcome };
    if (runs && step.uses) started.push(path.basename(step.uses));
    summary += result.summary;
  }
  const telemetry = stepsOf(job).find(({ id }) => id === "emit-telemetry");
  return {
    status: evaluateTemplate(job.outputs["auto-merge-status"], contexts),
    reason: evaluateTemplate(job.outputs["auto-merge-reason"], contexts),
    result: evaluateTemplate(telemetry.with["task-result"], contexts),
    mergeSteps: started.filter((name) => MERGE_STEPS.includes(name)),
    note: /#### Auto-Merge[\s\S]*$/u.exec(summary)?.[0] ?? "",
  };
};

const MERGE_ALLOWED = {
  status: "armed",
  reason: "",
  result: "success",
  mergeSteps: MERGE_STEPS,
  note: "",
};
const MERGE_STOPPED = {
  status: "skipped-automation-off",
  reason: "automation-lanes-disabled",
  result: "skipped",
  mergeSteps: [],
  note: "#### Auto-Merge: PR #42\n\n- Status: `skipped-automation-off` (`automation-lanes-disabled`)\n",
};
const [ORG, REPO] = SWITCHES;
const MERGE_CASES = [
  ["both switches on", BOTH_ON, MERGE_ALLOWED],
  ["only the organization switch on", { [ORG]: "true", [REPO]: "false" }, MERGE_STOPPED],
  ["only the repository switch on", { [ORG]: "false", [REPO]: "true" }, MERGE_STOPPED],
  ["both switches off", { [ORG]: "false", [REPO]: "false" }, MERGE_STOPPED],
  ["no switch set", {}, MERGE_STOPPED],
  ...SWITCHES.flatMap((name) =>
    ["", "1", "TRUE", "true ", "{"].map((value) => [
      `${name} set to the unreadable value "${value}"`,
      { ...BOTH_ON, [name]: value },
      MERGE_STOPPED,
    ]),
  ),
];

for (const [name, vars, expected] of MERGE_CASES) {
  test(`${MERGE} with ${name} ${expected === MERGE_ALLOWED ? "merges" : "stops and says why"}`, () => {
    assert.deepEqual(runMergeJob(SOURCES[MERGE], vars), expected);
  });
}

test(`${MERGE} merges nothing without its kill switch step, and gives no reason without its report`, () => {
  const without = (name) => {
    const block = new RegExp(String.raw`      - name: ${name}\n[\s\S]*?\n\n`, "u");
    assert.match(SOURCES[MERGE], block);
    return SOURCES[MERGE].replace(block, "");
  };
  const unchecked = without("Check automation kill switches");
  assert.deepEqual(runMergeJob(unchecked, BOTH_ON), MERGE_STOPPED);
  const unreported = without("Report disabled automation lanes");
  assert.deepEqual(runMergeJob(unreported, { ...BOTH_ON, [ORG]: "false" }), {
    ...MERGE_STOPPED,
    status: "skipped",
    reason: "",
    note: "",
  });
});

test("verify-trigger.yml starts no runner while a switch is off, once its caller leaves that to it", () => {
  const { jobs, on } = parseOnce(SOURCES[VERIFY_TRIGGER]);
  const starts = (runWhenDisabled, vars) =>
    Object.keys(jobs).filter((id) =>
      evaluate(conditionOf(jobs[id]), { inputs: { "run-when-disabled": runWhenDisabled }, vars }),
    );
  const { default: whenLeftOut } = on.workflow_call.inputs["run-when-disabled"];
  assert.deepEqual(starts(false, BOTH_ON), ["verify-trigger"]);
  for (const name of SWITCHES) {
    for (const off of VALUES_THAT_MEAN_OFF) {
      const vars = { ...BOTH_ON, [name]: off };
      assert.deepEqual(starts(false, vars), [], `${name}: "${off}"`);
      assert.deepEqual(
        starts(whenLeftOut, vars),
        ["verify-trigger"],
        "a caller that does not pass run-when-disabled still gets the reason automation-lanes-disabled",
      );
    }
  }
});

test("switches that a step receives but does not check do not count as tested", () => {
  const unused = SWITCHES.map((name) => `${name}: "\${{ vars.${name} }}"`).join(", ");
  const sources = withChange("analyze-telemetry.yml", REPO_SWITCH, `${REPO_SWITCH} || true`);
  sources["analyze-telemetry.yml"] = sources["analyze-telemetry.yml"].replace(
    "id: config",
    `id: config\n        env: { ${unused} }`,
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

const contextsOf = (proceed, { event, run, pullRequest = "7" }, runId = 1) => ({
  github: {
    event_name: event,
    event: { workflow_run: run && { event: run } },
    ref_name: "main",
    run_id: runId,
    sha: "c0ffee",
  },
  inputs: { "pr-number": pullRequest, "verify-proceed": proceed, "options-json": "{}" },
  vars: BOTH_ON,
});

const startsLane = ({ jobs }, contexts) => {
  assert.equal(
    jobs["judge-trigger"],
    undefined,
    "lane trigger gating must be inlined on the primary job instead of booting a judge-trigger runner",
  );
  const entries = Object.entries(jobs);
  const firstJobs = entries.filter(([, job]) => needsOf(job).length === 0);
  assert.equal(firstJobs.length, 1);
  const [[firstId, firstJob]] = firstJobs;
  if (evaluate(conditionOf(firstJob), contexts)) return true;
  const outputs = new Proxy({}, { get: () => "" });
  const skipped = { ...contexts, needs: { [firstId]: { result: "skipped", outputs } } };
  const second = entries.find(
    ([, job]) =>
      needsOf(job).length === 1 &&
      needsOf(job)[0] === firstId &&
      Boolean(evaluate(conditionOf(job), skipped)),
  );
  if (!second) return false;
  const [, secondJob] = second;
  const gateStep = stepsOf(secondJob).find((s) => s.with?.operation === "unblock:validate-gate");
  if (!gateStep) return true;
  const { evaluateUnblockGate } = require("./automation-unblock-resolve-pr.mjs");
  return evaluateUnblockGate({
    prNumber: evaluateTemplate(gateStep.env.PR_NUMBER, skipped),
    eventName: evaluateTemplate(gateStep.env.EVENT_NAME, skipped),
    verifyProceed: evaluateTemplate(gateStep.env.VERIFY_PROCEED, skipped),
    repoVisibility: evaluateTemplate(gateStep.env.REPO_VISIBILITY, skipped),
    budgetTier: "",
  }).proceed;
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
    const resolveJob = workflow.jobs["resolve-unblock"];
    if (resolveJob?.concurrency?.group) {
      const jobGroupsOf = (proceed, runs) =>
        runs.flatMap((trigger) =>
          [1, 2].map((id) =>
            evaluateTemplate(resolveJob.concurrency.group, {
              ...contextsOf(proceed, trigger, id),
              needs: { "resolve-pr": { outputs: { "pr-number": "" } } },
            }),
          ),
        );
      const jobAccepted = new Set([
        ...jobGroupsOf("true", [DISPATCH]),
        ...jobGroupsOf("false", automatic),
      ]);
      assert.deepEqual([...jobAccepted], ["pull-request-unblocking-pr-7"]);
      assert.deepEqual(
        jobGroupsOf("false", [DISPATCH, ...refused]).filter((group) => jobAccepted.has(group)),
        [],
      );
    }
  });
}

const verifyTriggerCallerProblems = (sources) =>
  Object.entries(parseAll(sources)).flatMap(([file, { jobs }]) =>
    Object.values(jobs)
      .filter((job) => Object.hasOwn(TRIGGERS, calledFile(job)))
      .filter(
        (job) =>
          job.with?.["verify-proceed"] !==
          `\${{ needs.verify-trigger.outputs.proceed || 'false' }}`,
      )
      .map(() => file),
  );

test("each caller in this repository passes the verdict of verify-trigger", () => {
  assert.deepEqual(verifyTriggerCallerProblems(SOURCES), []);
  const caller = (verifyProceed) =>
    [
      "on: workflow_dispatch",
      "jobs:",
      "  call:",
      "    uses: $/.github/workflows/unblock-pull-request.yml",
      "    with:",
      `      verify-proceed: "${verifyProceed}"`,
    ].join("\n");
  assert.deepEqual(
    verifyTriggerCallerProblems({
      "good.yml": caller(`\${{ needs.verify-trigger.outputs.proceed || 'false' }}`),
    }),
    [],
  );
  assert.deepEqual(verifyTriggerCallerProblems({ "bad.yml": caller("true") }), ["bad.yml"]);
});
