"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { test } = require("node:test");

const { evaluate, evaluateTemplate, readAssignments } = require("./actions-expression.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { flattenSteps } = require("./workflow-steps.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");
const { tiers } = require("../actions/reconcile-ci-budget-failover/runner-tiers.json");

const REPO_ROOT = path.join(__dirname, "..", "..");
const WORKFLOW_PATH = path.join(REPO_ROOT, ".github", "workflows", "ad-hoc-agent.yml");
const OUTCOME_WORKFLOW_PATH = path.join(REPO_ROOT, ".github/workflows/_report-ad-hoc-outcome.yml");
const LANES_ENABLED = { AUTOMATION_LANES_ENABLED: "true", AUTOMATION_LANES_REPO_ENABLED: "true" };

test("the first runner tier, unblock policy and ad-hoc budget literal agree", async () => {
  const { ALLOWED_PRIVATE_BUDGET_TIERS } = await import("./automation-unblock-resolve-pr.mjs");
  const wf = parseWorkflow(fs.readFileSync(WORKFLOW_PATH, "utf8"));
  const primary = tiers[0];
  assert.equal(primary.kind, "primary-budget");
  const literal = /vars\.CI_BUDGET_ACTIVE_TIER == '([^']+)'/u.exec(wf.jobs["verify-trigger"].if);
  assert.equal(literal?.[1], primary.id);
  assert.deepEqual(ALLOWED_PRIVATE_BUDGET_TIERS, new Set(["", primary.id]));
});

test("only a set, non-primary tier pauses private runs before the first runner", () => {
  const wf = parseWorkflow(fs.readFileSync(WORKFLOW_PATH, "utf8"));
  const trigger = wf.jobs["verify-trigger"];
  for (const tier of [undefined, "", ...tiers.map(({ id }) => id), "unknown"]) {
    for (const isPrivate of [true, false]) {
      const contexts = {
        github: { event: { repository: { private: isPrivate } } },
        vars:
          tier === undefined ? LANES_ENABLED : { ...LANES_ENABLED, CI_BUDGET_ACTIVE_TIER: tier },
      };
      const allowed = !isPrivate || !tier || tier === tiers[0].id;
      assert.equal(evaluate(trigger.if, contexts), allowed, `private=${isPrivate} tier=${tier}`);
      if (!allowed) {
        const needs = { "verify-trigger": { result: "skipped" } };
        for (const [event, runs] of [
          ["workflow_dispatch", true],
          ["schedule", false],
        ]) {
          const github = { ...contexts.github, event_name: event };
          const reports = evaluate(wf.jobs["report-outcome"].if, { ...contexts, github, needs });
          assert.equal(reports, runs, event);
        }
      }
    }
  }
});

test("disabled automation switches still skip without reporting a budget pause", () => {
  const wf = parseWorkflow(fs.readFileSync(WORKFLOW_PATH, "utf8"));
  for (const name of Object.keys(LANES_ENABLED)) {
    const contexts = {
      github: { event: { repository: { private: false } } },
      jobs: { "verify-trigger": { result: "skipped" } },
      vars: { ...LANES_ENABLED, [name]: "false" },
    };
    assert.equal(evaluate(wf.jobs["verify-trigger"].if, contexts), false);
    contexts.github.event_name = "workflow_dispatch";
    contexts.needs = contexts.jobs;
    assert.equal(evaluate(wf.jobs["report-outcome"].if, contexts), false);
    assert.equal(evaluate(wf.on.workflow_call.outputs.outcome.value, contexts), "skipped");
  }
});

test("the trusted job stages the named issues before it hands the context to the agent", () => {
  const wf = parseWorkflow(fs.readFileSync(WORKFLOW_PATH, "utf8"));
  const resolve = wf.jobs["resolve-ad-hoc"];
  const order = ["Prepare", "Stage the issues", "Upload"].map((name) =>
    resolve.steps.findIndex((step) => step.name?.startsWith(name)),
  );
  assert.ok(
    order.every((index, at) => index > (order[at - 1] ?? 0)),
    order.join(),
  );
  assert.deepEqual(resolve.permissions, {
    contents: "read",
    issues: "read",
    "pull-requests": "read",
  });
  assert.deepEqual(wf.jobs["run-ad-hoc-agent"].permissions, { contents: "read" });
  const prepare = { outputs: { hold: "false" } };
  for (const [staged, hold] of [
    ["true", "true"],
    ["false", "false"],
    [undefined, "false"],
  ]) {
    const steps = { prepare, "named-issues": { outputs: { hold: staged } } };
    assert.equal(evaluateTemplate(resolve.outputs.hold, { steps }), hold);
  }
});

test("waiting runs stay queued in their concurrency group", () => {
  const { concurrency } = parseWorkflow(fs.readFileSync(WORKFLOW_PATH, "utf8"));
  assert.equal(concurrency.queue, "max");
  assert.equal(concurrency["cancel-in-progress"], false);
});

test("a refused preparation stops the agent and returns a code and separate reason", () => {
  const wf = parseWorkflow(fs.readFileSync(WORKFLOW_PATH, "utf8"));
  const reason = "push-not-allowed";
  const steps = {
    prepare: { outcome: "success", outputs: { "should-run": "false", "skip-reason": reason } },
  };
  const outputs = Object.fromEntries(
    Object.entries(wf.jobs["resolve-ad-hoc"].outputs).map(([key, expression]) => [
      key,
      evaluate(expression, { steps }),
    ]),
  );
  const needs = { "resolve-ad-hoc": { outputs }, "stage-context-repos": { result: "skipped" } };
  for (const job of ["stage-context-repos", "run-ad-hoc-agent", "publish-ad-hoc-result"]) {
    assert.equal(evaluate(wf.jobs[job].if, { needs }), false);
  }
  const { outcome, "refusal-reason": refusal } = wf.on.workflow_call.outputs;
  const jobs = { "report-outcome": { outputs: { outcome: "refused", "refusal-reason": reason } } };
  assert.equal(evaluate(outcome.value, { jobs }), "refused");
  assert.equal(evaluate(refusal.value, { jobs }), reason);
  assert.equal(evaluate(outcome.value, { jobs: {} }), "skipped");
  jobs["publish-ad-hoc-result"] = { outputs: { outcome: "clean" } };
  assert.equal(evaluate(outcome.value, { jobs }), "clean");
});

