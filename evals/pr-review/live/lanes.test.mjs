import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { resolveWorkflowOptions } from "#actions/resolve-workflow-options/resolve.ts";
import { executeCommandAsync } from "#actions/run-automation-core/cli.ts";
import { BUNDLED_ROOT } from "#actions/run-automation-core/commands/shared.ts";
import { DEFAULT_TIMEOUT_MINUTES } from "#automation-core/agent-execution";
import {
  loadConfig,
  STAGE_MAX_TURNS_RANGE,
  STAGE_TIMEOUT_MINUTES_RANGE,
} from "#automation-core/config";
import workflowYaml from "#scripts/workflow-yaml";

import { ALL_LANES, LANES, laneSettings, SPEC_LANE } from "./lanes.mjs";

const JOBS = {
  "code-review": "review-code",
  "security-review": "review-security",
  "merge-risk-classifier": "assess-merge-risk",
  [SPEC_LANE]: "verify-spec",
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
  const stageJob = partitioned ? readJobs("_partitioned-agent-stage.yml")["run-primary"] : job;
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

// Why: the cases come from public pull requests, so an agent with web tools could look up the answer.
const WEB_TOOLS = ["WebFetch", "WebSearch"];

for (const lane of LANES) {
  test(`${lane} settings match the production workflows, except for the web tools`, () => {
    const production = productionOptions(lane);
    const settings = laneSettings(lane, "ci-workflows");
    const loaded = settings.tools.length > 0 ? settings.tools : settings.allowedTools;
    assert.deepEqual([...loaded, ...WEB_TOOLS], toolList(production.tools));
    assert.deepEqual(settings.allowedTools, toolList(production["allowed-tools"]));
    assert.deepEqual(
      new Set(settings.disallowedTools),
      new Set(["Bash", "Edit", "Write", ...WEB_TOOLS]),
    );
    assert.equal(settings.timeoutMs, Number(production["timeout-minutes"]) * 60_000);
    assert.equal(settings.schemaPath, path.join(BUNDLED_ROOT, production["json-schema-file"]));
  });
}

test("spec-verify has the tools, permissions, time and schema of the production workflows", () => {
  const production = productionOptions(SPEC_LANE);
  const settings = laneSettings(SPEC_LANE, "ci-workflows");
  assert.deepEqual(settings.tools, toolList(production.tools));
  assert.deepEqual(settings.allowedTools, toolList(production["allowed-tools"]));
  assert.deepEqual(settings.disallowedTools, toolList(production["disallowed-tools"]));
  assert.equal(settings.permissionMode, production["permission-mode"]);
  assert.equal(settings.timeoutMs, Number(production["timeout-minutes"]) * 60_000);
  assert.equal(settings.schemaPath, path.join(BUNDLED_ROOT, production["json-schema-file"]));
});

for (const lane of ALL_LANES) {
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
        "permission-mode": "auto",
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

function historicalRepo(t, config) {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "live-lanes-"));
  t.after(() => fs.rmSync(repoDir, { recursive: true, force: true }));
  const text = typeof config === "string" ? config : JSON.stringify(config);
  fs.writeFileSync(path.join(repoDir, "automation.json"), text);
  return repoDir;
}

const LEGACY_CONFIG = {
  schemaVersion: 1,
  checks: { tools: ["vulture"] },
  execution: { harnesses: ["codex-cli"] },
};
const maxTurnsAt = (repoDir) => laneSettings("code-review", "demo", { repoDir }).maxTurns;

test("a historical config with retired keys still gives its turn budget", (t) => {
  assert.throws(() => loadConfig(LEGACY_CONFIG));
  const stages = { "code-review": { maxTurns: 42 } };
  const execution = { ...LEGACY_CONFIG.execution, stages };
  for (const config of [
    { ...LEGACY_CONFIG, stages },
    { ...LEGACY_CONFIG, execution },
    { ...LEGACY_CONFIG, execution, stages: { "code-review": { enabled: true } } },
  ]) {
    assert.equal(maxTurnsAt(historicalRepo(t, config)), 42, JSON.stringify(config));
  }
});

test("a historical config without a usable turn budget gives the lane default", (t) => {
  const { maxTurns } = laneSettings("code-review", "demo");
  const withTurns = (value) => ({
    ...LEGACY_CONFIG,
    stages: { "code-review": { maxTurns: value } },
  });
  for (const config of [
    LEGACY_CONFIG,
    withTurns(0),
    withTurns(1.5),
    withTurns(201),
    withTurns(1_000_000),
    withTurns("42"),
    "{",
    "null",
  ]) {
    assert.equal(maxTurnsAt(historicalRepo(t, config)), maxTurns, JSON.stringify(config));
  }
});

test("top-level stages win over execution.stages in a historical config", (t) => {
  const repoDir = historicalRepo(t, {
    ...LEGACY_CONFIG,
    stages: { "code-review": { maxTurns: 60, timeoutMinutes: 20 } },
    execution: {
      ...LEGACY_CONFIG.execution,
      stages: { "code-review": { maxTurns: 42, timeoutMinutes: 30 } },
    },
  });
  const { maxTurns, timeoutMs } = laneSettings("code-review", "demo", { repoDir });
  assert.deepEqual([maxTurns, timeoutMs], [60, 20 * 60_000]);
});

for (const [name, base] of [
  ["valid", { schemaVersion: 1 }],
  ["historical", LEGACY_CONFIG],
]) {
  test(`a ${name} config gives its stage timeout only when the schema allows it`, (t) => {
    for (const [timeoutMinutes, expected] of [
      [1, 1],
      [75, 75],
      ...(name === "historical"
        ? [
            [0, DEFAULT_TIMEOUT_MINUTES],
            [76, DEFAULT_TIMEOUT_MINUTES],
            ["20", DEFAULT_TIMEOUT_MINUTES],
          ]
        : []),
    ]) {
      const repoDir = historicalRepo(t, { ...base, stages: { "code-review": { timeoutMinutes } } });
      const { timeoutMs } = laneSettings("code-review", "demo", { repoDir });
      assert.equal(timeoutMs, expected * 60_000, String(timeoutMinutes));
    }
  });
}

test("the stage budget ranges match automation.schema.json", () => {
  const { $defs } = JSON.parse(
    fs.readFileSync(path.join(BUNDLED_ROOT, "schemas/v1/automation.schema.json"), "utf8"),
  );
  const { maxTurns, timeoutMinutes } = $defs.stageExecutionConfigBase.properties;
  const rangeOf = ({ minimum, maximum }) => ({ min: minimum, max: maximum });
  assert.deepEqual(STAGE_MAX_TURNS_RANGE, rangeOf(maxTurns));
  assert.deepEqual(STAGE_TIMEOUT_MINUTES_RANGE, rangeOf(timeoutMinutes));
});

test("an unknown lane is refused", () => {
  assert.throws(() => laneSettings("repair", "standards"), /unknown lane/u);
});
