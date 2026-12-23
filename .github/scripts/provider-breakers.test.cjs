"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { evaluate } = require("./actions-expression.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const CORE_CLI = path.join(__dirname, "../actions/run-automation-core/cli.ts");
const WORKFLOWS = path.join(__dirname, "../workflows");
const jobsOf = (file) =>
  parseWorkflow(fs.readFileSync(path.join(WORKFLOWS, file), "utf8")).jobs;

const BREAKERS = ["ANTHROPIC", "OPENAI", "GOOGLE"].map(
  (name) => `${name}_PROVIDER_DISABLED`,
);
const RUNS_AN_AGENT = /_(?:partitioned-agent-stage|execute-agent)\.yml$/u;
const HAS_ITS_OWN_SWITCH_STEP = "review-pull-request.yml";
const LANES = fs
  .readdirSync(WORKFLOWS)
  .filter((file) => file.endsWith(".yml") && !file.startsWith("_"))
  .filter((file) =>
    Object.values(jobsOf(file) ?? {}).some(({ uses }) =>
      RUNS_AN_AGENT.test(uses ?? ""),
    ),
  )
  .filter((file) => file !== HAS_ITS_OWN_SWITCH_STEP);

const configStepOf = (file) =>
  Object.values(jobsOf(file))
    .flatMap(({ steps }) => steps ?? [])
    .find((step) => step.with?.command === "resolve-config");

/** Runs a command of the core action; returns its outputs and its step summary. */
function runCore(command, env, stage = "", config = undefined) {
  const dir = makeTemporaryDirectory("provider-breakers-");
  if (config !== undefined) {
    fs.writeFileSync(path.join(dir, "automation.json"), JSON.stringify(config));
  }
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
    output: (name) =>
      new RegExp(`^${name}(?:=|<<(\\S+)\\n)(.*)$`, "mu").exec(output)?.[2] ??
      "",
    raw: output,
    summary: fs.readFileSync(files.GITHUB_STEP_SUMMARY, "utf8"),
  };
}

test("every lane that runs an agent passes the three breakers to its configuration", () => {
  assert.equal(LANES.length, 9);
  for (const file of LANES) {
    const { env } = configStepOf(file);
    for (const name of BREAKERS) {
      assert.equal(env?.[name], `\${{ vars.${name} == 'true' }}`, file);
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
      const off = resolve(Object.fromEntries(BREAKERS.map((b) => [b, value])));
      assert.equal(
        off.raw.replaceAll(/ghadelimiter_\S+/gu, ""),
        unset.raw.replaceAll(/ghadelimiter_\S+/gu, ""),
      );
      assert.equal(off.summary, unset.summary);
    }
    const others = resolve({
      OPENAI_PROVIDER_DISABLED: "true",
      GOOGLE_PROVIDER_DISABLED: "true",
    });
    assert.equal(others.output("stage-enabled"), unset.output("stage-enabled"));
  });

  test(`${file} does not start while its provider is off, and says why`, () => {
    for (const env of [{}, { AUTOMATION_WRITE_SUMMARY: "false" }]) {
      const { output, summary } = resolve({
        ANTHROPIC_PROVIDER_DISABLED: "true",
        ...env,
      });
      assert.equal(output("stage-enabled"), "false");
      assert.equal(output("investigation-enabled"), "false");
      assert.match(summary, /ANTHROPIC_PROVIDER_DISABLED/u);
    }
  });
}

test("the breaker follows the provider that the stage would use", () => {
  for (const [provider, breaker] of [
    ["claude", "ANTHROPIC_PROVIDER_DISABLED"],
    ["codex", "OPENAI_PROVIDER_DISABLED"],
    ["openai-compatible", "OPENAI_PROVIDER_DISABLED"],
    ["gemini", "GOOGLE_PROVIDER_DISABLED"],
    ["ollama", ""],
  ]) {
    for (const name of BREAKERS) {
      const { output } = runCore(
        "resolve-config",
        { AUTOMATION_PROVIDER: provider, [name]: "true" },
        "code-review",
      );
      assert.equal(
        output("stage-enabled"),
        String(name !== breaker),
        `${provider} with ${name}`,
      );
    }
  }
});

