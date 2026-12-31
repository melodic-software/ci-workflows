"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { pathToFileURL } = require("node:url");

const { evaluate } = require("./actions-expression.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const READ_ONLY_TOOLS = "Read\nGrep\nGlob";
const LOADED_TOOLS = `${READ_ONLY_TOOLS}\nWebFetch\nWebSearch`;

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

const mutationNeeds = {
  "resolve-mutation-plan": {
    outputs: {
      provider: "claude",
      "context-artifact": "plan-context",
      "head-sha": "a".repeat(40),
      "max-turns": "30",
    },
  },
  "resolve-survivor-triage": { outputs: { "triage-context-artifact": "triage-context" } },
};

async function resolveMutationLeg(jobName, partition) {
  const { resolveWorkflowOptions } = await loadScript(
    "../actions/resolve-workflow-options/resolve.ts",
  );
  const caller = readWorkflow("run-mutation-tests.yml").jobs[jobName].with;
  const stage = readWorkflow("_partitioned-agent-stage.yml").jobs;
  const agentSteps = Object.values(readWorkflow("_execute-agent.yml").jobs)
    .flatMap((job) => job.steps ?? [])
    .filter((step) => step.id === "opts");
  const inputs = {
    "stage-flags": "primary=true;metered=false;partitions=1;provider=claude",
    "options-json": render(caller["options-json"], { needs: mutationNeeds }),
    "matrix-partition": partition,
  };
  return ["run-primary", "run-fallback"].map((leg) =>
    resolveWorkflowOptions({
      optionsJson: render(stage[leg].with["options-json"], { inputs }),
      defaultsJson: agentSteps[0].with["defaults-json"],
    }),
  );
}

function pick(resolved) {
  return {
    allowed: resolved["allowed-tools"],
    loaded: resolved.tools,
    exportPatch: resolved["export-patch"],
    context: resolved["context-artifact"],
    ref: resolved["checkout-ref"],
    maxTurns: resolved["max-turns"],
  };
}

test("both mutation agent stages stay read-only and export no patch on either leg", async () => {
  const generate = await resolveMutationLeg("generate-mutants", {
    id: "01",
    artifact: "",
    max_turns: "",
  });
  const generated = {
    allowed: READ_ONLY_TOOLS,
    loaded: LOADED_TOOLS,
    exportPatch: "false",
    context: "plan-context",
    ref: "a".repeat(40),
    maxTurns: "30",
  };
  assert.deepEqual(generate.map(pick), [generated, generated]);

  const triage = await resolveMutationLeg("triage-survivors", {
    id: "t01",
    artifact: "triage-context",
    max_turns: "30",
  });
  const triaged = { ...generated, context: "triage-context" };
  assert.deepEqual(triage.map(pick), [triaged, triaged]);
});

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