function readScriptOutputs(needs) {
  const dir = makeTemporaryDirectory("ad-hoc-outcome-");
  const output = path.join(dir, "output");
  spawnSync(
    process.execPath,
    [path.join(REPO_ROOT, ".github/actions/run-ad-hoc-agent-ops/dispatch.mjs")],
    {
      env: {
        PATH: process.env.PATH,
        AD_HOC_OPERATION: "report-outcome",
        RUNNER_TEMP: dir,
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: path.join(dir, "summary"),
        RESULTS_JSON: JSON.stringify(needs),
      },
    },
  );
  return readAssignments(fs.readFileSync(output, "utf8"));
}

test("every run that started ends in a job that is named after its outcome", () => {
  const caller = parseWorkflow(fs.readFileSync(WORKFLOW_PATH, "utf8")).jobs["report-outcome"];
  assert.equal(caller.uses, "$/.github/workflows/_report-ad-hoc-outcome.yml");
  assert.deepEqual(caller.needs, [
    "verify-trigger",
    "resolve-ad-hoc",
    "run-ad-hoc-agent",
    "push-ad-hoc-draft",
    "publish-ad-hoc-result",
  ]);
  const { jobs } = parseWorkflow(fs.readFileSync(OUTCOME_WORKFLOW_PATH, "utf8"));
  const job = jobs["report-ad-hoc-outcome"];
  const step = job.steps.at(-1);
  assert.equal(step.with.operation, "report-outcome");
  const trusted = { result: "success", outputs: { proceed: "true" } };
  const ready = { result: "success", outputs: { "should-run": "true" } };
  const stopped = { result: "success", outputs: { "skip-reason": "push-not-allowed" } };
  const skipped = { result: "skipped", outputs: {} };
  const broken = { result: "failure", outputs: {} };
  const cancelled = { result: "cancelled", outputs: {} };
  const draft = { result: "success", outputs: { outcome: "changes-unverified" } };
  for (const [trigger, preparation, published, name] of [
    [trusted, ready, draft, "changes-unverified"],
    [trusted, ready, broken, "failed"],
    [trusted, ready, cancelled, "failed"],
    [trusted, stopped, skipped, "refused"],
    [trusted, skipped, skipped, "refused"],
    [skipped, skipped, skipped, "refused"],
    [trusted, broken, skipped, "failed"],
    [trusted, cancelled, skipped, "failed"],
    [broken, skipped, skipped, "failed"],
    [cancelled, skipped, skipped, "failed"],
  ]) {
    const needs = {
      "verify-trigger": trigger,
      "resolve-ad-hoc": preparation,
      "publish-ad-hoc-result": published,
    };
    for (const event of ["workflow_dispatch", "schedule"]) {
      const contexts = { vars: LANES_ENABLED, github: { event_name: event }, needs };
      assert.equal(evaluate(caller.if, contexts), event !== "schedule" || trigger !== skipped);
    }
    const inputs = {
      outcome: evaluate(caller.with.outcome, { needs }),
      "results-json": evaluate(caller.with["results-json"], { needs }),
    };
    assert.equal(evaluate(job.name, { inputs }), name);
    assert.equal(readScriptOutputs(needs).outcome, name);
    assert.deepEqual(JSON.parse(evaluate(step.env.RESULTS_JSON, { inputs })), needs);
  }
});

test("a provider that is switched off is not reported as an agent that automation.json turns off", () => {
  const { outputs } = parseWorkflow(fs.readFileSync(WORKFLOW_PATH, "utf8")).jobs["resolve-ad-hoc"];
  const refusalWith = (killSwitch) => {
    const steps = {
      config: { outputs: { "stage-enabled": "false", "kill-switch": killSwitch } },
      prepare: { outcome: "skipped", outputs: {} },
    };
    const preparation = { "skip-reason": evaluate(outputs["skip-reason"], { steps }) };
    return readScriptOutputs({
      "verify-trigger": { result: "success", outputs: { proceed: "true" } },
      "resolve-ad-hoc": { result: "success", outputs: preparation },
      "publish-ad-hoc-result": { result: "skipped", outputs: {} },
    })["refusal-reason"];
  };
  const refusal = refusalWith("ANTHROPIC_PROVIDER_DISABLED");
  assert.match(refusal, /^provider-disabled: .*ANTHROPIC_PROVIDER_DISABLED.*Fix: /u);
  assert.doesNotMatch(refusal, /automation\.json/u);
  assert.match(refusalWith(""), /^stage-disabled: automation\.json/u);
});

test("the name of the stored report reaches the caller, also after a refusal", () => {
  const { on } = parseWorkflow(fs.readFileSync(WORKFLOW_PATH, "utf8"));
  const reporter = parseWorkflow(fs.readFileSync(OUTCOME_WORKFLOW_PATH, "utf8"));
  const job = reporter.jobs["report-ad-hoc-outcome"];
  const contexts = {
    inputs: { capability: "custom", mode: "draft-pr" },
    github: { run_id: "42", run_attempt: "1" },
  };
  const env = { REPORT_ARTIFACT: evaluate(job.env.REPORT_ARTIFACT, contexts) };
  assert.equal(evaluate(job.steps.at(-1).with["report-artifact"], { env }), env.REPORT_ARTIFACT);
  for (const [reportDir, name] of [
    ["/tmp/ad-hoc-refusal", "automation-ad-hoc-report-custom-draft-pr-42-1"],
    ["", ""],
  ]) {
    const steps = { report: { outputs: { "report-dir": reportDir } } };
    const jobOutputs = {
      "report-artifact": evaluate(job.outputs["report-artifact"], { env, steps }),
    };
    const outputs = {
      "report-artifact": evaluate(reporter.on.workflow_call.outputs["report-artifact"].value, {
        jobs: { "report-ad-hoc-outcome": { outputs: jobOutputs } },
      }),
    };
    const jobs = { "report-outcome": { outputs } };
    assert.equal(evaluate(on.workflow_call.outputs["report-artifact"].value, { jobs }) ?? "", name);
  }
});

