"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { parseWorkflow } = require("#scripts/workflow-yaml");

const ROOT = path.join(__dirname, "../../..");
const parse = (file) => parseWorkflow(fs.readFileSync(path.join(ROOT, ".github", file), "utf8"));
const expr = (body) => `\${{ ${body} }}`;
const stepOf = (steps, id) => steps.find((step) => step.id === id);

const action = parse("actions/publish-evidence/action.yml");
const workflow = parse("workflows/pr-review-publish-evidence.yml");
const { steps } = workflow.jobs["publish-evidence"];

const CALLERS = [
  {
    file: "implement-work-item.yml",
    publisher: "publish-work",
    composite: "publish-work-item",
    condition: "!cancelled() && steps.opts.outputs.pushed == 'true'",
    with: {
      "pr-number": "needs.publish-work.outputs.pr-number",
      "structured-output-artifact": "needs.implement-issue.outputs.structured-output-artifact",
      commit: "needs.push-work.outputs.head-sha || needs.select-work-slot.outputs.wip-branch-sha",
    },
  },
  {
    file: "unblock-pull-request.yml",
    publisher: "publish-unblock",
    composite: "publish-unblock-result",
    condition:
      "!cancelled() && (steps.opts.outputs.patch-name == '' || steps.opts.outputs.pushed == 'true')",
    with: {
      "pr-number": "needs.resolve-unblock.outputs.pr-number",
      "structured-output-artifact": "needs.unblock-pr.outputs.structured-output-artifact",
      commit: "needs.push-unblock.outputs.head-sha || needs.resolve-unblock.outputs.head-sha",
    },
  },
  {
    file: "ad-hoc-agent.yml",
    publisher: "publish-ad-hoc-result",
    composite: "run-ad-hoc-agent-ops",
    condition: "!cancelled() && inputs.operation == 'publish'",
    with: {
      "pr-number": "needs.publish-ad-hoc-result.outputs.pr-number",
      "structured-output-artifact": "needs.run-ad-hoc-agent.outputs.structured-output-artifact",
      commit: "needs.push-ad-hoc-draft.outputs.head-sha",
    },
  },
];

test("the job that records publishes only the names of the files with its own token", () => {
  const [stage, publish, ...rest] = action.runs.steps;
  assert.deepEqual(rest, []);
  assert.equal(stage.uses, "$/.github/actions/collect-evidence");
  assert.equal(publish.if, expr("steps.evidence.outputs.text-file != ''"));
  assert.equal(publish["continue-on-error"], true);
  assert.deepEqual(publish.with, {
    kind: "pr",
    target: expr("inputs.pr-number"),
    name: "evidence",
    unassociated: "true",
    "body-file": expr("steps.evidence.outputs.text-file"),
    "github-token": expr("inputs.github-token"),
  });
});

test("a lane that may not write to the pull request starts no job for the evidence token", () => {
  assert.equal(action.runs.steps.at(-1).id, "publish");
  assert.equal(action.outputs.recorded.value, expr("steps.publish.outputs.published == 'true'"));
});

test("the evidence token is asked for only with a clean recording and goes only to the upload", () => {
  const mint = stepOf(steps, "mint");
  const at = steps.indexOf(mint);
  assert.equal(steps[at - 1].uses, "$/.github/actions/collect-evidence");
  assert.equal(mint.if, expr("steps.evidence.outputs.attach != ''"));
  assert.equal(mint["continue-on-error"], true);
  assert.equal(mint.with.lane, "pr-review-publish-evidence");
  assert.equal(mint.with.activity, "publish-evidence");
  assert.equal(mint.with["pr-number"], expr("inputs.pr-number"));
  assert.deepEqual(JSON.parse(mint.with["options-json"]), { "require-broker": true });
  assert.equal(steps[at + 1].id, "publish");
  assert.deepEqual(
    steps.filter((step) => JSON.stringify(step.with ?? {}).includes("mint.outputs.token")),
    [steps[at + 1], steps.at(-1)],
  );
  assert.equal(steps.at(-1).uses, "$/.github/actions/delete-lane-token");
  assert.ok(steps.every((step) => !step.uses?.includes("checkout")));
});

test("the files go into the pull request artifact, which carries the commit in its own field", () => {
  const publish = stepOf(steps, "publish");
  assert.equal(publish.uses, "$/.github/actions/publish-github-artifact");
  assert.deepEqual(publish.with, {
    kind: "pr",
    target: expr("inputs.pr-number"),
    name: "evidence",
    commit: expr("inputs.commit"),
    unassociated: "true",
    "body-file": expr("steps.evidence.outputs.body-file"),
    attach: expr("steps.evidence.outputs.attach"),
    "github-token": expr("steps.mint.outputs.token"),
  });
});

test("a refused token or upload leaves the names of the files and warns", () => {
  const publish = stepOf(steps, "publish");
  const warn = steps[steps.indexOf(publish) + 1];
  assert.equal(publish.if, expr("steps.mint.outputs.token != ''"));
  assert.equal(publish["continue-on-error"], true);
  assert.equal(warn.if, expr("!cancelled() && steps.publish.outputs.published != 'true'"));
  assert.match(warn.run, /::warning::/u);
});

for (const { file, publisher, composite, condition, with: inputs } of CALLERS) {
  test(`${file} names the recording in its own job and attaches it in the next`, () => {
    const { jobs } = parse(`workflows/${file}`);
    const { outputs, runs } = parse(`actions/${composite}/action.yml`);
    const call = stepOf(runs.steps, "evidence");
    assert.equal(call.uses, "$/.github/actions/publish-evidence");
    assert.equal(call.if, expr(condition));
    assert.equal(call["continue-on-error"], true);
    assert.deepEqual(new Set(Object.keys(call.with)), new Set(Object.keys(action.inputs)));
    assert.equal(outputs.recorded.value, expr("steps.evidence.outputs.recorded"));
    assert.equal(jobs[publisher].outputs.recorded, expr("steps.publish.outputs.recorded"));

    const next = jobs["publish-evidence"];
    assert.equal(next.uses, "$/.github/workflows/pr-review-publish-evidence.yml");
    assert.equal(next.if, expr(`!cancelled() && needs.${publisher}.outputs.recorded == 'true'`));
    assert.deepEqual(
      next.with,
      Object.fromEntries(Object.entries(inputs).map(([name, value]) => [name, expr(value)])),
    );
    assert.deepEqual(Object.keys(next.with), Object.keys(workflow.on.workflow_call.inputs));
    for (const [, job] of JSON.stringify(next.with).matchAll(/needs\.([\w-]+)\./gu)) {
      assert.ok(next.needs.includes(job), job);
    }
  });
}
