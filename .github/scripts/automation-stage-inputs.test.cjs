"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { parseWorkflow } = require("./workflow-yaml.cjs");

test("every reusable workflow defaults trusted-prompts-only to true", () => {
  const workflowsDir = path.join(__dirname, "../workflows");
  const defaults = Object.fromEntries(
    fs
      .readdirSync(workflowsDir)
      .filter((name) => name.endsWith(".yml"))
      .flatMap((name) => {
        const input = parseWorkflow(
          fs.readFileSync(path.join(workflowsDir, name), "utf8"),
        ).on?.workflow_call?.inputs?.["trusted-prompts-only"];
        return input === undefined ? [] : [[name, input.default]];
      }),
  );
  assert.ok("_execute-agent.yml" in defaults);
  assert.deepEqual(
    Object.entries(defaults).filter(([, value]) => value !== true),
    [],
  );
});

test("run-agent-stage, _partitioned-agent-stage, and _execute-agent forward bespoke stage inputs and evals role", () => {
  const executeWf = parseWorkflow(
    fs.readFileSync(
      path.join(__dirname, "../workflows/_execute-agent.yml"),
      "utf8",
    ),
  );
  const adapterStep = Object.values(executeWf.jobs)
    .flatMap((j) => j.steps || [])
    .find((s) => s.id === "adapter");
  assert.ok(adapterStep?.env, "expected adapter step env");
  assert.equal(
    adapterStep.env.AUTOMATION_INVOKE_PLUGIN_DIRS,
    `\${{ inputs.plugin-dirs }}`,
  );
  assert.match(executeWf.on.workflow_call.inputs.role.description, /`evals`/u);

  const stageWf = parseWorkflow(
    fs.readFileSync(
      path.join(__dirname, "../workflows/run-agent-stage.yml"),
      "utf8",
    ),
  );
  assert.match(stageWf.on.workflow_call.inputs.role.description, /`evals`/u);
  for (const inputName of [
    "tools",
    "allowed-tools",
    "disallowed-tools",
    "permission-mode",
    "sandbox",
    "timeout-minutes",
    "cli-version",
    "trusted-prompts-only",
  ]) {
    assert.ok(
      stageWf.on.workflow_call.inputs[inputName],
      `run-agent-stage.yml missing ${inputName}`,
    );
    assert.equal(
      stageWf.jobs["run-stage"].with[inputName],
      `\${{ inputs.${inputName} }}`,
    );
  }

  const partWf = parseWorkflow(
    fs.readFileSync(
      path.join(__dirname, "../workflows/_partitioned-agent-stage.yml"),
      "utf8",
    ),
  );
  assert.match(partWf.on.workflow_call.inputs.role.description, /`evals`/u);
  for (const jobName of ["run-primary", "run-fallback"]) {
    for (const inputName of [
      "sandbox",
      "timeout-minutes",
      "trusted-prompts-only",
    ]) {
      assert.equal(
        partWf.jobs[jobName].with[inputName],
        `\${{ inputs.${inputName} }}`,
      );
    }
    assert.equal(
      partWf.jobs[jobName].with["max-turns"],
      `\${{ matrix.partition.max_turns || inputs.max-turns }}`,
    );
  }
});

test("_execute-agent passes the Claude API key only to an api-key run, and counts the subscription token for it", () => {
  const source = fs.readFileSync(
    path.join(__dirname, "../workflows/_execute-agent.yml"),
    "utf8",
  );
  const lines = source
    .split("\n")
    .filter((line) =>
      /CLAUDE_API_KEY|toJSON\(\s*secrets|secrets\[/iu.test(line),
    );
  assert.equal(lines.length, 3);
  assert.equal(lines[0].trim(), "CLAUDE_API_KEY:");
  const { jobs } = parseWorkflow(source);
  const readers = Object.values(jobs)
    .flatMap((job) => [job, ...(job.steps || [])])
    .flatMap((item) => Object.entries({ ...item.env, ...item.with }))
    .filter(([, value]) => String(value).includes("secrets.CLAUDE_API_KEY"));
  assert.deepEqual(
    readers.map(([name]) => name),
    ["HAS_CLAUDE_CREDENTIAL", "ANTHROPIC_API_KEY"],
  );
  assert.match(
    readers[0][1],
    /credential-kind == 'api-key' && \(secrets\.CLAUDE_API_KEY != '' \|\| secrets\.CLAUDE_CODE_OAUTH_TOKEN != ''\)/u,
  );
  assert.equal(
    readers[1][1],
    `\${{ inputs.credential-kind == 'api-key' && secrets.CLAUDE_API_KEY || '' }}`,
  );
});
