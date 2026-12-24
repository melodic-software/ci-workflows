"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.join(__dirname, "..", "..");
const WORKFLOW_PATH = path.join(REPO_ROOT, ".github", "workflows", "ad-hoc-agent.yml");

test("ad-hoc-agent.yml enforces verify-trigger, workflow_dispatch|schedule gate, trusted-prompts-only, and zero shell input interpolation", () => {
  const raw = fs.readFileSync(WORKFLOW_PATH, "utf8");
  const wf = parseWorkflow(raw);

  assert.deepEqual(wf.permissions, {});
  assert.equal(wf.jobs["verify-trigger"].uses, "$/.github/workflows/verify-trigger.yml");
  assert.equal(wf.jobs["verify-trigger"].with["allow-schedule"], true);

  const prepare = wf.jobs["prepare-ad-hoc"];
  assert.match(prepare.if, /github\.event_name == 'workflow_dispatch'/u);
  assert.match(prepare.if, /github\.event_name == 'schedule'/u);
  assert.equal(prepare["runs-on"], "$" + "{{ vars.RUNNER_ROLE_HOSTED_LIGHT || 'ubuntu-slim' }}");

  const runJob = wf.jobs["run-ad-hoc-agent"];
  assert.equal(runJob.uses, "$/.github/workflows/_partitioned-agent-stage.yml");
  assert.equal(runJob.with.stage, "ad-hoc");
  assert.match(runJob.with["options-json"], /"trusted-prompts-only":true/u);
  assert.match(runJob.with["options-json"], /"block-outside-reads":true/u);
  assert.match(
    runJob.with["options-json"],
    /"prompt-file":"packages\/automation-core\/src\/capabilities\/ad-hoc\/ad-hoc\.md"/u,
  );
  assert.match(runJob.with["options-json"], /"disallowed-tools":"WebFetch\\nWebSearch"/u);

  for (const job of Object.values(wf.jobs)) {
    for (const step of job.steps ?? []) {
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

test("ad-hoc-agent.yml gates branch push and PR open on can-publish and uploads canonical 14-day report artifact", () => {
  const wf = parseWorkflow(fs.readFileSync(WORKFLOW_PATH, "utf8"));
  const pushJob = wf.jobs["push-ad-hoc-draft"];
  assert.match(pushJob.if, /needs\.prepare-ad-hoc\.outputs\.can-publish == 'true'/u);

  const publishJob = wf.jobs["publish-ad-hoc-result"];
  const mintPrStep = publishJob.steps.find((s) => s.id === "mint");
  assert.match(mintPrStep.if, /needs\.prepare-ad-hoc\.outputs\.can-publish == 'true'/u);
  assert.match(mintPrStep.if, /needs\.push-ad-hoc-draft\.outputs\.pushed == 'true'/u);
  assert.equal(mintPrStep.with.activity, "open-pr");

  const uploadStep = publishJob.steps.find(
    (s) => s.name === "Upload canonical ad-hoc report and evidence artifact",
  );
  assert.ok(uploadStep);
  assert.match(uploadStep.uses, /^actions\/upload-artifact@[0-9a-f]{40}$/u);
  assert.equal(uploadStep.with["retention-days"], 14);
});
