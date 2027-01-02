"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { test } = require("node:test");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const agentJob = parseWorkflow(
  fs.readFileSync(path.join(__dirname, "..", "workflows", "_execute-agent.yml"), "utf8"),
).jobs["run-agent"];
const { steps } = agentJob;
const stepNamed = (name) => steps.find((s) => s.name === name);
const expr = (text) => `\${{ ${text} }}`;

const actionSteps = (name) =>
  parseWorkflow(fs.readFileSync(path.join(__dirname, "..", "actions", name, "action.yml"), "utf8"))
    .runs.steps;

function exportedEnv(env) {
  const dir = makeTemporaryDirectory("normalize-env-");
  const githubEnv = path.join(dir, "github-env");
  fs.writeFileSync(githubEnv, "");
  const run = spawnSync("bash", [path.join(__dirname, "agent-stage-normalize-outputs.sh")], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      GITHUB_OUTPUT: path.join(dir, "github-output"),
      GITHUB_ENV: githubEnv,
      ...env,
    },
  });
  assert.equal(run.status, 0, run.stderr);
  const exported = {};
  const lines = fs.readFileSync(githubEnv, "utf8").split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const heredoc = /^([A-Z_]+)<<(.+)$/u.exec(lines[i]);
    if (heredoc) {
      const end = lines.indexOf(heredoc[2], i + 1);
      exported[heredoc[1]] = lines.slice(i + 1, end).join("\n");
      i = end;
    } else if (lines[i].includes("=")) {
      const at = lines[i].indexOf("=");
      exported[lines[i].slice(0, at)] = lines[i].slice(at + 1);
    }
  }
  return exported;
}

test("the normalize step exports the leg's messages file and job-id to the job, and turns the telemetry step's lane record off", () => {
  assert.deepEqual(
    exportedEnv({
      LANE_MESSAGES_FILE: "/runner/_temp/out/transcript.jsonl",
      LANE_LEG_JOB_ID: "code-review-p01-primary",
    }),
    {
      LANE_MESSAGES_FILE: "/runner/_temp/out/transcript.jsonl",
      LANE_LEG_JOB_ID: "code-review-p01-primary",
      LANE_RECORD: "false",
    },
  );
});

test("a value with a line break stays one value in the exported environment", () => {
  const exported = exportedEnv({
    LANE_MESSAGES_FILE: "",
    LANE_LEG_JOB_ID: "work\nNODE_OPTIONS=--require=/tmp/x.js",
  });
  assert.equal(exported.LANE_LEG_JOB_ID, "work\nNODE_OPTIONS=--require=/tmp/x.js");
  assert.equal(exported.LANE_MESSAGES_FILE, "");
  assert.equal(Object.hasOwn(exported, "NODE_OPTIONS"), false);
});

test("the normalize step exports AUTOMATION_RUN_RESULT_FILE when ADAPTER_EXEC_FILE is provided", () => {
  const exported = exportedEnv({
    LANE_MESSAGES_FILE: "/runner/_temp/out/transcript.jsonl",
    LANE_LEG_JOB_ID: "code-review-p01-primary",
    ADAPTER_EXEC_FILE: "/runner/_temp/out/run-result.v1.json\nBAD=1",
  });
  assert.equal(exported.AUTOMATION_RUN_RESULT_FILE, "/runner/_temp/out/run-result.v1.json\nBAD=1");
  assert.equal(Object.hasOwn(exported, "BAD"), false);
});

test("_execute-agent.yml hands the normalize step a Claude leg's stream-json transcript as its messages, and its job-id as <stage>-<leg-id>", () => {
  const normalize = steps.find((s) => s.id === "normalize");
  assert.equal(
    normalize.env.LANE_MESSAGES_FILE,
    expr(
      "(steps.prepare.outputs.harness || steps.opts.outputs.harness || 'claude-code') == 'claude-code' && steps.adapter.outputs.transcript-file || ''",
    ),
  );
  assert.equal(normalize.env.LANE_LEG_JOB_ID, `${expr("inputs.stage")}-${expr("inputs.leg-id")}`);
  assert.equal(normalize.with.script, "agent-stage-normalize-outputs.sh");
});

test("_execute-agent.yml writes one lane-outcome record per leg: the outcome step reads the exported messages and job-id, and the telemetry step leaves LANE_RECORD to the job", () => {
  const report = steps.find((s) => s.uses === "$/.github/actions/report-lane-outcome");
  assert.equal(report.with["lane-id"], expr("inputs.stage"));
  assert.equal(report.with["execution-file"], expr("steps.normalize.outputs.execution-file"));
  assert.equal(report.if, expr("!cancelled()"));
  const order = steps.map((s) => s.id ?? s.name);
  assert.ok(order.indexOf("normalize") < order.indexOf("review-outcome"));
  assert.ok(order.indexOf("normalize") < order.indexOf("emit-telemetry"));

  const reportSteps = actionSteps("report-lane-outcome");
  const stage = reportSteps.find((s) => s.id === "messages");
  const outcome = reportSteps.find((s) => s.id === "outcome");
  assert.equal(stage.if, "env.LANE_MESSAGES_FILE != ''");
  assert.equal(stage.env.EXECUTION_FILE, expr("env.LANE_MESSAGES_FILE"));
  assert.equal(outcome.env.LEG_JOB_ID, expr("env.LANE_LEG_JOB_ID"));

  const payload = actionSteps("publish-stage-telemetry").find((s) =>
    String(s.run ?? "").includes("stage-payload.mjs"),
  );
  assert.ok(payload, "the payload step exists");
  assert.equal(Object.hasOwn(payload.env, "LANE_RECORD"), false);
});

