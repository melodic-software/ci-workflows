import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { resolveWorkflowOptions } from "#actions/resolve-workflow-options/resolve.ts";
import { executeCommandAsync } from "#actions/run-automation-core/cli.ts";
import { BUNDLED_ROOT } from "#actions/run-automation-core/commands/shared.ts";
import workflowYaml from "#scripts/workflow-yaml";

import { LANES, laneSettings } from "./lanes.mjs";

const JOBS = {
  "code-review": "review-code",
  "security-review": "review-security",
  "merge-risk-classifier": "assess-merge-risk",
};

const readJobs = (name) =>
  workflowYaml.parseWorkflow(
    fs.readFileSync(path.join(BUNDLED_ROOT, ".github/workflows", name), "utf8"),
  ).jobs;

function constantsOfFormat(expression) {
  const template = /format\('(.*?)'(?:, |\))/su.exec(expression)[1];
  return JSON.parse(
    template
      .replace(/\{\d+\}/gu, "null")
      .replaceAll("{{", "{")
      .replaceAll("}}", "}"),
  );
}

function productionOptions(lane) {
  const job = readJobs("review-pull-request.yml")[JOBS[lane]];
  assert.equal(job.with.stage, lane);
  const laneOptions = constantsOfFormat(job.with["options-json"]);
  const partitioned = job.uses.endsWith("/_partitioned-agent-stage.yml");
  const stageJob = partitioned
    ? readJobs("_partitioned-agent-stage.yml")["run-primary"]
    : job;
  assert.match(stageJob.uses, /\/_execute-agent\.yml$/u);
  const options = partitioned
    ? { ...constantsOfFormat(stageJob.with["options-json"]), ctx: laneOptions }
    : laneOptions;
  const optionsStep = readJobs("_execute-agent.yml")["run-agent"].steps.find(
    ({ id }) => id === "opts",
  );
  return resolveWorkflowOptions({
    optionsJson: JSON.stringify(options),
    defaultsJson: optionsStep.with["defaults-json"],
  });
}

const toolList = (text) => (text ?? "").split("\n").filter(Boolean);

for (const lane of LANES) {
  test(`${lane} settings match the production workflows`, () => {
    const production = productionOptions(lane);
    const settings = laneSettings(lane, "ci-workflows");
    assert.deepEqual(settings.tools, toolList(production.tools));
    assert.deepEqual(
      settings.allowedTools,
      toolList(production["allowed-tools"]),
    );
    assert.deepEqual(
      settings.disallowedTools,
      toolList(production["disallowed-tools"]),
    );
    assert.equal(
      settings.timeoutMs,
      Number(production["timeout-minutes"]) * 60_000,
    );
    assert.equal(
      settings.schemaPath,
      path.join(BUNDLED_ROOT, production["json-schema-file"]),
    );
  });

  test(`${lane} runs with the fixed options the eval copies`, () => {
    const production = productionOptions(lane);
    assert.deepEqual(
      Object.fromEntries(
        [
          "permission-mode",
          "sandbox",
          "block-outside-reads",
          "trusted-prompts-only",
          "export-patch",
          "otel-receiver",
        ].map((key) => [key, production[key]]),
      ),
      {
        "permission-mode": "dontAsk",
        sandbox: "true",
        "block-outside-reads": "true",
        "trusted-prompts-only": "true",
        "export-patch": "false",
        "otel-receiver": "true",
      },
    );
  });

  test(`${lane} model, effort, turns and prompt match resolve-config`, async () => {
    const { outputs } = await executeCommandAsync({
      command: "resolve-config",
      stage: lane,
      workspaceDir: BUNDLED_ROOT,
    });
    const settings = laneSettings(lane, "ci-workflows");
    assert.equal(settings.model, outputs.model);
    assert.equal(settings.effort, outputs.effort);
    assert.equal(String(settings.maxTurns), outputs["max-turns"]);
    assert.equal(settings.promptPath, path.join(BUNDLED_ROOT, outputs.prompt));
  });
}

test("standards gives its two review lanes more turns", () => {
  assert.deepEqual(
    LANES.map((lane) => laneSettings(lane, "standards").maxTurns),
    [50, 50, laneSettings("merge-risk-classifier", "ci-workflows").maxTurns],
  );
});

test("an unknown lane is refused", () => {
  assert.throws(() => laneSettings("spec-verify", "standards"), /unknown lane/u);
});
