"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { evaluate } = require("./actions-expression.cjs");
const { switchMatrixOutputs } = require("./switch-matrix-fixtures.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { flattenSteps } = require("./workflow-steps.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const CORE_CLI = path.join(__dirname, "../actions/run-automation-core/cli.ts");
const WORKFLOWS = path.join(__dirname, "../workflows");
const jobsOf = (file) => parseWorkflow(fs.readFileSync(path.join(WORKFLOWS, file), "utf8")).jobs;

const KILL_SWITCH = "ANTHROPIC_PROVIDER_DISABLED";
const RUNS_AN_AGENT = /_(?:partitioned-agent-stage|execute-agent)\.yml$/u;
const HAS_ITS_OWN_SWITCH_STEP = "review-pull-request.yml";
const LANES = fs
  .readdirSync(WORKFLOWS)
  .filter((file) => file.endsWith(".yml") && !file.startsWith("_"))
  .filter((file) =>
    Object.values(jobsOf(file) ?? {}).some(({ uses }) => RUNS_AN_AGENT.test(uses ?? "")),
  )
  .filter((file) => file !== HAS_ITS_OWN_SWITCH_STEP);

const configStepOf = (file) =>
  Object.values(jobsOf(file))
    .flatMap(({ steps }) => flattenSteps(steps))
    .find((step) => step.with?.command === "resolve-config");

function runCore(command, env, stage = "") {
  const dir = makeTemporaryDirectory("provider-kill-switches-");
  const files = {
    GITHUB_OUTPUT: path.join(dir, "output"),
    GITHUB_STEP_SUMMARY: path.join(dir, "summary"),
  };
  for (const file of Object.values(files)) fs.writeFileSync(file, "");
  execFileSync(process.execPath, [CORE_CLI], {
    env: {
      PATH: process.env.PATH,
      GITHUB_WORKSPACE: dir,
      AUTOMATION_COMMAND: command,
      AUTOMATION_STAGE: stage,
      ...files,
      ...env,
    },
  });
  const output = fs.readFileSync(files.GITHUB_OUTPUT, "utf8");
  return {
    output: (name) => new RegExp(`^${name}(?:=|<<(\\S+)\\n)(.*)$`, "mu").exec(output)?.[2] ?? "",
    raw: output,
    summary: fs.readFileSync(files.GITHUB_STEP_SUMMARY, "utf8"),
  };
}

test("every lane that runs an agent passes its kill switch to its configuration", () => {
  assert.equal(LANES.length, 9);
  for (const file of LANES) {
    const { env } = configStepOf(file);
    for (const name of [KILL_SWITCH, "OPENAI_PROVIDER_DISABLED", "GOOGLE_PROVIDER_DISABLED"]) {
      assert.equal(env?.[name], `\${{ vars.${name} == 'true' }}`, `${file}:${name}`);
    }
  }
});

for (const file of LANES) {
  const { stage } = configStepOf(file).with;
  const name = stage.startsWith("$") ? "code-review" : stage;
  const resolve = (env) => runCore("resolve-config", env, name);

  test(`${file} starts as before while its provider is on`, () => {
    const unset = resolve({});
    for (const value of ["", "false"]) {
      const off = resolve({ [KILL_SWITCH]: value });
      assert.equal(
        off.raw.replaceAll(/ghadelimiter_\S+/gu, ""),
        unset.raw.replaceAll(/ghadelimiter_\S+/gu, ""),
      );
      assert.equal(off.summary, unset.summary);
    }
    const others = resolve({ OPENAI_PROVIDER_DISABLED: "true", GOOGLE_PROVIDER_DISABLED: "true" });
    assert.equal(others.output("stage-enabled"), unset.output("stage-enabled"));
    assert.equal(others.output("kill-switch"), "");
  });

  test(`${file} does not start while its provider is off, and says why`, () => {
    for (const env of [{}, { AUTOMATION_WRITE_SUMMARY: "false" }]) {
      const { output, summary } = resolve({ ANTHROPIC_PROVIDER_DISABLED: "true", ...env });
      assert.equal(output("stage-enabled"), "false");
      assert.equal(output("kill-switch"), KILL_SWITCH);
      assert.equal(output("investigation-enabled"), "false");
      assert.match(summary, /ANTHROPIC_PROVIDER_DISABLED/u);
    }
  });
}

const STAGE_ON = "steps.config.outputs.stage-enabled == 'true'";
const ISSUE_SELECTED = "steps.allocate.outputs.selected-issue != ''";
const ENABLED = ".outputs.enabled == 'true'";
const SELECTED = ".outputs.selected-issue != ''";
const SHOULD_RUN = ".outputs.should-run == 'true'";
const GATES = {
  "ad-hoc-agent.yml": {
    steps: [],
    jobs: {
      "request-issue-claim": SHOULD_RUN,
      "run-ad-hoc-agent": SHOULD_RUN,
      "push-ad-hoc-draft": ".outputs.can-publish == 'true'",
      "publish-ad-hoc-result": SHOULD_RUN,
    },
  },
  "explore.yml": {
    steps: Array(2).fill("steps.plan.outputs.run-explore == 'true'"),
    jobs: { "explore-issue": ".outputs.run-explore == 'true'", "publish-investigation": ENABLED },
  },
  "implement-work-item.yml": {
    steps: [...Array(3).fill(STAGE_ON), ...Array(3).fill(ISSUE_SELECTED)],
    jobs: {
      "report-stopped-orders": ".outputs.stopped-orders != ''",
      "request-issue-claim": SELECTED,
      "implement-issue": SELECTED,
      "push-work": SELECTED,
      "publish-work": SELECTED,
      "return-cancelled-work": SELECTED,
    },
  },
  "research.yml": {
    steps: Array(2).fill("steps.plan.outputs.run-research == 'true'"),
    jobs: { "research-issue": ".outputs.run-research == 'true'", "publish-investigation": ENABLED },
  },
  "scan-architecture.yml": {
    steps: [STAGE_ON],
    jobs: { "run-scan": ENABLED, "publish-proposals": ENABLED },
  },
  "simplify-code.yml": {
    steps: Array(3).fill(STAGE_ON),
    jobs: {
      "simplify-code": SHOULD_RUN,
      "push-simplification": ".outputs.can-publish == 'true'",
      "publish-simplification": SHOULD_RUN,
    },
    derivedOutputs: { "can-publish": "steps.plan.outputs.simplify-should-run == 'true'" },
  },
  "tidy-code.yml": {
    steps: Array(3).fill(STAGE_ON),
    jobs: {
      "tidy-code": SHOULD_RUN,
      "push-tidying": ".outputs.can-publish == 'true'",
      "publish-tidying": SHOULD_RUN,
    },
    derivedOutputs: { "can-publish": "steps.plan.outputs.tidy-should-run == 'true'" },
  },
  "triage-work-item.yml": {
    steps: [STAGE_ON],
    jobs: {
      "triage-work-item": ".outputs.run-agent == 'true'",
      "apply-triage": ".outputs.run-apply == 'true'",
    },
  },
  "unblock-pull-request.yml": {
    steps: [
      STAGE_ON,
      "steps.evaluate.outputs.unblock-eligible == 'true'",
      "steps.evaluate.outputs.unblock-eligible == 'true'",
      "steps.evaluate.outputs.unblock-eligible == 'true'",
    ],
    jobs: { "unblock-pr": ".outputs.eligible == 'true'" },
    agentGatedJobs: {
      "push-unblock": [
        "needs.unblock-pr.outputs.has-structured-success == 'true'",
        "needs.unblock-pr.outputs.has-structured-patch == 'true'",
      ],
    },
  },
};
const PLANS_ONLY = "automation-investigation-plan-phases.sh";
const PURE_LOCAL_SCRIPTS = new Set([PLANS_ONLY, "unblock:finalize-resolution", "work-triage:plan"]);
const PICKS_WORK = ["allocate-wip-slots", "simplify-code", "tidy-code"];
const RUNS_UNLESS_STAGE_IS_OFF = "publish-unblock";
const REPORTS_WITHOUT_TOKEN = "report-outcome";
const canOnlyReport = ({ permissions, secrets }) =>
  !secrets && JSON.stringify(permissions) === '{"contents":"read","issues":"write"}';
const isRequired = (condition, gate) => {
  const conjunction = condition.replaceAll(/&& \((?:[^()]|\(\))*\)/gu, "");
  return !conjunction.includes("||") && conjunction.includes(gate);
};

test("a gate counts only when nothing beside it can start the job", () => {
  assert.ok(isRequired("gate && (one || two)", "gate"));
  assert.ok(isRequired("zero && (one() || two) && gate", "gate"));
  for (const condition of [
    "gate || one",
    "one && (gate || two())",
    "(gate || one) && two",
    "one",
  ]) {
    assert.ok(!isRequired(condition, "gate"), condition);
  }
});

test("the gates cover every lane that runs an agent", () => {
  assert.deepEqual(Object.keys(GATES), LANES);
});

for (const [file, gates] of Object.entries(GATES)) {
  test(`${file} gets no token and runs no later job unless it starts`, () => {
    const jobs = jobsOf(file);
    const jobNames = Object.keys(jobs);
    const isConfigStep = ({ id }) => id === "config";
    const resolverAt = jobNames.findIndex((job) =>
      flattenSteps(jobs[job].steps).some(isConfigStep),
    );
    const resolver = jobs[jobNames[resolverAt]];
    const steps = flattenSteps(resolver.steps);
    const at = steps.findIndex(isConfigStep);
    const conditions = steps
      .slice(at + 1)
      .filter(({ uses, with: inputs }) => {
        const acts =
          /request-lane-token|run-automation-script|run-github-operation|collect-investigation-context|resolve-pr-template/u.test(
            uses,
          ) || PICKS_WORK.includes(inputs?.command);
        return acts && !PURE_LOCAL_SCRIPTS.has(inputs?.script ?? inputs?.operation);
      })
      .map((step) => step.if ?? "");
    assert.equal(conditions.length, gates.steps.length);
    for (const [index, gate] of gates.steps.entries()) {
      assert.ok(isRequired(conditions[index], gate), conditions[index]);
    }
    for (const [job, gate] of Object.entries(gates.jobs)) {
      assert.ok(isRequired(jobs[job].if, gate), `${job}: ${jobs[job].if}`);
    }
    for (const [outputName, requiredTerm] of Object.entries(gates.derivedOutputs ?? {})) {
      const expr = String(resolver.outputs?.[outputName] ?? "");
      assert.ok(isRequired(expr, requiredTerm), `${file} output ${outputName}: ${expr}`);
    }
    for (const [job, requiredOutputs] of Object.entries(gates.agentGatedJobs ?? {})) {
      const expr = String(jobs[job].if ?? "");
      for (const outputTerm of requiredOutputs) {
        assert.ok(expr.includes(outputTerm), `${job}: ${expr}`);
      }
    }
    const agentGatedJobNames = new Set(Object.keys(gates.agentGatedJobs ?? {}));
    const ungated = jobNames
      .slice(resolverAt + 1)
      .filter((job) => job !== RUNS_UNLESS_STAGE_IS_OFF && !agentGatedJobNames.has(job))
      .filter((job) => job !== REPORTS_WITHOUT_TOKEN || !canOnlyReport(jobs[job]))
      .filter(
        (job) => !Object.values(gates.jobs).some((gate) => (jobs[job].if ?? "").includes(gate)),
      );
    assert.deepEqual(ungated, []);
  });
}

test("a disabled exploration or research plans nothing", () => {
  for (const [label, expected] of [
    ["needs-exploration", "run-explore"],
    ["needs-research", "run-research"],
  ]) {
    const plan = (enabled) => {
      const file = path.join(makeTemporaryDirectory("plan-phases-"), "output");
      execFileSync("bash", [path.join(__dirname, PLANS_ONLY)], {
        env: {
          PATH: process.env.PATH,
          GITHUB_OUTPUT: file,
          ISSUE_NUMBER: "7",
          COMMAND_LABEL: label,
          STAGE_ENABLED: enabled,
          INVESTIGATION_ENABLED: enabled,
        },
      });
      return fs
        .readFileSync(file, "utf8")
        .split("\n")
        .filter((line) => line.endsWith("=true"));
    };
    assert.deepEqual(plan("false"), []);
    assert.deepEqual(plan("true"), ["enabled=true", `${expected}=true`]);
  }
});

const reviewSwitches = (env) => switchMatrixOutputs("claude", env);

test("each review stage is switched off by its own provider and by the automation switch", () => {
  const stages = ["code", "sec", "spec"];
  const off = (env) => {
    const outputs = reviewSwitches(env);
    return stages.filter((stage) => outputs[`${stage}-claude-disabled`] === "true");
  };
  for (const value of [undefined, "", "false"]) {
    assert.deepEqual(off(value === undefined ? {} : { ANTHROPIC_OFF: value }), []);
  }
  assert.deepEqual(off({ ANTHROPIC_OFF: "true" }), stages);
  assert.deepEqual(off({ ORG_ON: "false" }), stages);
  assert.deepEqual(off({ REPO_ON: "false" }), stages);
  assert.deepEqual(off({ REPO_ON: "" }), stages);
  assert.deepEqual(off({ OPENAI_OFF: "true" }), []);
  assert.deepEqual(off({ GOOGLE_OFF: "true" }), []);
  assert.deepEqual(off({ CODE_PROV: "google", GOOGLE_OFF: "true" }), ["code"]);
  assert.deepEqual(off({ SPEC_PROV: "other", ANTHROPIC_OFF: "true" }), ["code", "sec"]);
});

test("each review job needs its stage to be planned and switched on", () => {
  const jobs = jobsOf("review-pull-request.yml");
  const resolveJobs = jobsOf("_resolve-pr-context.yml");
  const planned = "needs.resolve-pr-context.outputs";
  for (const [job, plan, stage] of [
    ["review-code", "run-code-review", "code"],
    ["review-security", "run-security-review", "sec"],
    ["verify-spec", "run-spec-verify", "spec"],
  ]) {
    const flag = `${stage}-claude-disabled`;
    assert.equal(
      jobs[job].if,
      `\${{ ${planned}.${plan} == 'true' && ${planned}.${flag} != 'true' }}`,
    );
    assert.equal(
      resolveJobs["resolve-pr-context"].outputs[flag],
      `\${{ steps.cred.outputs.${flag} || 'false' }}`,
    );
  }
  const action = parseWorkflow(
    fs.readFileSync(path.join(__dirname, "../actions/run-automation-script/action.yml"), "utf8"),
  );
  assert.equal(
    action.outputs["spec-claude-disabled"].value,
    `\${{ steps.bash.outputs.spec-claude-disabled }}`,
  );
});

test("a spec review that did not run counts as skipped only while it is switched off", async () => {
  const { reduceSpecVerifyStage } = await import(
    "../../packages/automation-core/src/capabilities/pull-request-review/spec-verify-degradation.ts"
  );
  const statusOf = (env, result, isSameRepo = true) => {
    const flags = JSON.parse(reviewSwitches(env)["switch-flags"]);
    return reduceSpecVerifyStage({
      headSha: "a".repeat(40),
      specSkip: false,
      runSpecVerify: true,
      specResult: result,
      specArtifactData: null,
      isSameRepo,
      degradation: {
        automationDisabled: flags.automationOff,
        specProviderDisabled: flags.specProviderDisabled,
        specLegOutcomes: [{ legId: "spec-verify", result }],
      },
      failureReasons: [],
      degradedReasons: [],
    }).specStatus;
  };
  for (const env of [{ ANTHROPIC_OFF: "true" }, { ORG_ON: "false" }]) {
    assert.equal(statusOf(env, "skipped"), "skip");
    assert.equal(statusOf(env, "failure"), "hold");
    assert.equal(statusOf(env, "skipped", false), "hold");
  }
  for (const result of ["skipped", "failure", "cancelled", "success"]) {
    assert.equal(statusOf({}, result), "hold", result);
  }
});

test("the unblock publish job skips disabled and no-op runs, runs on work or failure, and its absence reads as skipped", () => {
  const { on, jobs } = parseWorkflow(
    fs.readFileSync(path.join(WORKFLOWS, "unblock-pull-request.yml"), "utf8"),
  );
  assert.equal(
    jobs["resolve-unblock"].outputs["stage-enabled"],
    `\${{ steps.config.outputs.stage-enabled }}`,
  );
  const publishes = (result, outputs) =>
    evaluate(jobs[RUNS_UNLESS_STAGE_IS_OFF].if, {
      needs: { "resolve-unblock": { result, outputs } },
    });
  assert.equal(publishes("success", { "pr-number": "7", "stage-enabled": "false" }), false);
  assert.equal(
    publishes("success", { "pr-number": "7", "stage-enabled": "true", "should-publish": "false" }),
    false,
  );
  assert.equal(
    publishes("success", { "pr-number": "7", "stage-enabled": "true", "should-publish": "true" }),
    true,
  );
  assert.equal(publishes("failure", { "pr-number": "7", "stage-enabled": "" }), true);
  assert.equal(publishes("failure", { "pr-number": "7" }), true);
  assert.equal(publishes("skipped", {}), false);

  const { computeUnblockResolution } = require("./automation-unblock-ops.mjs");
  assert.equal(computeUnblockResolution({ unblockEligible: "false" }).shouldPublish, false);
  assert.equal(computeUnblockResolution({ unblockEligible: "true" }).shouldPublish, true);
  assert.equal(computeUnblockResolution({ unblockShouldEscalate: "true" }).shouldPublish, true);
  assert.equal(computeUnblockResolution({ staleBaseVerdict: "exit-synced" }).shouldPublish, true);
  assert.equal(
    computeUnblockResolution({ staleBaseVerdict: "escalate-conflict" }).shouldPublish,
    true,
  );
  assert.equal(computeUnblockResolution({ staleBaseVerdict: "exit-no-work" }).shouldPublish, false);

  const outputOf = (name, publishJob, resolveJob = {}) =>
    evaluate(on.workflow_call.outputs[name].value, {
      jobs: { [RUNS_UNLESS_STAGE_IS_OFF]: publishJob, "resolve-unblock": resolveJob },
    });
  assert.equal(outputOf("unblock-status", { result: "skipped", outputs: {} }), "skipped");
  assert.equal(
    outputOf(
      "unblock-status",
      { result: "skipped", outputs: {} },
      { outputs: { "eval-status": "already-attempted-head" } },
    ),
    "already-attempted-head",
  );
  assert.equal(
    outputOf("unblock-status", { result: "success", outputs: { "unblock-status": "unblocked" } }),
    "unblocked",
  );
  assert.equal(
    outputOf("unblock-status", { result: "failure", outputs: { "unblock-status": "" } }),
    "",
  );
  assert.equal(outputOf("pushed", { result: "skipped", outputs: {} }), "false");
  assert.equal(outputOf("pushed", { result: "success", outputs: { pushed: "true" } }), "true");
  assert.equal(
    outputOf("head-sha", { result: "skipped", outputs: {} }, { outputs: { "head-sha": "abc123" } }),
    "abc123",
  );
  assert.equal(
    outputOf(
      "traceparent",
      { result: "skipped", outputs: {} },
      { outputs: { traceparent: "00-trace-span-01" } },
    ),
    "00-trace-span-01",
  );
});

test("a disabled unblock stage is skipped: no round, no write token, no comment, no label", async () => {
  const payload = path.join(makeTemporaryDirectory("kill-switch-"), "payload.json");
  fs.writeFileSync(
    payload,
    JSON.stringify({
      unblockEnabled: false,
      prNumber: 7,
      headSha: "a".repeat(40),
      maxRounds: 3,
      labels: [],
    }),
  );
  const { output } = runCore("evaluate-unblock", { AUTOMATION_PAYLOAD_FILE: payload });
  assert.equal(output("unblock-eligible"), "false");
  assert.equal(output("unblock-should-escalate"), "false");
  assert.equal(output("unblock-round"), "0");
  assert.equal(output("unblock-status"), "skipped");

  const { stageUnblockPublish } = await import("./automation-unblock-ops.mjs");
  const outputs = {};
  await stageUnblockPublish({
    github: {},
    context: { repo: { owner: "o", repo: "r" } },
    core: {
      info() {},
      setOutput: (name, value) => {
        outputs[name] = value;
      },
    },
    env: {
      PR_NUMBER: "7",
      ELIGIBLE: output("unblock-eligible"),
      SHOULD_ESCALATE: output("unblock-should-escalate"),
      EVAL_STATUS: output("unblock-status"),
      COMMENT_PAYLOAD: path.join(path.dirname(payload), "comment.json"),
      SUMMARY_PAYLOAD: path.join(path.dirname(payload), "summary.json"),
    },
  });
  assert.equal(outputs["should-post"], "false");
  assert.equal(outputs["escalation-label"], "");
  assert.equal(outputs["round-marker"], "");
});