test("the report gets the reason of the scan, whether the export or the push refused the change", () => {
  const { jobs } = parseWorkflow(fs.readFileSync(WORKFLOW_PATH, "utf8"));
  const { env } = jobs["publish-ad-hoc-result"].steps.find(({ id }) => id === "publish");
  for (const [exportReason, result, pushReason, expected] of [
    ["a.txt:1: rule", "skipped", "", "a.txt:1: rule"],
    ["", "failure", "b.txt:1: rule", "b.txt:1: rule"],
    ["image.bin is left out", "failure", "b.txt:1: rule", "b.txt:1: rule"],
    ["image.bin is left out", "failure", "", ""],
    ["image.bin is left out", "success", "", "image.bin is left out"],
    ["", "success", "", ""],
  ]) {
    const needs = {
      "run-ad-hoc-agent": { outputs: { "patch-rejected-reason": exportReason } },
      "push-ad-hoc-draft": { result, outputs: { "rejected-reason": pushReason } },
    };
    assert.equal(evaluate(env.PUSH_REJECTED_REASON, { needs }), expected);
    assert.equal(evaluate(env.PUSH_RESULT, { needs }), result);
  }
});

test("a change without a file that the scan did not read is pushed for a draft only", () => {
  const { steps } = parseWorkflow(fs.readFileSync(WORKFLOW_PATH, "utf8")).jobs["push-ad-hoc-draft"];
  const mint = steps.find(({ id }) => id === "mint");
  assert.equal(
    steps.find(({ id }) => id === "push").if,
    "$" + "{{ steps.mint.outputs.token != '' }}",
  );
  for (const [mode, reason, shouldPublish, isPushed] of [
    ["draft-pr", "image.bin is left out", "true", true],
    ["draft-pr", "image.bin is left out", "false", false],
    ["pr", "image.bin is left out", "true", false],
    ["pr", "", "true", true],
  ]) {
    const contexts = {
      steps: { evaluate: { outputs: { "should-publish": shouldPublish } } },
      needs: {
        "resolve-ad-hoc": { outputs: { mode } },
        "run-ad-hoc-agent": { outputs: { "patch-rejected-reason": reason } },
      },
    };
    assert.equal(evaluate(mint.if, contexts), isPushed, `${mode} ${reason}`);
  }
});

test("a change of an agent that stopped early reaches the push of a draft, and only there", () => {
  const { jobs } = parseWorkflow(fs.readFileSync(WORKFLOW_PATH, "utf8"));
  const template = jobs["run-ad-hoc-agent"].with["options-json"];
  for (const [mode, exportsUnfinished, failureClass] of [
    ["draft-pr", true, "max-turns"],
    ["draft-pr", true, "timeout"],
    ["pr", false, "max-turns"],
    ["verify", false, "max-turns"],
    ["readonly", false, "max-turns"],
  ]) {
    const stopped = {
      result: "failure",
      outputs: { outcome: "failure", "failure-class": failureClass, "patch-artifact": "a.patch" },
    };
    const resolved = { mode, "can-publish": "true", "max-turns": "45" };
    const needs = { "resolve-ad-hoc": { outputs: resolved }, "run-ad-hoc-agent": stopped };
    const options = JSON.parse(evaluate(template, { needs, github: { sha: "a".repeat(40) } }));
    assert.equal(options["export-checkpoint"], exportsUnfinished, mode);
    assert.equal(options["soft-fail"], exportsUnfinished, mode);
    if (!exportsUnfinished) continue;
    assert.equal(evaluate(jobs["push-ad-hoc-draft"].if, { needs }), true);
    const gate = jobs["push-ad-hoc-draft"].steps.find(({ id }) => id === "evaluate");
    const publish = jobs["publish-ad-hoc-result"].steps.find(({ id }) => id === "publish");
    for (const { env } of [gate, publish]) {
      assert.equal(evaluate(env.AGENT_FAILURE_CLASS, { needs }), failureClass);
    }
    assert.equal(evaluate(publish.env.AGENT_MAX_TURNS, { needs }), "45");
  }
});

const readStage = () =>
  parseWorkflow(
    fs.readFileSync(path.join(REPO_ROOT, ".github/workflows/_partitioned-agent-stage.yml"), "utf8"),
  );

function readStageInputs(mode) {
  const caller = parseWorkflow(fs.readFileSync(WORKFLOW_PATH, "utf8")).jobs["run-ad-hoc-agent"];
  const prepared = { mode, provider: "claude", "use-metered-api-keys": "false" };
  const needs = { "resolve-ad-hoc": { outputs: prepared } };
  return Object.fromEntries(
    ["stage-flags", "retry-outcome"].map((name) => [
      name,
      evaluateTemplate(caller.with[name], { needs }),
    ]),
  );
}

test("a stopped agent of a draft keeps its fallback although its job ends green, and a successful one starts no job to select it", async () => {
  const { selectPendingPartitionsPlan } = await import("./partitioned-leg-ops.mjs");
  const stage = readStage().jobs["select-fallback-partitions"];
  const { env } = stage.steps.find(({ id }) => id === "plan");
  for (const [mode, result, outcome, failureClass, hasFallback] of [
    ["draft-pr", "success", "failure", "shell-failed", true],
    ["draft-pr", "success", "failure", "max-turns", false],
    ["draft-pr", "success", "failure", "timeout", true],
    ["draft-pr", "success", "failure", "rate-limit", true],
    ["draft-pr", "success", "failure", "other", true],
    ["draft-pr", "success", "success", "", false],
    ["draft-pr", "failure", "", "", true],
    ["pr", "failure", "", "", true],
  ]) {
    const inputs = readStageInputs(mode);
    const needs = {
      "run-primary": { result, outputs: { outcome, "failure-class": failureClass } },
    };
    const isPlanned = evaluate(stage.if, { inputs, needs });
    assert.equal(isPlanned, outcome !== "success", `${mode} ${failureClass}`);
    const { run } = selectPendingPartitionsPlan({
      stage: "ad-hoc-draft",
      stageFlags: inputs["stage-flags"],
      priorLeg: "primary",
      priorResult: evaluate(env.PRIOR_RESULT, { inputs, needs }),
      priorFailureClass: evaluate(env.PRIOR_FAILURE_CLASS, { needs }) ?? "",
      partitionMatrixJson: '{"partition":[{"id":"01"}]}',
    });
    assert.equal(isPlanned && String(run) === "true", hasFallback, `${mode} ${failureClass}`);
  }
});

