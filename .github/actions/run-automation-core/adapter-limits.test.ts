import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import { SAVE_RESERVE_MINUTES } from "#automation-core/agent-execution";
import workflowYaml from "#scripts/workflow-yaml";

import { readTimeoutMs } from "./commands/adapter-limits.ts";

const JOB_MINUTES = 90;

const readMinutes = (configured: string, minutesSinceStart?: number): number => {
  const startedAt = Math.floor(Date.now() / 1000) - (minutesSinceStart ?? 0) * 60;
  const job =
    minutesSinceStart === undefined
      ? {}
      : {
          AUTOMATION_INVOKE_JOB_STARTED_AT: String(startedAt),
          AUTOMATION_INVOKE_JOB_TIMEOUT_MINUTES: String(JOB_MINUTES),
        };
  return Math.round(
    readTimeoutMs({ AUTOMATION_INVOKE_TIMEOUT_MINUTES: configured, ...job }) / 60_000,
  );
};

test("the agent stops early enough that the next steps can save its work", () => {
  assert.equal(readMinutes("45", 5), 45);
  assert.equal(readMinutes("75", 5), 75);
  assert.equal(readMinutes("75", 40), JOB_MINUTES - SAVE_RESERVE_MINUTES - 40);
  assert.equal(readMinutes("75", 85), 1);
});

test("a run without a known start of its job keeps the configured limit", () => {
  assert.equal(readMinutes("75"), 75);
  assert.equal(readMinutes("not-a-number"), 45);
});

test("the adapter is told the real limit of its job and the start that the setup step recorded", () => {
  const file = new URL("../../workflows/_execute-agent.yml", import.meta.url);
  const job = workflowYaml.parseWorkflow(fs.readFileSync(file, "utf8")).jobs["run-agent"];
  const steps: { id?: string; uses?: string; env?: Record<string, string> }[] = job.steps;
  const env = steps.find(({ id }) => id === "adapter")?.env ?? {};
  assert.equal(env.AUTOMATION_INVOKE_JOB_TIMEOUT_MINUTES, String(job["timeout-minutes"]));
  assert.equal(env.AUTOMATION_INVOKE_JOB_STARTED_AT, `\${{ steps.runner.outputs.job-started-at }}`);
  const recordedAt = steps.findIndex(({ id }) => id === "runner");
  assert.equal(steps[recordedAt]?.uses, "$/.github/actions/setup-agent-runner");
  assert.ok(
    steps.slice(0, recordedAt).every(({ uses }) => uses?.includes("resolve-workflow-options")),
  );
});
