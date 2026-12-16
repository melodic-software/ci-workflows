"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { parseWorkflow } = require("./workflow-yaml.cjs");

const workflowsDir = path.join(__dirname, "../workflows");
const workflows = fs
  .readdirSync(workflowsDir)
  .filter((name) => /\.ya?ml$/u.test(name))
  .map((name) => [
    name,
    parseWorkflow(fs.readFileSync(path.join(workflowsDir, name), "utf8")),
  ]);
const trustedPromptInputs = Object.fromEntries(
  workflows.flatMap(([name, wf]) => {
    const input = wf.on?.workflow_call?.inputs?.["trusted-prompts-only"];
    return input === undefined ? [] : [[name, input.default]];
  }),
);

test("workflows default trusted-prompts-only to true and pass it on unchanged", () => {
  assert.ok("_execute-agent.yml" in trustedPromptInputs);
  assert.deepEqual(
    trustedPromptInputs,
    Object.fromEntries(
      Object.keys(trustedPromptInputs).map((name) => [name, true]),
    ),
  );

  const forwarded = `\${{ inputs.trusted-prompts-only }}`;
  const passes = workflows.flatMap(([name, wf]) =>
    Object.entries(wf.jobs ?? {})
      .filter(([, job]) => job.with && "trusted-prompts-only" in job.with)
      .map(([jobName, job]) => [
        name,
        jobName,
        job.with["trusted-prompts-only"],
      ]),
  );
  assert.ok(passes.length > 0);
  const accepted = (name, value) =>
    value === forwarded ? name in trustedPromptInputs : Object.is(value, true);
  assert.deepEqual(
    passes.filter(([name, , value]) => !accepted(name, value)),
    [],
  );
});

test("automation-core steps that read prompts or config turn workspace overrides off for trusted prompts", () => {
  const steps = workflows
    .filter(([name]) => name in trustedPromptInputs)
    .flatMap(([name, wf]) =>
      Object.values(wf.jobs ?? {})
        .flatMap((job) => job.steps ?? [])
        .filter(
          (step) =>
            String(step.uses ?? "").endsWith("/run-automation-core") &&
            [
              "batch",
              "invoke-agent-adapter",
              "resolve-adapter",
              "resolve-prompt",
            ].includes(step.with?.command),
        )
        .map((step) => [
          `${name}:${step.id ?? step.name}`,
          step.with["allow-workspace-override"],
        ]),
    );
  assert.ok(steps.length > 0);
  const gatedExpressionText = `\${{ inputs.trusted-prompts-only && 'false' || 'true' }}`;
  assert.deepEqual(
    steps.filter(([, value]) => value !== gatedExpressionText),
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