const REJECTED_REASON = "a.txt:1: rule";
const agent = (outcome, patch, report, failureClass = "", patchKind = "none") => ({
  outcome,
  "patch-artifact": patch,
  "patch-kind": patch ? { success: "final", failure: "checkpoint" }[outcome] : patchKind,
  "patch-rejected-reason": patchKind === "rejected" ? REJECTED_REASON : "",
  "structured-output-artifact": report,
  "failure-class": failureClass,
});
const STOPPED = agent("failure", "primary.patch", "primary.json", "shell-failed");
const SILENT = agent("failure", "primary.patch", "", "shell-failed");
const DENIED = agent("failure", "primary.patch", "primary.json", "policy-denied");
const WITHHELD = agent("failure", "", "primary.json", "shell-failed", "rejected");

function readUnitOutputs(mode, primary, fallback) {
  const { outputs } = readStage().on.workflow_call;
  const jobs = { "run-primary": { outputs: primary }, "run-fallback": { outputs: fallback } };
  const contexts = { inputs: readStageInputs(mode), jobs };
  return Object.fromEntries(
    Object.keys(primary).map((name) => [name, evaluate(outputs[name].value, contexts)]),
  );
}

for (const [name, primary, fallback, isFallbackUsed] of [
  ["a finished fallback", STOPPED, agent("success", "fallback.patch", "f.json"), true],
  ["a finished fallback without a report", STOPPED, agent("success", "fallback.patch", ""), true],
  ["a finished fallback without a change", STOPPED, agent("success", "", "f.json"), true],
  [
    "a fallback that broke a rule and has a patch",
    STOPPED,
    agent("failure", "fallback.patch", "", "policy-denied"),
    true,
  ],
  [
    "a fallback that broke a rule and has no patch",
    STOPPED,
    agent("failure", "", "", "policy-denied", ""),
    false,
  ],
  [
    "a fallback with an invalid report and no patch",
    STOPPED,
    agent("failure", "", "", "schema-invalid"),
    false,
  ],
  [
    "a silent primary and a fallback without a patch",
    SILENT,
    agent("failure", "", "f.json", "timeout"),
    false,
  ],
  [
    "a primary that broke a rule and a fallback without a patch",
    DENIED,
    agent("failure", "", "f.json", "timeout"),
    false,
  ],
  [
    "a withheld change of the primary and a fallback without a patch",
    WITHHELD,
    agent("failure", "", "", "policy-denied", ""),
    true,
  ],
  ["no fallback", STOPPED, {}, false],
  ["no fallback and a withheld change", WITHHELD, {}, false],
]) {
  test(`a draft takes its report only from the agent that supplied the patch: ${name}`, () => {
    const actual = readUnitOutputs("draft-pr", primary, fallback);
    assert.deepEqual(actual, isFallbackUsed ? fallback : primary);
  });
}

test("a fallback starts from the base when a file was left out of the patch of the primary, so its empty reason is true", () => {
  const fallback = agent("success", "fallback.patch", "f.json");
  const { with: call } = readStage().jobs["run-fallback"];
  for (const mode of ["draft-pr", "pr"]) {
    const inputs = readStageInputs(mode);
    for (const [reason, handedOver] of [
      ["image.bin is left out", ""],
      ["", "primary.patch"],
    ]) {
      const primary = { ...STOPPED, "patch-rejected-reason": reason };
      const options = evaluate(
        call["options-json"]
          .replaceAll("\\", "\\\\")
          .replaceAll("matrix.partition", "inputs.partition"),
        { inputs: { ...inputs, partition: {} }, needs: { "run-primary": { outputs: primary } } },
      );
      assert.equal(JSON.parse(options)["prior-patch-artifact"], handedOver, mode);
      const used = readUnitOutputs(mode, primary, fallback);
      assert.equal(used["patch-artifact"], "fallback.patch");
      assert.equal(used["patch-rejected-reason"], "");
      const unused = readUnitOutputs(mode, primary, agent("failure", "", "", "timeout"));
      assert.equal(unused["patch-artifact"], "primary.patch");
      assert.equal(unused["patch-rejected-reason"], reason);
    }
  }
});

test("outside of a draft, a fallback without a report keeps the report of the primary", () => {
  const actual = readUnitOutputs("pr", STOPPED, agent("success", "fallback.patch", ""));
  assert.equal(actual["patch-artifact"], "fallback.patch");
  assert.equal(actual["structured-output-artifact"], "primary.json");
});

test("validation errors cannot pass raw caller text into a refusal", () => {
  const wf = parseWorkflow(fs.readFileSync(WORKFLOW_PATH, "utf8"));
  const steps = {
    prepare: { outcome: "failure", outputs: { "skip-reason": "invalid caller text" } },
  };
  const reason = wf.jobs["resolve-ad-hoc"].outputs["skip-reason"];
  assert.equal(evaluate(reason, { steps }), "");
});

