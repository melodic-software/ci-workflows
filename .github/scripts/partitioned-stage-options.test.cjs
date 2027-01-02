"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { pathToFileURL } = require("node:url");

const { evaluate } = require("./actions-expression.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

function readWorkflow(name) {
  return parseWorkflow(fs.readFileSync(path.join(__dirname, "../workflows", name), "utf8"));
}

function render(expression, contexts) {
  return evaluate(
    String(expression)
      .replaceAll("\\", "\\\\")
      .replaceAll("matrix.partition", "inputs.matrix-partition"),
    contexts,
  );
}

async function loadScript(relativePath) {
  return import(pathToFileURL(path.join(__dirname, relativePath)).href);
}

async function resolveLeg(leg, partition, stageFlags) {
  const { resolveWorkflowOptions } = await loadScript(
    "../actions/resolve-workflow-options/resolve.ts",
  );
  const stage = readWorkflow("_partitioned-agent-stage.yml").jobs;
  const optionsStep = Object.values(readWorkflow("_execute-agent.yml").jobs)
    .flatMap((job) => job.steps ?? [])
    .find((step) => step.id === "opts");
  const inputs = { "stage-flags": stageFlags, "options-json": "{}", "matrix-partition": partition };
  return resolveWorkflowOptions({
    optionsJson: render(stage[leg].with["options-json"], { inputs }),
    defaultsJson: optionsStep.with["defaults-json"],
  });
}

for (const leg of ["run-primary", "run-fallback"]) {
  test(`${leg} hands each partition its own context and turn limit`, async () => {
    const partition = { id: "02", artifact: "ctx", max_turns: "30" };
    const pick = (resolved) => [
      resolved["context-artifact"],
      resolved["context-subdir"],
      resolved["max-turns"],
      resolved["allowed-tools"],
    ];
    const readOnly = "Read\nGrep\nGlob";

    const split = await resolveLeg(leg, partition, "primary=true;metered=false;partitions=2");
    assert.deepEqual(pick(split), ["ctx", "02", "30", readOnly]);

    const whole = await resolveLeg(leg, partition, "primary=true;metered=false;partitions=1");
    assert.deepEqual(pick(whole), ["ctx", "", "30", readOnly]);
  });
}

async function selectPending(env) {
  const { selectPendingPartitions } = await loadScript("partitioned-leg-ops.mjs");
  const outputs = {};
  selectPendingPartitions({
    core: {
      setOutput: (name, value) => {
        outputs[name] = value;
      },
    },
    env: {
      STAGE: "code-review",
      PRIOR_LEG: "primary",
      PARTITION_MATRIX: '{"partition":[{"id":"01"}]}',
      ...env,
    },
  });
  return outputs;
}

function readAgentOutputs(unit) {
  const { outputs } = readWorkflow("_execute-agent.yml").jobs["run-agent"];
  const steps = { normalize: { outputs: unit }, "review-outcome": { outputs: {} } };
  const names = ["outcome", "handoff", "failure-class", "needs-fallback"];
  return Object.fromEntries(names.map((name) => [name, evaluate(outputs[name], { steps })]));
}

const REVIEW_FALLBACK = {
  "fallback-provider": "anthropic",
  "fallback-credential-kind": "fallback",
  "fallback-model": "best",
  "fallback-tool-profile": "",
};

test("stage flags alone select the no-key fallback when the primary credential is missing", async () => {
  assert.deepEqual(
    await selectPending({
      STAGE_FLAGS: "primary=false;metered=false;partitions=1;provider=claude",
      PRIOR_RESULT: "skipped",
    }),
    {
      run: "true",
      "pending-matrix": '{"partition":[{"id":"01"}]}',
      "fallback-reason": "no-key",
      ...REVIEW_FALLBACK,
    },
  );
});

test("the planner treats the primary leg as missing whenever run-primary is gated off", async () => {
  const { jobs } = readWorkflow("_partitioned-agent-stage.yml");
  const plan = jobs["select-fallback-partitions"].steps.find((step) => step.id === "plan");
  const planned = [];
  for (const stageFlags of [
    "primary=False;metered=false;partitions=1;provider=claude",
    "primary=FALSE;metered=false;partitions=2;provider=claude",
    "primary=false;primary=true;metered=false;partitions=1;provider=claude",
  ]) {
    const contexts = { inputs: { "stage-flags": stageFlags } };
    const outputs = await selectPending({
      STAGE_FLAGS: render(plan.env.STAGE_FLAGS, contexts),
      HAS_PRIMARY_KEY: render(plan.env.HAS_PRIMARY_KEY, contexts),
      PRIOR_RESULT: "skipped",
    });
    planned.push([
      String(render(jobs["run-primary"].if, contexts)),
      outputs.run,
      outputs["fallback-reason"],
    ]);
  }
  const fallbackOnly = ["false", "true", "no-key"];
  assert.deepEqual(planned, [fallbackOnly, fallbackOnly, fallbackOnly]);
});

test("a primary run that a limit refused gets its fallback although its job succeeded", async () => {
  const stage = readWorkflow("_partitioned-agent-stage.yml");
  const job = stage.jobs["select-fallback-partitions"];
  const plan = job.steps.find((step) => step.id === "plan");
  const inputs = {
    "stage-flags": "primary=true;metered=false;partitions=1;provider=claude",
    "retry-outcome": stage.on.workflow_call.inputs["retry-outcome"].default,
  };
  for (const [failureClass, handoff, expected] of [
    ["rate-limit", "false", ["true", "limit-stop"]],
    ["credit-stop", "", ["true", "credit-stop"]],
    ["auth", "false", ["true", "auth"]],
    ["overloaded", "false", ["true", ""]],
    ["schema-invalid", "false", ["false", ""]],
    ["", "false", ["false", ""]],
  ]) {
    const outputs = readAgentOutputs({ "failure-class": failureClass, handoff });
    const contexts = { inputs, needs: { "run-primary": { result: "success", outputs } } };
    assert.equal(String(render(job.if, contexts)), expected[0], failureClass);
    const planned = await selectPending({
      STAGE_FLAGS: inputs["stage-flags"],
      PRIOR_RESULT: render(plan.env.PRIOR_RESULT, contexts),
      PRIOR_HANDOFF: render(plan.env.PRIOR_HANDOFF, contexts),
      PRIOR_FAILURE_CLASS: render(plan.env.PRIOR_FAILURE_CLASS, contexts),
    });
    assert.deepEqual([planned.run, planned["fallback-reason"]], expected, failureClass);
  }
});

test("a fallback names a limit only when a limit stopped the primary run", async () => {
  for (const [reason, failureClass, fallbackReason] of [
    ["limit-stop", "rate-limit", "limit-stop"],
    ["", "rate-limit", "limit-stop"],
    ["credit-stop", "credit-stop", "credit-stop"],
    ["auth", "auth", "auth"],
    ["", "auth", "auth"],
    ["", "shell-failed", ""],
    ["", "timeout", ""],
    ["", "overloaded", ""],
    ["", "schema-invalid", ""],
    ["", "", ""],
  ]) {
    const outputs = await selectPending({
      STAGE_FLAGS: "primary=true;metered=false;partitions=1;provider=claude",
      PRIOR_RESULT: "failure",
      PRIOR_HANDOFF_REASON: reason,
      PRIOR_FAILURE_CLASS: failureClass,
    });
    assert.equal(outputs.run, "true", failureClass);
    assert.equal(outputs["fallback-reason"], fallbackReason, failureClass);
  }
});

test("the second attempt is told the true reason why the first attempt stopped", async () => {
  const { jobs } = readWorkflow("_partitioned-agent-stage.yml");
  const plan = jobs["select-fallback-partitions"].steps.find((step) => step.id === "plan");
  const applyStep = readWorkflow("_execute-agent.yml").jobs["run-agent"].steps.find(
    (step) => step.name === "Apply prior checkpoint patch",
  );
  const { resolveWorkflowOptions } = await loadScript(
    "../actions/resolve-workflow-options/resolve.ts",
  );
  const stageFlags = "primary=true;metered=false;partitions=1;provider=claude";
  const inputs = { "stage-flags": stageFlags, "options-json": "{}", "retry-outcome": "failure" };
  const told = {};
  const expected = {
    timeout: "timeout",
    overloaded: "overloaded",
    "no-execution": "no-execution",
    "sandbox-unavailable": "sandbox-unavailable",
    "schema-invalid": "schema-invalid",
    other: "other",
    "rate-limit": "limit-stop",
    "credit-stop": "credit-stop",
    auth: "auth",
    "": "",
  };
  for (const failureClass of Object.keys(expected)) {
    const primary = {
      result: "success",
      outputs: {
        ...readAgentOutputs({
          outcome: "failure",
          handoff: "false",
          "failure-class": failureClass,
        }),
        "patch-artifact": "prior.patch",
      },
    };
    const planned = await selectPending({
      STAGE_FLAGS: stageFlags,
      PRIOR_RESULT: render(plan.env.PRIOR_RESULT, { inputs, needs: { "run-primary": primary } }),
      PRIOR_FAILURE_CLASS: primary.outputs["failure-class"],
    });
    assert.equal(planned.run, "true", failureClass);
    const contexts = {
      inputs,
      needs: { "run-primary": primary, "select-fallback-partitions": { outputs: planned } },
    };
    const { with: fallback } = jobs["run-fallback"];
    const options = resolveWorkflowOptions({
      optionsJson: render(fallback["options-json"], contexts),
    });
    assert.equal(options["prior-patch-artifact"], "prior.patch");
    told[failureClass] = evaluate(applyStep.env.FALLBACK_REASON, {
      inputs: { "fallback-reason": render(fallback["fallback-reason"], contexts) },
      steps: { opts: { outputs: options } },
    });
  }
  assert.deepEqual(told, expected);
});

test("a selected fallback always carries a matrix", async () => {
  const expected = {
    run: "true",
    "pending-matrix": '{"partition":[{"id":"01"}]}',
    "fallback-reason": "",
    ...REVIEW_FALLBACK,
  };
  assert.deepEqual(
    await selectPending({
      STAGE_FLAGS: "primary=true;metered=false;partitions=1;provider=claude",
      PRIOR_RESULT: "failure",
    }),
    expected,
  );
  assert.deepEqual(
    await selectPending({
      STAGE_FLAGS: "primary=true;metered=false;partitions=2;provider=claude",
      PRIOR_RESULT: "success",
      PRIOR_HANDOFF: "true",
    }),
    expected,
  );
  assert.deepEqual(
    await selectPending({
      STAGE_FLAGS: "primary=true;metered=false;partitions=1;provider=openai",
      EFFECTIVE_PROVIDER: "anthropic",
      PRIOR_RESULT: "success",
      PRIOR_HANDOFF: "true",
    }),
    expected,
  );
});

const SPLIT_FLAGS = "primary=true;metered=false;partitions=2;provider=claude";
const PASSED = { outcome: "success", handoff: "false" };
const HANDED_OFF = { outcome: "failure", handoff: "true", "failure-class": "rate-limit" };
const LOGGED_OUT = { outcome: "failure", handoff: "true", "failure-class": "auth" };
const REFUSED = { outcome: "failure", handoff: "false", "failure-class": "rate-limit" };
const BROKEN = { outcome: "failure", handoff: "false", "failure-class": "timeout", isRed: true };

// https://docs.github.com/en/actions/how-tos/reuse-automations/reuse-workflows#using-outputs-from-a-reusable-workflow
function keepLastSetOutputs(units) {
  const set = units
    .filter(({ isRed }) => !isRed)
    .flatMap((unit) => Object.entries(readAgentOutputs(unit)).filter(([, value]) => value));
  return {
    result: units.some(({ isRed }) => isRed) ? "failure" : "success",
    outputs: Object.fromEntries(set),
  };
}

function writePrimaryArtifacts(units) {
  const [outputs, telemetry] = ["primary-outputs-", "primary-otel-"].map(makeTemporaryDirectory);
  for (const [index, unit] of units.entries()) {
    const leg = `p0${index + 1}-primary`;
    const record = {
      v: 1,
      stage: "code-review",
      legId: leg,
      outcome: unit.outcome,
      handoff: unit.handoff === "true",
      failureClass: unit["failure-class"] ?? "",
      runAttempt: 1,
    };
    fs.writeFileSync(
      path.join(telemetry, `automation-otel-code-review-${leg}-1.jsonl`),
      JSON.stringify(record),
    );
    if (unit.outcome === "success") {
      const name = `automation-structured-output-code-review-${leg}-1.json`;
      fs.writeFileSync(path.join(outputs, name), "{}");
    }
  }
  return { OUT_DIR: outputs, OTEL_DIR: telemetry };
}

for (const [name, units, isStarted, pending] of [
  ["every agent succeeded", [PASSED, PASSED], false, []],
  ["the first agent handed off and the last one succeeded", [HANDED_OFF, PASSED], true, ["01"]],
  ["the login of the first agent alone failed", [LOGGED_OUT, PASSED], true, ["01"]],
  ["the last agent handed off", [PASSED, HANDED_OFF], true, ["02"]],
  ["every agent handed off", [HANDED_OFF, HANDED_OFF], true, ["01", "02"]],
  ["a limit refused the first agent, whose job ended green", [REFUSED, PASSED], true, []],
  ["the job of an agent failed", [BROKEN, PASSED], true, []],
  ["one job failed and another agent handed off", [BROKEN, HANDED_OFF], true, ["02"]],
]) {
  test(`a stage in two partitions ${isStarted ? "starts" : "does not start"} the job that selects fallbacks when ${name}`, async () => {
    const primary = keepLastSetOutputs(units);
    const inputs = { "stage-flags": SPLIT_FLAGS, "retry-outcome": "none" };
    const needs = { "run-primary": primary };
    const { jobs } = readWorkflow("_partitioned-agent-stage.yml");
    assert.equal(evaluate(jobs["select-fallback-partitions"].if, { inputs, needs }), isStarted);

    const planned = await selectPending({
      STAGE_FLAGS: SPLIT_FLAGS,
      PARTITION_MATRIX: '{"partition":[{"id":"01"},{"id":"02"}]}',
      PRIOR_RESULT: primary.result,
      PRIOR_HANDOFF: primary.outputs.handoff,
      PRIOR_FAILURE_CLASS: primary.outputs["failure-class"],
      ...writePrimaryArtifacts(units),
    });
    assert.equal(planned.run, String(pending.length > 0), "no fallback may be lost");
    if (pending.length > 0) {
      const { partition } = JSON.parse(planned["pending-matrix"]);
      assert.deepEqual(
        partition.map(({ id }) => id),
        pending,
      );
    }
  });
}

test("a stage whose fallback selection was skipped runs no fallback and keeps the primary result", () => {
  const stage = readWorkflow("_partitioned-agent-stage.yml");
  const needs = {
    "run-primary": { result: "success" },
    "select-fallback-partitions": { result: "skipped", outputs: {} },
  };
  assert.equal(evaluate(stage.jobs["run-fallback"].if, { needs }), false);
  const jobs = {
    "run-primary": { result: "success", outputs: readAgentOutputs(PASSED) },
    "run-fallback": { result: "skipped", outputs: {} },
  };
  const { outputs } = stage.on.workflow_call;
  assert.equal(evaluate(outputs.outcome.value, { jobs }), "success");
  assert.equal(
    evaluate(outputs["partition-outcomes"].value, { jobs }),
    "primary,success,,,false,;fallback,skipped,,,,",
  );
});
