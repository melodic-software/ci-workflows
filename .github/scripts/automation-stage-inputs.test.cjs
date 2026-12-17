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

test("workflows default trusted-prompts-only to true, and each call site passes true or forwards a declared input", () => {
  assert.ok("_execute-agent.yml" in trustedPromptInputs);
  assert.deepEqual(
    trustedPromptInputs,
    Object.fromEntries(
      Object.keys(trustedPromptInputs).map((name) => [name, true]),
    ),
  );

  const forwarded = new Set([
    `\${{ inputs.trusted-prompts-only }}`,
    `\${{ needs.resolve-stage.outputs.trusted-prompts-only == 'true' }}`,
    `\${{ needs.resolve-options.outputs.trusted-prompts-only == 'true' }}`,
  ]);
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
    forwarded.has(value) ? name in trustedPromptInputs : Object.is(value, true);
  assert.deepEqual(
    passes.filter(([name, , value]) => !accepted(name, value)),
    [],
  );
});

test("in workflows declaring trusted-prompts-only, automation-core steps that read workspace prompts or config gate them on it", () => {
  const gatedCommands = [
    "batch",
    "invoke-agent-adapter",
    "resolve-adapter",
    "resolve-config",
    "resolve-prompt",
  ];
  const callerConfigSteps = ["run-agent-stage.yml:config"];
  const otherCommands = [
    "derive-trace-context",
    "ensure-check-tools",
    "ensure-provider-cli",
    "report-harness-problems",
  ];
  const steps = workflows
    .filter(([name]) => name in trustedPromptInputs)
    .flatMap(([name, wf]) =>
      Object.values(wf.jobs ?? {})
        .flatMap((job) => job.steps ?? [])
        .filter((step) =>
          /\/run-automation-core(?:@[^/]+)?$/u.test(String(step.uses ?? "")),
        )
        .map((step) => [`${name}:${step.id ?? step.name}`, step.with ?? {}]),
    );
  assert.deepEqual(
    steps.filter(
      ([, inputs]) =>
        ![...gatedCommands, ...otherCommands].includes(inputs.command),
    ),
    [],
  );
  const gated = steps.filter(
    ([where, inputs]) =>
      gatedCommands.includes(inputs.command) &&
      !callerConfigSteps.includes(where),
  );
  assert.deepEqual(
    steps
      .filter(([where]) => callerConfigSteps.includes(where))
      .map(([, inputs]) => inputs.command),
    ["resolve-config"],
  );
  assert.equal(
    workflows.find(([name]) => name === "run-agent-stage.yml")[1].jobs[
      "resolve-stage"
    ].outputs["adapter-command"],
    `\${{ steps.opts.outputs.trusted-prompts-only != 'true' && steps.config.outputs.adapter-command || '' }}`,
  );
  assert.ok(gated.length > 0);
  const gatedExpressionText = `\${{ steps.opts.outputs.trusted-prompts-only == 'true' && 'false' || 'true' }}`;
  assert.deepEqual(
    gated.filter(
      ([, inputs]) =>
        inputs["allow-workspace-override"] !== gatedExpressionText,
    ),
    [],
  );
  const gatedBatches = gated.filter(([, inputs]) => inputs.command === "batch");
  assert.deepEqual(
    gatedBatches
      .filter(
        ([, inputs]) =>
          "payload-file" in inputs ||
          typeof inputs["payload-json"] !== "string",
      )
      .map(([where]) => where),
    [],
  );
  const unsafeBatchEntries = gatedBatches.flatMap(([where, inputs]) => {
    const payload = JSON.parse(inputs["payload-json"]);
    const entries = Array.isArray(payload) ? payload : payload.steps;
    assert.ok(Array.isArray(entries), `${where} batch payload has no steps`);
    return entries
      .filter(
        (entry) =>
          Object.keys(entry).some(
            (key) => !["id", "command", "stage"].includes(key),
          ) ||
          entry.command === "batch" ||
          ![...gatedCommands, ...otherCommands].includes(entry.command),
      )
      .map((entry) => [where, entry.id]);
  });
  assert.deepEqual(unsafeBatchEntries, []);
});

test("agent calls take adapter-command only from caller inputs or a job output gated on the trusted-prompts-only value they forward", () => {
  const agentCall =
    /\/_(?:execute-agent|partitioned-agent-stage)\.yml(?:@[^/]+)?$/u;
  const neededOutput = /^\$\{\{ needs\.([\w-]+)\.outputs\.([\w-]+) \}\}$/u;
  const gatedOutput =
    /^\$\{\{ (?:!inputs\.trusted-prompts-only|steps\.opts\.outputs\.trusted-prompts-only != 'true') && [^|]+ \|\| '' \}\}$/u;
  const resolvedOptionOutput =
    /^\$\{\{ steps\.opts\.outputs\.adapter-command \}\}$/u;
  const forwardedFlags = new Set([
    `\${{ inputs.trusted-prompts-only }}`,
    `\${{ needs.resolve-stage.outputs.trusted-prompts-only == 'true' }}`,
    `\${{ needs.resolve-options.outputs.trusted-prompts-only == 'true' }}`,
  ]);
  const calls = workflows.flatMap(([name, wf]) =>
    Object.entries(wf.jobs ?? {})
      .filter(([, job]) => agentCall.test(String(job.uses ?? "")))
      .map(([jobName, job]) => [name, wf, jobName, job.with ?? {}]),
  );
  assert.ok(calls.length > 0);
  const accepted = (wf, inputs) => {
    const value = inputs["adapter-command"];
    if (value === undefined || value === `\${{ inputs.adapter-command }}`) {
      return true;
    }
    const [, jobName, outputName] = neededOutput.exec(String(value)) ?? [];
    const output = wf.jobs?.[jobName]?.outputs?.[outputName];
    return (
      (gatedOutput.test(String(output)) ||
        resolvedOptionOutput.test(String(output))) &&
      forwardedFlags.has(inputs["trusted-prompts-only"])
    );
  };
  assert.deepEqual(
    calls
      .filter(([, wf, , inputs]) => !accepted(wf, inputs))
      .map(([name, , jobName]) => `${name}:${jobName}`),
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
    `\${{ steps.opts.outputs.plugin-dirs }}`,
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
    const expectedExpr =
      inputName === "trusted-prompts-only"
        ? `\${{ needs.resolve-stage.outputs.${inputName} == 'true' }}`
        : `\${{ needs.resolve-stage.outputs.${inputName} }}`;
    assert.equal(stageWf.jobs["run-stage"].with[inputName], expectedExpr);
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
      const expectedExpr =
        inputName === "trusted-prompts-only"
          ? `\${{ needs.resolve-options.outputs.${inputName} == 'true' }}`
          : `\${{ needs.resolve-options.outputs.${inputName} }}`;
      assert.equal(partWf.jobs[jobName].with[inputName], expectedExpr);
    }
    assert.equal(
      partWf.jobs[jobName].with["max-turns"],
      `\${{ matrix.partition.max_turns || needs.resolve-options.outputs.max-turns }}`,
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
    /contains\(',api-key,subscription,primary,', format\(',\{0\},', steps\.opts\.outputs\.credential-kind\)\) && \(secrets\.CLAUDE_API_KEY != '' \|\| secrets\.CLAUDE_CODE_OAUTH_TOKEN != ''\)/u,
  );
  assert.equal(
    readers[1][1],
    `\${{ steps.opts.outputs.credential-kind == 'api-key' && secrets.CLAUDE_API_KEY || '' }}`,
  );
});