test("ad-hoc-agent.yml enforces verify-trigger without raw options-json, default-branch policy checkout, and mode-scoped effects", () => {
  const raw = fs.readFileSync(WORKFLOW_PATH, "utf8");
  const wf = parseWorkflow(raw);

  assert.equal(wf.name, "Ad Hoc Agent");
  assert.deepEqual(wf.permissions, {});
  assert.equal(wf.jobs["verify-trigger"].uses, "$/.github/workflows/verify-trigger.yml");
  assert.equal(wf.jobs["verify-trigger"].with["allow-schedule"], true);
  assert.notEqual(
    String(wf.jobs["verify-trigger"].with["options-json"] ?? "").trim(),
    "$" + "{{ inputs.options-json }}",
    "verify-trigger must never receive raw caller options-json",
  );
  assert.match(String(wf.jobs["verify-trigger"].with["options-json"] ?? ""), /"traceparent"/u);

  const plan = wf.jobs["resolve-ad-hoc"];
  assert.match(plan.if, /github\.event_name == 'workflow_dispatch'/u);
  assert.match(plan.if, /github\.event_name == 'schedule'/u);
  assert.equal(plan["runs-on"], "$" + "{{ vars.RUNNER_ROLE_HOSTED_LIGHT || 'ubuntu-slim' }}");
  const checkoutStep = plan.steps.find((s) => String(s.uses ?? "").startsWith("actions/checkout@"));
  assert.equal(checkoutStep.with.ref, "$" + "{{ github.event.repository.default_branch }}");
  const prepareStep = plan.steps.find((s) => s.id === "prepare");
  const commit = "a".repeat(40);
  assert.equal(
    evaluate(prepareStep.env.HEAD_SHA, { steps: { [checkoutStep.id]: { outputs: { commit } } } }),
    commit,
  );
  assert.equal(
    prepareStep.env.ALLOWED_PREFETCH_HOSTS,
    "$" + "{{ steps.config.outputs.ad-hoc-allowed-prefetch-hosts }}",
    "ALLOWED_PREFETCH_HOSTS must come strictly from trusted default-branch automation.json config",
  );
  assert.equal(
    plan.permissions["id-token"],
    undefined,
    "read-only resolve-ad-hoc must not request id-token: write",
  );
  assert.equal(
    plan.steps.some((s) => s.uses === "$/.github/actions/request-lane-token"),
    false,
    "read-only resolve-ad-hoc must not mint a broker token (broker enforces effect-read)",
  );

  const runJob = wf.jobs["run-ad-hoc-agent"];
  assert.equal(runJob.uses, "$/.github/workflows/_partitioned-agent-stage.yml");
  assert.match(String(runJob.with.stage), /'ad-hoc-draft' \|\| 'ad-hoc'/u);
  assert.match(runJob.with["options-json"], /"trusted-prompts-only":true/u);
  assert.match(runJob.with["options-json"], /"block-outside-reads":/u);
  assert.match(
    runJob.with["options-json"],
    /"prompt-file":"packages\/automation-core\/src\/capabilities\/ad-hoc\/ad-hoc\.md"/u,
  );
  assert.match(runJob.with["options-json"], /"tool-profile":/u);
  assert.doesNotMatch(
    runJob.with["options-json"],
    /WebFetch|WebSearch|Read\\nGrep/u,
    "ad-hoc-agent.yml must delegate tool lists to harness drivers via abstract tool-profile",
  );
  for (const secretName of ["CODEX_AUTH_JSON", "OPENAI_API_KEY", "GEMINI_API_KEY"]) {
    assert.ok(Object.hasOwn(wf.on.workflow_call.secrets, secretName), secretName);
    assert.equal(runJob.secrets[secretName], `\${{ secrets.${secretName} }}`, secretName);
  }

  for (const job of Object.values(wf.jobs)) {
    for (const step of flattenSteps(job.steps)) {
      if (typeof step.run === "string") {
        assert.doesNotMatch(
          step.run,
          /\$\{\{\s*inputs\./u,
          `step "${step.name}" must pass inputs via env, not shell interpolation`,
        );
      }
      if (step.uses === "$/.github/actions/request-lane-token") {
        assert.equal(step.with.lane, "ad-hoc-agent");
        assert.equal(
          Object.hasOwn(step.with, "pr-number"),
          false,
          "ad-hoc-agent broker policy forbids pr-number",
        );
      }
    }
  }
});

test("push and report jobs check out the target before downloading agent artifacts", () => {
  const { jobs } = parseWorkflow(fs.readFileSync(WORKFLOW_PATH, "utf8"));
  const action = "download-ad-hoc-artifacts";
  const file = path.join(REPO_ROOT, ".github", "actions", action, "action.yml");
  const { runs, inputs } = parseWorkflow(fs.readFileSync(file, "utf8"));
  const [checkout] = runs.steps;
  assert.match(checkout.uses, /^actions\/checkout@/u);
  assert.equal(checkout.with["persist-credentials"], false);
  const defaultRef = inputs["checkout-ref"].default;
  assert.equal(evaluate(checkout.if, { inputs: { "checkout-ref": defaultRef } }), false);
  for (const job of ["push-ad-hoc-draft", "publish-ad-hoc-result"]) {
    const [download] = jobs[job].steps;
    assert.equal(download.uses, `$/.github/actions/${action}`);
    for (const head of ["target", ""]) {
      const needs = { "resolve-ad-hoc": { outputs: { "head-sha": head } } };
      const ref = evaluate(download.with["checkout-ref"], { needs, github: { sha: "fallback" } });
      const context = { inputs: { "checkout-ref": ref } };
      assert.equal(evaluate(checkout.if, context), true);
      assert.equal(evaluate(checkout.with.ref, context), head || "fallback");
    }
  }
});

test("only a held pull request of mode pr limits the push to a draft", () => {
  const { steps } = parseWorkflow(fs.readFileSync(WORKFLOW_PATH, "utf8")).jobs["push-ad-hoc-draft"];
  const push = steps.find(({ id }) => id === "push");
  for (const [mode, hold, draftOnly] of [
    ["pr", "true", true],
    ["pr", "false", false],
    ["draft-pr", "true", false],
  ]) {
    const needs = {
      "resolve-ad-hoc": { outputs: { mode, hold, "head-sha": "a".repeat(40) } },
      "run-ad-hoc-agent": { outputs: { "patch-artifact": "p" } },
    };
    const options = evaluate(push.with["options-json"], { needs, runner: { temp: "/t" } });
    assert.equal(JSON.parse(options)["draft-only"], draftOnly, `${mode} ${hold}`);
    assert.equal(JSON.parse(options)["patch-file"], "/t/ad-hoc-patch/p");
  }
});

test("only the evaluated title feeds the verified commit and PR", () => {
  const { jobs } = parseWorkflow(fs.readFileSync(WORKFLOW_PATH, "utf8"));
  const pushJob = jobs["push-ad-hoc-draft"];
  const headline = pushJob.steps.find((step) => step.id === "push").with["commit-headline"];
  const publish = jobs["publish-ad-hoc-result"].steps.find((step) => step.id === "publish");
  const file = path.join(REPO_ROOT, ".github/actions/run-ad-hoc-agent-ops/action.yml");
  const { outputs } = parseWorkflow(fs.readFileSync(file, "utf8"));
  assert.ok(outputs["pr-title"], "the action must expose its validated title");
  for (const title of ["fix: restore reports", ""]) {
    const run = { outputs: { "pr-title": title } };
    const checked = evaluate(outputs["pr-title"].value, { steps: { run } });
    const steps = { evaluate: { outputs: { "pr-title": checked } } };
    const needs = { "resolve-ad-hoc": { outputs: { capability: "custom" } } };
    assert.equal(evaluate(headline, { steps, needs }), title || "chore(ad-hoc): custom");
    const forwarded = evaluate(pushJob.outputs["pr-title"], { steps });
    needs["push-ad-hoc-draft"] = { outputs: { "pr-title": forwarded } };
    assert.equal(evaluate(publish.env.VALIDATED_PR_TITLE, { needs }), title);
  }
});

test("ad-hoc-agent.yml gates branch push and PR open on can-publish, enforces exclude_paths, and uploads 7-day report artifact", () => {
  const wf = parseWorkflow(fs.readFileSync(WORKFLOW_PATH, "utf8"));
  const stageReposJob = wf.jobs["stage-context-repos"];
  assert.ok(stageReposJob, "stage-context-repos conditional job must exist");
  assert.match(stageReposJob.if, /context-repos != '\[\]'/u);
  assert.equal(stageReposJob.permissions["id-token"], "write");
  const mintCrossRepo = stageReposJob.steps.find((s) => s.id === "mint");
  assert.equal(mintCrossRepo.with.activity, "cross-repo-read");
  const pushJob = wf.jobs["push-ad-hoc-draft"];
  const publishJob = wf.jobs["publish-ad-hoc-result"];
  for (const job of [stageReposJob, pushJob, publishJob]) {
    const revoke = job.steps.at(-1);
    assert.equal(revoke.uses, "$/.github/actions/delete-lane-token");
    assert.equal(revoke.if, "$" + "{{ always() && steps.mint.outputs.token != '' }}");
    assert.equal(revoke.with.token, "$" + "{{ steps.mint.outputs.token }}");
    assert.equal(revoke["timeout-minutes"], 1);
    assert.equal(revoke["continue-on-error"], true);
  }

  assert.match(pushJob.if, /needs\.resolve-ad-hoc\.outputs\.can-publish == 'true'/u);
  const pushEval = pushJob.steps.find((s) => s.id === "evaluate");
  assert.equal(pushEval.uses, "$/.github/actions/run-ad-hoc-agent-ops");
  assert.equal(
    pushEval.env.EXCLUDE_PATHS_JSON,
    "$" + "{{ needs.resolve-ad-hoc.outputs.exclude-paths }}",
  );

  const mintPrStep = publishJob.steps.find((s) => s.id === "mint");
  assert.match(mintPrStep.if, /needs\.resolve-ad-hoc\.outputs\.can-publish == 'true'/u);
  assert.match(mintPrStep.if, /needs\.push-ad-hoc-draft\.outputs\.pushed == 'true'/u);
  assert.equal(mintPrStep.with.activity, "open-pr");

  const publishStep = publishJob.steps.find((s) => s.id === "publish");
  assert.equal(
    publishStep.env.EXCLUDE_PATHS_JSON,
    "$" + "{{ needs.resolve-ad-hoc.outputs.exclude-paths }}",
  );
  for (const pushed of ["true", undefined]) {
    const needs = { "push-ad-hoc-draft": { outputs: { pushed } } };
    assert.equal(evaluate(publishStep.env.PUSHED, { needs }), pushed ?? "false");
  }
  const { steps: pushSteps } = wf.jobs["push-ad-hoc-draft"];
  assert.equal(pushSteps.find(({ id }) => id === "evaluate").env.PUSHED, undefined);

  assert.match(publishStep.with["report-artifact"], /automation-ad-hoc-report-/u);
  const opsFile = path.join(REPO_ROOT, ".github/actions/run-ad-hoc-agent-ops/action.yml");
  const uploadStep = parseWorkflow(fs.readFileSync(opsFile, "utf8")).runs.steps.find(
    (s) => s.name === "Upload canonical ad-hoc report and evidence artifact",
  );
  assert.ok(uploadStep);
  assert.match(uploadStep.uses, /^actions\/upload-artifact@[0-9a-f]{40}$/u);
  assert.equal(uploadStep.with["retention-days"], 7);
});

test("ad-hoc-agent.yml renders valid options-json with capability tool-profile for readonly, draft-pr, and pr", () => {
  const wf = parseWorkflow(fs.readFileSync(WORKFLOW_PATH, "utf8"));
  const template = wf.jobs["run-ad-hoc-agent"].with["options-json"];
  const escapeGithubActionsSingleQuotedBackslashes = (expr) =>
    expr.replace(/'(?:''|[^'])*'/gu, (lit) => lit.replaceAll("\\", "\\\\"));
  const ghaRawTemplate = escapeGithubActionsSingleQuotedBackslashes(template);

  for (const [mode, harness, expectedProfile, expectedExport, expectedBlockOutsideReads] of [
    ["readonly", "claude-code", "readonly-inspect", false, true],
    ["draft-pr", "claude-code", "workspace-edit", true, true],
    ["pr", "codex", "workspace-edit", true, false],
    ["readonly", "gemini", "readonly-inspect", false, false],
  ]) {
    const rendered = evaluate(ghaRawTemplate, {
      github: { sha: "a".repeat(40) },
      needs: {
        "resolve-ad-hoc": {
          outputs: {
            mode,
            harness,
            "head-sha": "b".repeat(40),
            capability: "simplify-code",
            "context-artifact": "ctx-base",
          },
        },
        "stage-context-repos": { outputs: { "context-artifact": "" } },
      },
    });
    const parsed = JSON.parse(rendered);
    assert.equal(parsed["export-patch"], expectedExport);
    assert.equal(parsed["tool-profile"], expectedProfile);
    assert.equal(parsed["block-outside-reads"], expectedBlockOutsideReads);
    assert.equal(parsed.tools, undefined);
    assert.equal(parsed["allowed-tools"], undefined);
    assert.equal(parsed["disallowed-tools"], undefined);
  }
});

test("ad-hoc-agent.yml supports verify mode with readonly-verify profile, install-packages, report-only publishing, and parallel draft-pr concurrency", () => {
  const wf = parseWorkflow(fs.readFileSync(WORKFLOW_PATH, "utf8"));
  const runJob = wf.jobs["run-ad-hoc-agent"];
  const ghaRawTemplate = runJob.with["options-json"].replace(/'(?:''|[^'])*'/gu, (lit) =>
    lit.replaceAll("\\", "\\\\"),
  );

  const render = (mode) =>
    JSON.parse(
      evaluate(ghaRawTemplate, {
        github: { sha: "a".repeat(40) },
        needs: {
          "resolve-ad-hoc": {
            outputs: {
              mode,
              harness: "claude-code",
              "head-sha": "b".repeat(40),
              capability: "custom",
              "context-artifact": "ctx-verify",
            },
          },
          "stage-context-repos": { outputs: { "context-artifact": "" } },
        },
      }),
    );
  const renderedVerify = render("verify");
  assert.equal(renderedVerify["tool-profile"], "readonly-verify");
  assert.equal(renderedVerify["export-patch"], false);
  assert.equal(renderedVerify["block-outside-reads"], true);

  assert.equal(
    evaluate(runJob.with["install-packages"], {
      needs: { "resolve-ad-hoc": { outputs: { mode: "verify" } } },
    }),
    true,
  );
  assert.equal(
    evaluate(runJob.with["install-packages"], {
      needs: { "resolve-ad-hoc": { outputs: { mode: "readonly" } } },
    }),
    false,
  );

  const verifyNeeds = {
    "resolve-ad-hoc": { outputs: { "can-publish": "true", mode: "verify" } },
    "run-ad-hoc-agent": { outputs: { "patch-artifact": "patch-1" } },
    "push-ad-hoc-draft": { outputs: { pushed: "true" } },
  };
  assert.equal(evaluate(wf.jobs["push-ad-hoc-draft"].if, { needs: verifyNeeds }), false);
  const mintPrStep = wf.jobs["publish-ad-hoc-result"].steps.find((s) => s.id === "mint");
  assert.equal(evaluate(mintPrStep.if, { needs: verifyNeeds }), false);

  const renderString = (template, ctx) =>
    template.replace(/\$\{\{([\s\S]*?)\}\}/gu, (_, expr) => String(evaluate(`\${{${expr}}}`, ctx)));
  for (const [capability, mode, expectedSuffix] of [
    ["custom", "readonly", "999"],
    ["custom", "verify", "999"],
    ["custom", "draft-pr", "999"],
    ["custom", "pr", "main"],
    ["perf-hill-climb", "draft-pr", "main"],
  ]) {
    const group = renderString(wf.concurrency.group, {
      inputs: { capability, mode, "base-branch": "main" },
      github: { run_id: "999", event: { inputs: {} } },
    });
    assert.equal(group, `ad-hoc-lane-${capability}-${expectedSuffix}`, `${capability}/${mode}`);
  }
});

