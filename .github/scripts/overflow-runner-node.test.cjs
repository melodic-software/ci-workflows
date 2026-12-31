"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const ROOT = path.join(__dirname, "..", "..");
const WORKFLOWS = path.join(ROOT, ".github", "workflows");
const OVERFLOW_ROLE = /RUNNER_ROLE_(?:LIGHT|BUILD|AGENT|\{0\})/u;
const SETS_UP_NODE = /setup-pinned-node|actions\/setup-node/u;
const RUNS_NODE = /(?:^|[\s;|&(])node\s/u;

function readAction(uses) {
  const file = path.join(ROOT, uses.slice(2), "action.yml");
  return fs.existsSync(file) ? parseWorkflow(fs.readFileSync(file, "utf8")) : undefined;
}

function flattenSteps(steps = []) {
  return steps.flatMap((step) => {
    if (step.parallel) return flattenSteps(step.parallel);
    const uses = String(step.uses ?? "");
    if (!uses.startsWith("$/") || SETS_UP_NODE.test(uses)) return [step];
    return flattenSteps(readAction(uses)?.runs?.steps);
  });
}

function runsNodeBeforeSetup(job) {
  const steps = flattenSteps(job.steps);
  const setup = steps.findIndex((step) =>
    SETS_UP_NODE.test(`${step.uses ?? ""} ${step.run ?? ""}`),
  );
  const use = steps.findIndex((step) => RUNS_NODE.test(String(step.run ?? "")));
  return use !== -1 && (setup === -1 || use < setup);
}

// Why: the runners of the overflow tier have an older Node than those of GitHub, so code that works on GitHub stops there.
test("every job that can move to the overflow runners sets up Node before it runs node", () => {
  const jobs = fs
    .readdirSync(WORKFLOWS)
    .filter((name) => name.endsWith(".yml"))
    .flatMap((name) => {
      const workflow = parseWorkflow(fs.readFileSync(path.join(WORKFLOWS, name), "utf8"));
      return Object.entries(workflow.jobs ?? {}).map(([id, job]) => ({
        id: `${name}: ${id}`,
        job,
      }));
    })
    .filter(({ job }) => OVERFLOW_ROLE.test(JSON.stringify(job["runs-on"] ?? "")));
  const ids = jobs.map(({ id }) => id);
  assert.ok(
    ids.includes("run-checks.yml: run-checks"),
    "the dynamic runner role is no longer found",
  );
  assert.ok(ids.includes("pr-review-resolve-trigger.yml: resolve-review-trigger"));

  const offenders = jobs.filter(({ job }) => runsNodeBeforeSetup(job)).map(({ id }) => id);
  assert.deepEqual(offenders, []);
});
