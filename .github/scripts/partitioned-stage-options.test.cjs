"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { pathToFileURL } = require("node:url");

const { evaluate } = require("./actions-expression.cjs");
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
    ["schema-invalid", "false", ["false", ""]],
    ["", "false", ["false", ""]],
  ]) {
    const outputs = { "failure-class": failureClass, handoff };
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
