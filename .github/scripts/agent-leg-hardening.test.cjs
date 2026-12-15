"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.join(__dirname, "..", "..");

function readWorkflow(name) {
  return parseWorkflow(
    fs.readFileSync(path.join(REPO_ROOT, ".github", "workflows", name), "utf8"),
  );
}

test("_agent-leg.yml turns on the outside-read block for the run-claude-cli leg", () => {
  const step = readWorkflow("_agent-leg.yml").jobs["run-agent-leg"].steps.find(
    (s) => s.id === "agent-claude",
  );
  assert.equal(step?.with?.["block-outside-reads"], "true");
});

test("_execute-agent.yml probes bubblewrap on self-hosted Linux before a claude-code leg runs", () => {
  const steps = readWorkflow("_execute-agent.yml").jobs["run-agent"].steps;
  const probeAt = steps.findIndex(
    (s) => s.name === "Verify bubblewrap on self-hosted runners",
  );
  const adapterAt = steps.findIndex((s) => s.id === "adapter");
  assert.ok(probeAt !== -1, "the bubblewrap probe step exists");
  assert.ok(probeAt < adapterAt, "the probe runs before the agent");
  const probe = steps[probeAt];
  assert.match(probe.if, /runner\.environment == 'self-hosted'/u);
  assert.match(probe.if, /runner\.os == 'Linux'/u);
  assert.match(
    probe.if,
    /\(steps\.prepare\.outputs\.harness \|\| inputs\.harness \|\| 'claude-code'\) == 'claude-code'/u,
  );
  assert.match(probe.run, /bwrap --unshare-pid --dev-bind \/ \/ true/u);
  assert.match(probe.run, /exit 1/u);
});

test("review-pull-request.yml no longer declares the ignored block-outside-reads input", () => {
  const review = readWorkflow("review-pull-request.yml");
  assert.equal(
    Object.hasOwn(review.on.workflow_call.inputs, "block-outside-reads"),
    false,
  );
});