test("the breaker follows the provider that automation.json sets for the stage", () => {
  const config = { stages: { "code-review": { provider: "codex" } } };
  for (const name of BREAKERS) {
    const { output } = runCore(
      "resolve-config",
      { [name]: "true" },
      "code-review",
      config,
    );
    assert.equal(
      output("stage-enabled"),
      String(name !== "OPENAI_PROVIDER_DISABLED"),
      name,
    );
  }
});

const STAGE_ON = "steps.config.outputs.stage-enabled == 'true'";
const ISSUE_SELECTED = "steps.allocate.outputs.selected-issue != ''";
const ENABLED = ".outputs.enabled == 'true'";
const SELECTED = ".outputs.selected-issue != ''";
const SHOULD_RUN = ".outputs.should-run == 'true'";
const HAS_PARTITIONS = ".outputs.partition-count != ''";
/** The condition on each step after the configuration that acts, and on each later job. */
const GATES = {
  "explore.yml": {
    steps: Array(2).fill("steps.plan.outputs.run-explore == 'true'"),
    jobs: {
      "explore-issue": ".outputs.run-explore == 'true'",
      "publish-investigation": ENABLED,
    },
  },
  "implement-work-item.yml": {
    steps: [...Array(3).fill(STAGE_ON), ...Array(3).fill(ISSUE_SELECTED)],
    jobs: {
      "implement-issue": SELECTED,
      "push-work": SELECTED,
      "publish-work": SELECTED,
    },
  },
  "research.yml": {
    steps: Array(2).fill("steps.plan.outputs.run-research == 'true'"),
    jobs: {
      "research-issue": ".outputs.run-research == 'true'",
      "publish-investigation": ENABLED,
    },
  },
  "run-mutation-tests.yml": {
    steps: [STAGE_ON],
    jobs: {
      "generate-mutants": ENABLED,
      "build-mutation-partitions": ENABLED,
      "run-mutation-partition": HAS_PARTITIONS,
      "resolve-survivor-triage": HAS_PARTITIONS,
      "triage-survivors": ".outputs.diff-survivors-count != ''",
      "publish-mutation-report": ENABLED,
    },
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
    derivedOutputs: {
      "can-publish": "steps.plan.outputs.simplify-should-run == 'true'",
    },
  },
  "tidy-code.yml": {
    steps: Array(3).fill(STAGE_ON),
    jobs: {
      "tidy-code": SHOULD_RUN,
      "push-tidying": ".outputs.can-publish == 'true'",
      "publish-tidying": SHOULD_RUN,
    },
    derivedOutputs: {
      "can-publish": "steps.plan.outputs.tidy-should-run == 'true'",
    },
  },
  "triage-work-item.yml": {
    steps: [STAGE_ON],
    jobs: { "triage-work-item": ENABLED, "apply-triage": ENABLED },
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
const PURE_LOCAL_SCRIPTS = new Set([PLANS_ONLY, "unblock:finalize-resolution"]);
const PICKS_WORK = ["allocate-wip-slots", "simplify-code", "tidy-code"];
const RUNS_UNLESS_STAGE_IS_OFF = "publish-unblock";
const isRequired = (condition, gate) =>
  !condition.includes("||") && condition.includes(gate);

test("the gates cover every lane that runs an agent", () => {
  assert.deepEqual(Object.keys(GATES), LANES);
});

for (const [file, gates] of Object.entries(GATES)) {
  test(`${file} gets no token and runs no later job unless it starts`, () => {
    const jobs = jobsOf(file);
    const [first] = Object.values(jobs);
    const at = first.steps.findIndex(({ id }) => id === "config");
    const conditions = first.steps
      .slice(at + 1)
      .filter(({ uses, with: inputs }) => {
        const acts =
          /request-lane-token|run-automation-script|collect-investigation-context/u.test(
            uses,
          ) || PICKS_WORK.includes(inputs?.command);
        return acts && !PURE_LOCAL_SCRIPTS.has(inputs?.script);
      })
      .map((step) => step.if ?? "");
    assert.equal(conditions.length, gates.steps.length);
    for (const [index, gate] of gates.steps.entries()) {
      assert.ok(isRequired(conditions[index], gate), conditions[index]);
    }
    for (const [job, gate] of Object.entries(gates.jobs)) {
      assert.ok(isRequired(jobs[job].if, gate), `${job}: ${jobs[job].if}`);
    }
    for (const [outputName, requiredTerm] of Object.entries(
      gates.derivedOutputs ?? {},
    )) {
      const expr = String(first.outputs?.[outputName] ?? "");
      assert.ok(
        isRequired(expr, requiredTerm),
        `${file} output ${outputName}: ${expr}`,
      );
    }
    for (const [job, requiredOutputs] of Object.entries(
      gates.agentGatedJobs ?? {},
    )) {
      const expr = String(jobs[job].if ?? "");
      for (const outputTerm of requiredOutputs) {
        assert.ok(expr.includes(outputTerm), `${job}: ${expr}`);
      }
    }
    const agentGatedJobNames = new Set(Object.keys(gates.agentGatedJobs ?? {}));
    const ungated = Object.keys(jobs)
      .slice(1)
      .filter(
        (job) =>
          job !== RUNS_UNLESS_STAGE_IS_OFF && !agentGatedJobNames.has(job),
      )
      .filter(
        (job) =>
          !Object.values(gates.jobs).some((gate) =>
            (jobs[job].if ?? "").includes(gate),
          ),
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

/** The switch step's outputs for a review whose three stages use Claude. */
function reviewSwitches(env) {
  const file = path.join(makeTemporaryDirectory("review-switches-"), "output");
  execFileSync(
    "bash",
    [path.join(__dirname, "automation-pr-switch-matrix.sh")],
    {
      env: {
        PATH: process.env.PATH,
        GITHUB_OUTPUT: file,
        ORG_ON: "true",
        REPO_ON: "true",
        CODE_PROV: "claude",
        SEC_PROV: "claude",
        SPEC_PROV: "claude",
        ...env,
      },
    },
  );
  return Object.fromEntries(
    fs
      .readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .map((line) => line.split(/=(.*)/su).slice(0, 2)),
  );
}

test("each review stage is switched off by its own provider and by the automation switch", () => {
  const stages = ["code", "sec", "spec"];
  const off = (env) => {
    const outputs = reviewSwitches(env);
    return stages.filter(
      (stage) => outputs[`${stage}-claude-disabled`] === "true",
    );
  };
  for (const value of [undefined, "", "false"]) {
    assert.deepEqual(
      off(value === undefined ? {} : { ANTHROPIC_OFF: value }),
      [],
    );
  }
  assert.deepEqual(off({ ANTHROPIC_OFF: "true" }), stages);
  assert.deepEqual(off({ ORG_ON: "false" }), stages);
  assert.deepEqual(off({ REPO_ON: "false" }), stages);
  assert.deepEqual(off({ REPO_ON: "" }), stages);
  for (const provider of [
    "codex",
    "Codex ",
    "openai-compatible",
    "openai-compatible-http",
  ]) {
    assert.deepEqual(off({ SPEC_PROV: provider, OPENAI_OFF: "true" }), [
      "spec",
    ]);
  }
  assert.deepEqual(off({ SPEC_PROV: "codex", ANTHROPIC_OFF: "true" }), [
    "code",
    "sec",
  ]);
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
    fs.readFileSync(
      path.join(__dirname, "../actions/run-automation-script/action.yml"),
      "utf8",
    ),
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

test("the unblock publish job starts unless the stage is switched off, and its absence reads as skipped", () => {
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
  assert.equal(publishes("success", { "stage-enabled": "false" }), false);
  assert.equal(publishes("success", { "stage-enabled": "true" }), true);
  assert.equal(publishes("failure", { "stage-enabled": "" }), true);
  assert.equal(publishes("failure", {}), true);
  assert.equal(publishes("skipped", {}), false);

  const statusOf = (publishJob) =>
    evaluate(on.workflow_call.outputs["unblock-status"].value, {
      jobs: { [RUNS_UNLESS_STAGE_IS_OFF]: publishJob },
    });
  assert.equal(statusOf({ result: "skipped", outputs: {} }), "skipped");
  assert.equal(
    statusOf({ result: "success", outputs: { "unblock-status": "unblocked" } }),
    "unblocked",
  );
  assert.equal(
    statusOf({ result: "failure", outputs: { "unblock-status": "" } }),
    "",
  );
});

test("a disabled unblock stage is skipped: no round, no write token, no comment, no label", async () => {
  const payload = path.join(makeTemporaryDirectory("breaker-"), "payload.json");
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
  const { output } = runCore("evaluate-unblock", {
    AUTOMATION_PAYLOAD_FILE: payload,
  });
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
  assert.equal(outputs["needs-human-label"], "false");
  assert.equal(outputs["round-marker"], "");
});