test("_execute-agent.yml uploads each Claude leg's stream-json transcript sealed, after a failed leg too, only with the caller's key and a clean execution file", () => {
  const upload = stepNamed("Upload sealed transcript");
  assert.ok(upload, "the upload step exists");
  assert.equal(upload.uses, "$/.github/actions/upload-lane-transcript");
  assert.equal(upload["continue-on-error"], true);
  assert.equal(
    upload.if,
    expr(
      "always() && vars.LANE_TRANSCRIPT_PUBLIC_KEY != '' && steps.normalize.outputs.execution-file-clean == 'true' && env.LANE_MESSAGES_FILE != ''",
    ),
  );
  assert.deepEqual(upload.with, {
    "execution-file": expr("env.LANE_MESSAGES_FILE"),
    "transcript-format": "jsonl",
    "public-key": expr("vars.LANE_TRANSCRIPT_PUBLIC_KEY"),
    "job-id": expr("env.LANE_LEG_JOB_ID"),
  });
  const order = steps.map((s) => s.id ?? s.name);
  assert.ok(order.indexOf("normalize") < order.indexOf("Upload sealed transcript"));
});

test("_execute-agent.yml defaults soft-fail to false, warns and exits 0 when soft-fail is true or a provider that is down is allowed, and exits 1 with ::error:: otherwise", async () => {
  const optsStep = steps.find((s) => s.id === "opts");
  assert.ok(optsStep, "opts step exists");
  const defaults = JSON.parse(optsStep.with["defaults-json"]);
  assert.equal(defaults["soft-fail"], "false");

  assert.equal(agentJob.outputs.outcome, expr("steps.normalize.outputs.outcome"));
  assert.equal(
    agentJob.outputs["failure-class"],
    expr("steps.review-outcome.outputs.failure-class || steps.normalize.outputs.failure-class"),
  );

  const failStep = stepNamed("Fail job when execution failed without handoff");
  assert.ok(failStep, "fail step exists");
  assert.equal(
    failStep.if,
    expr(
      "!cancelled() && steps.normalize.outputs.outcome != 'success' && steps.normalize.outputs.handoff != 'true'",
    ),
  );
  assert.equal(failStep.uses, "$/.github/actions/report-stage-failure");
  assert.equal(failStep.with["soft-fail"], expr("steps.opts.outputs.soft-fail"));

  const runFailStep = (softFail, failureClass = "policy-denied") =>
    spawnSync("bash", [path.join(__dirname, "../actions/report-stage-failure/report.sh")], {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        STAGE: "spec-verify",
        LEG_ID: "spec-verify-primary",
        FAILURE_CLASS: failureClass,
        ...(softFail === undefined ? {} : { SOFT_FAIL: softFail }),
      },
    });

  const advisory = runFailStep("true");
  assert.equal(advisory.status, 0, advisory.stderr);
  assert.equal(
    advisory.stdout.trim(),
    "::warning::stage=spec-verify class=policy-denied (unit=spec-verify-primary, advisory soft-fail)",
  );
  assert.doesNotMatch(advisory.stdout + advisory.stderr, /::error::/u);

  const { DOWN_FAILURE_CLASSES } = await import("#automation-core/types");
  for (const limit of DOWN_FAILURE_CLASSES) {
    const refused = runFailStep("down", limit);
    assert.equal(refused.status, 0, limit);
    assert.match(refused.stdout, /^::warning::.* The review starts again later\.$/mu);
    assert.equal(runFailStep("false", limit).status, 1, limit);
  }
  for (const other of ["shell-failed", "timeout", "schema-invalid", "no-outcome", "unknown", ""]) {
    assert.equal(runFailStep("down", other).status, 1, other);
  }

  for (const nonSoftValue of ["false", "", "yes", "down", undefined]) {
    const enforcing = runFailStep(nonSoftValue);
    assert.equal(enforcing.status, 1, `expected exit 1 for SOFT_FAIL=${String(nonSoftValue)}`);
    assert.match(
      enforcing.stdout,
      /^::error::stage=spec-verify class=policy-denied \(unit=spec-verify-primary\)\. Rule: .* Fix: .* Not a fix: /u,
    );
    for (const [, quoted] of enforcing.stdout.matchAll(/'([^']+)'/gu)) {
      assert.ok(stepNamed(quoted), `the message names the step ${quoted}`);
    }
    assert.doesNotMatch(enforcing.stdout + enforcing.stderr, /::warning::/u);
  }
});