const renderGroup = (group, context) =>
  group.replace(/\$\{\{[\s\S]*?\}\}/gu, (expression) => String(evaluate(expression, context)));

test("every start for one issue waits in the group that the caller of run:implement uses", () => {
  const readWorkflow = (name) =>
    parseWorkflow(fs.readFileSync(path.join(REPO_ROOT, ".github/workflows", name), "utf8"));
  const adHoc = readWorkflow("ad-hoc-agent.yml").concurrency;
  const { workflow_dispatch: dispatch } = readWorkflow("on-ad-hoc-agent.yml").on;
  assert.ok(dispatch.inputs.closes_issue, "the group reads this input of the caller");
  const adHocGroup = (mode, event) => {
    const inputs = { capability: "custom", mode, "base-branch": "main" };
    return renderGroup(adHoc.group, { inputs, github: { run_id: "999", event } });
  };
  for (const mode of ["draft-pr", "pr"]) {
    const event = { inputs: { closes_issue: "42" } };
    assert.equal(adHocGroup(mode, event), "on-work-implement-42", mode);
  }
  assert.equal(adHocGroup("draft-pr", { inputs: { closes_issue: "" } }), "ad-hoc-lane-custom-999");
  assert.equal(adHocGroup("draft-pr", {}), "ad-hoc-lane-custom-999", "a schedule");

  const agent = readWorkflow("implement-work-item.yml").jobs["implement-issue"].concurrency;
  const needs = { "select-work-slot": { outputs: { "selected-issue": "42" } } };
  const agentGroup = (issue) =>
    renderGroup(agent.group, {
      inputs: { "issue-number": issue },
      needs,
      github: { run_id: "999" },
    });
  assert.equal(agentGroup(""), "on-work-implement-42", "an issue that the queue picked");
  assert.equal(agentGroup("42"), "implement-issue-999", "its caller holds the group already");

  for (const concurrency of [adHoc, agent]) {
    assert.equal(concurrency.queue, "max");
    assert.equal(concurrency["cancel-in-progress"], false);
  }
});

