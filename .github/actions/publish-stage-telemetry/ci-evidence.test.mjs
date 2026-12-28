import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { makeTemporaryDirectory } from "../../scripts/temporary-directories.cjs";
import workflowYaml from "../../scripts/workflow-yaml.cjs";
import { executeCommandAsync } from "../run-automation-core/cli.ts";
import { buildTelemetryPayload } from "./stage-payload.mjs";

const origin = "9b3b11689d48".padEnd(40, "a");
const cacheKey = "run-checks-tools-Linux-X64-v2-3a971217ee314724";
const readYaml = (file) =>
  workflowYaml.parseWorkflow(readFileSync(new URL(file, import.meta.url), "utf8"));
const workflow = (name) => readYaml(`../../workflows/${name}.yml`);

async function attributes(env) {
  const workspaceDir = makeTemporaryDirectory("ci-evidence-");
  const file = path.join(workspaceDir, "otel.jsonl");
  const payload = buildTelemetryPayload({
    RUN_ID: "52194757910",
    RUN_ATTEMPT: "2",
    STAGE: "checks",
    TASK_RESULT: "success",
    OTEL_FILE: file,
    ...env,
  });
  await executeCommandAsync({ command: "emit-telemetry", workspaceDir, payload });
  const record = readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .find((item) => item.resourceSpans);
  const span = record.resourceSpans[0].scopeSpans[0].spans[0];
  return Object.fromEntries(
    span.attributes.map(({ key, value }) => [key, value.stringValue ?? value.intValue]),
  );
}

test("workflow_run carries the checks attempt and origin into review OTLP, independent of the child SHA", async () => {
  const attrs = await attributes({
    STAGE: "review-pull-request",
    GITHUB_SHA: "b".repeat(40),
    PARENT_RUN_ID: "52193842612",
    PARENT_RUN_ATTEMPT: "1",
    ORIGIN_HEAD_SHA: origin,
  });
  assert.equal(attrs["automation.parent_run_id"], "52193842612");
  assert.equal(attrs["automation.parent_run_attempt"], "1");
  assert.equal(attrs["automation.origin_head_sha"], origin);
  assert.equal(attrs["automation.run_attempt"], "2");
  assert.equal(attrs["automation.cache_restore_outcome"], undefined);
});

test("missing or malformed CI evidence creates no fake edges or cache labels", async () => {
  const attrs = await attributes({
    PARENT_RUN_ID: "5",
    PARENT_RUN_ATTEMPT: "",
    ORIGIN_HEAD_SHA: "truncated",
    CACHE_RESTORE_OUTCOME: "bad",
    CACHE_MATCHED_KEY: "arbitrary",
  });
  for (const key of [
    "parent_run_id",
    "parent_run_attempt",
    "origin_head_sha",
    "cache_restore_outcome",
    "cache_matched_key",
  ]) {
    assert.equal(attrs[`automation.${key}`], undefined);
  }
});

for (const outcome of ["exact", "fallback", "miss", "disabled"]) {
  test(`OTLP carries ${outcome} separately from model token counts`, async () => {
    const attrs = await attributes({
      CACHE_RESTORE_OUTCOME: outcome,
      CACHE_MATCHED_KEY: cacheKey,
      CACHE_READ_TOKENS: "17",
    });
    assert.equal(attrs["automation.cache_restore_outcome"], outcome);
    assert.equal(
      attrs["automation.cache_matched_key"],
      ["exact", "fallback"].includes(outcome) ? cacheKey : undefined,
    );
    assert.equal(attrs["gen_ai.usage.cache_read_input_tokens"], "17");
  });
}

test("all checks jobs publish the actual composite restore outputs", () => {
  for (const name of ["run-checks", "_run-checks-single", "_run-repo-code-checks"]) {
    const job = workflow(name).jobs[name.replace(/^_/u, "")];
    const stage = job.steps.find(
      (step) => step.uses === "$/.github/actions/publish-stage-telemetry",
    );
    assert.equal(
      stage.env.CACHE_RESTORE_OUTCOME,
      `\${{ steps.tool_cache.outputs.restore-outcome }}`,
    );
    assert.equal(stage.env.CACHE_MATCHED_KEY, `\${{ steps.tool_cache.outputs.matched-key }}`);
  }
});

test("automatic handoffs take parent identity from the event and recovery assesses that attempt", () => {
  const { env } = readYaml("./action.yml").runs.steps.find((step) => step.id === "stage");
  assert.equal(env.PARENT_RUN_ID, `\${{ github.event.workflow_run.id }}`);
  assert.equal(env.PARENT_RUN_ATTEMPT, `\${{ github.event.workflow_run.run_attempt }}`);
  assert.match(env.ORIGIN_HEAD_SHA, /github\.event\.workflow_run\.head_sha/u);
  assert.doesNotMatch(env.ORIGIN_HEAD_SHA, /\|\| github\.sha\s*\}\}/u);
  const recovery = workflow("recover-red-main").jobs["assess-red-main"];
  const assess = recovery.steps.find((step) => step.id === "assess");
  assert.match(assess.env.RUN_ID, /github\.event\.workflow_run\.id/u);
  assert.match(assess.env.HEAD_SHA, /github\.event\.workflow_run\.head_sha/u);
  assert.match(assess.env.RUN_ATTEMPT, /github\.event\.workflow_run\.run_attempt/u);
  assert.match(assess.env.WORKFLOW_ID, /github\.event\.workflow_run\.workflow_id/u);
  assert.ok(
    recovery.steps.some((step) => step.uses === "$/.github/actions/publish-stage-telemetry"),
  );
  const review = workflow("_resolve-pr-context");
  for (const key of ["parent-run-id", "parent-run-attempt", "origin-head-sha"]) {
    assert.match(review.on.workflow_call.outputs[key].value, /jobs\.resolve-pr-context\.outputs/u);
    assert.match(review.jobs["resolve-pr-context"].outputs[key], /github\.event\.workflow_run\./u);
  }
});

test("fallback telemetry keeps a compatible legacy key but rejects arbitrary cache text", async () => {
  const key = "run-checks-tools-Linux-ARM64-v1-108b5a1cce16569e";
  for (const value of [key, "other-cache", `${key}\ninjected`]) {
    const attrs = await attributes({ CACHE_RESTORE_OUTCOME: "fallback", CACHE_MATCHED_KEY: value });
    assert.equal(attrs["automation.cache_matched_key"], value === key ? value : undefined);
  }
});
