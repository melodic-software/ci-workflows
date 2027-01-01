import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import expressions from "#scripts/actions-expression.cjs";
import workflowSteps from "#scripts/workflow-steps.cjs";
import workflowYaml from "#scripts/workflow-yaml";

import { annotateEnvironmentProblems, readEnvironmentProblems } from "./environment-problems.mjs";

const WORKFLOWS = path.join(import.meta.dirname, "../../workflows");
const readWorkflow = (name) =>
  workflowYaml.parseWorkflow(fs.readFileSync(path.join(WORKFLOWS, name), "utf8"));
const LEFTOVERS = "$/.github/actions/report-agent-leftovers";
const STAGE = "$/.github/workflows/_partitioned-agent-stage.yml";

test("one annotation names the problems of all agents, shortened and on one command line", () => {
  const long = `b ${"x".repeat(200)}`;
  const json = JSON.stringify([[["a\n::error::planted"], [long, "c"]], [["c", "d", "e"]]]);
  const annotation = annotateEnvironmentProblems(readEnvironmentProblems(json));
  assert.equal(annotation.trimEnd().split("\n").length, 1);
  const [, title, data] = /^::warning title=([^:]*)::(.*)\n$/u.exec(annotation);
  assert.equal(title, "5 environment problems");
  const lines = decodeURIComponent(data).split("\n");
  assert.equal(lines[0], "- a ::error::planted");
  assert.match(lines[1], /^- b x+\.\.\.$/u);
  assert.ok(lines[1].length <= 122, lines[1]);
  assert.deepEqual(lines.slice(2), ["- c", "- and 2 more", "The job summary has the full text."]);
});

test("a run without a readable problem writes no annotation", () => {
  for (const json of [undefined, "", "[]", "[[],[]]", "{broken", "[1,null]"]) {
    assert.equal(annotateEnvironmentProblems(readEnvironmentProblems(json)), "", json);
  }
});

test("every pipeline with an agent reports the problems of all its stages once, in a job after them", () => {
  const pipelines = fs
    .readdirSync(WORKFLOWS)
    .filter((name) => name.endsWith(".yml"))
    .map((name) => [name, readWorkflow(name).jobs])
    .filter(([, jobs]) => Object.values(jobs).some(({ uses }) => uses === STAGE));
  assert.ok(pipelines.length >= 10);
  for (const [name, jobs] of pipelines) {
    const stages = Object.keys(jobs).filter((job) => jobs[job].uses === STAGE);
    if (name === "ad-hoc-agent.yml") {
      assert.ok(stages.every((stage) => jobs["report-outcome"].needs.includes(stage)));
      continue;
    }
    const reports = Object.values(jobs).flatMap((job) =>
      workflowSteps
        .flattenSteps(job.steps ?? [])
        .filter(({ uses }) => uses === LEFTOVERS)
        .map((step) => ({ job, step })),
    );
    assert.equal(reports.length, 1, name);
    const [{ job, step }] = reports;
    const needs = Object.fromEntries(
      stages.map((stage) => [stage, { outputs: { "environment-problems": `[["${stage}"],[]]` } }]),
    );
    assert.ok(
      stages.every((stage) => job.needs.includes(stage)),
      name,
    );
    const problems = expressions.evaluate(step.with["environment-problems"], { needs });
    assert.deepEqual(readEnvironmentProblems(problems), stages, name);
  }
});