test("a rerun of only the failed jobs starts no agent for an issue, because its check is old", () => {
  const { jobs } = parseWorkflow(fs.readFileSync(WORKFLOW_PATH, "utf8"));
  const attemptOutput = jobs["resolve-ad-hoc"].outputs["run-attempt"];
  assert.ok(attemptOutput, "the job that checks must give out its attempt");
  const startsAgent = (issue, checkedIn, current) => {
    const outputs = {
      "should-run": "true",
      "closes-issue": issue,
      "run-attempt": evaluate(attemptOutput, { github: { run_attempt: checkedIn } }),
    };
    const needs = { "resolve-ad-hoc": { outputs }, "stage-context-repos": { result: "skipped" } };
    return evaluate(jobs["run-ad-hoc-agent"].if, { needs, github: { run_attempt: current } });
  };
  assert.equal(startsAgent("42", "1", "1"), true, "the first attempt");
  assert.equal(startsAgent("42", "1", "2"), false, "only the failed jobs again");
  assert.equal(startsAgent("42", "2", "2"), true, "all jobs again");
  assert.equal(startsAgent("", "1", "2"), true, "a run without an issue");
});

test("ci-workflows hosts its own local on-ad-hoc-agent.yml caller with mode tag in run-name and verify option", () => {
  const callerPath = path.join(REPO_ROOT, ".github", "workflows", "on-ad-hoc-agent.yml");
  assert.equal(fs.existsSync(callerPath), true, "on-ad-hoc-agent.yml must exist");
  const wf = parseWorkflow(fs.readFileSync(callerPath, "utf8"));
  assert.deepEqual(wf.permissions, {});
  assert.deepEqual(wf.on.workflow_dispatch.inputs.mode.options, [
    "readonly",
    "verify",
    "draft-pr",
    "pr",
  ]);
  assert.match(String(wf["run-name"] ?? ""), /\[mode=\$\{\{\s*inputs\.mode\b/u);
  assert.equal(wf.jobs["run-ad-hoc-agent"].uses, "$/.github/workflows/ad-hoc-agent.yml");
});

test("closes_issue reaches the reusable workflow through options-json", () => {
  const callerPath = path.join(REPO_ROOT, ".github", "workflows", "on-ad-hoc-agent.yml");
  const wf = parseWorkflow(fs.readFileSync(callerPath, "utf8"));
  assert.equal(wf.on.workflow_dispatch.inputs.closes_issue.default, "");
  const options = wf.jobs["run-ad-hoc-agent"].with["options-json"];
  assert.match(options, /"closes-issue":\{6\}/u);
  assert.match(options, /toJSON\(inputs\.closes_issue \|\| ''\)\) \}\}$/u);
});

test("a caller's options pass, and an option that the run does not know is refused before the agent", async () => {
  const { resolveWorkflowOptions } = await import("../actions/resolve-workflow-options/resolve.ts");
  const wf = parseWorkflow(fs.readFileSync(WORKFLOW_PATH, "utf8"));
  const step = wf.jobs["resolve-ad-hoc"].steps.find(({ id }) => id === "opts");
  const resolve = (optionsJson) =>
    resolveWorkflowOptions({
      optionsJson,
      defaultsJson: step.with["defaults-json"],
      strictKeysJson: step.with["strict-keys"],
      topLevelOnlyKeysJson: step.with["top-level-only-keys"],
    });

  const caller = parseWorkflow(
    fs.readFileSync(path.join(REPO_ROOT, ".github", "workflows", "on-ad-hoc-agent.yml"), "utf8"),
  );
  const { "options-json": optionsJson } = caller.jobs["run-ad-hoc-agent"].with;
  const options = evaluate(optionsJson, { inputs: {}, vars: {} });
  assert.equal(resolve(options).role, "automations");
  assert.equal(resolve('{"closes-issue":7}')["closes-issue"], "7");
  for (const key of ["closes_issue", "close-issue"]) {
    assert.throws(() => resolve(JSON.stringify({ [key]: "7" })), new RegExp(`: ${key}\\.`, "u"));
  }
});

test("the checked issue number reaches the step that opens the pull request", () => {
  const { jobs } = parseWorkflow(fs.readFileSync(WORKFLOW_PATH, "utf8"));
  const file = path.join(REPO_ROOT, ".github/actions/run-ad-hoc-agent-ops/action.yml");
  const { outputs } = parseWorkflow(fs.readFileSync(file, "utf8"));
  assert.ok(outputs["closes-issue"], "the action must expose the checked issue number");
  const publish = jobs["publish-ad-hoc-result"].steps.find((step) => step.id === "publish");
  for (const number of ["7", ""]) {
    const run = { outputs: { "closes-issue": number } };
    const checked = evaluate(outputs["closes-issue"].value, { steps: { run } });
    const steps = { prepare: { outputs: { "closes-issue": checked } } };
    const forwarded = evaluate(jobs["resolve-ad-hoc"].outputs["closes-issue"], { steps });
    const needs = { "resolve-ad-hoc": { outputs: { "closes-issue": forwarded } } };
    assert.equal(evaluate(publish.env.CLOSES_ISSUE, { needs }), number);
  }
});

test("only the last job of an accepted run writes a job summary", async () => {
  const { executeCommandAsync } = await import("../actions/run-automation-core/cli.ts");
  const readJobs = (name) =>
    parseWorkflow(fs.readFileSync(path.join(REPO_ROOT, ".github/workflows", name), "utf8")).jobs;
  const { "report-outcome": last, ...earlier } = readJobs("ad-hoc-agent.yml");
  assert.equal(last.uses, "$/.github/workflows/_report-ad-hoc-outcome.yml");
  const jobs = [
    ...Object.values(earlier),
    ...Object.values(readJobs("_partitioned-agent-stage.yml")),
    ...Object.values(readJobs("_execute-agent.yml")),
  ];
  for (const mode of ["readonly", "verify", "draft-pr", "pr"]) {
    const needs = { "resolve-ad-hoc": { outputs: { mode } } };
    const inputs = { stage: evaluate(earlier["run-ad-hoc-agent"].with.stage, { needs }) };
    const writers = jobs
      .flatMap((job) => flattenSteps(job.steps ?? []))
      .filter(
        ({ uses, run, with: options }) =>
          /GITHUB_STEP_SUMMARY/u.test(run ?? "") ||
          (/\/(?:run-automation-core|publish-agent-output)$/u.test(uses ?? "") &&
            String(evaluateTemplate(options["write-summary"] ?? "true", { inputs })) !== "false"),
      );
    assert.deepEqual(
      writers.map(({ with: options }) => options.command),
      ["resolve-config"],
    );
  }

  const workspaceDir = makeTemporaryDirectory("ad-hoc-config-");
  const resolve = () =>
    executeCommandAsync({ command: "resolve-config", stage: "ad-hoc", workspaceDir });
  const accepted = await resolve();
  assert.equal(accepted.summaryMarkdown, "");
  assert.match(accepted.logText, /^ad-hoc - PASS: /u);
  fs.writeFileSync(
    path.join(workspaceDir, "automation.json"),
    JSON.stringify({ schemaVersion: 1, execution: { stages: { "ad-hoc": { enabled: false } } } }),
  );
  const refused = await resolve();
  assert.match(refused.summaryMarkdown, /Not started: .*Fix: /u);
});

test("the last job downloads the report that the publish job stored, and nothing else", () => {
  const { jobs } = parseWorkflow(fs.readFileSync(WORKFLOW_PATH, "utf8"));
  const reporter = parseWorkflow(fs.readFileSync(OUTCOME_WORKFLOW_PATH, "utf8"));
  const [download, report] = reporter.jobs["report-ad-hoc-outcome"].steps;
  for (const [outputs, name] of [
    [{ "report-url": "https://github.com/a", "report-artifact": "stored" }, "stored"],
    [{ "report-url": "", "report-artifact": "stored" }, ""],
    [{}, ""],
  ]) {
    const needs = { "publish-ad-hoc-result": { outputs } };
    const inputs = {
      "stored-report": evaluate(jobs["report-outcome"].with["stored-report"], { needs }),
    };
    assert.equal(inputs["stored-report"], name);
    assert.equal(evaluate(download.if, { inputs }), name !== "");
    assert.equal(evaluate(download.with.name, { inputs }), name);
  }
  assert.equal(download["continue-on-error"], true);
  assert.equal(download.with.path, report.env.STORED_REPORT_DIR);
});
