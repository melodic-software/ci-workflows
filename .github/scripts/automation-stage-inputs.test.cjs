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
    const topInput = wf.on?.workflow_call?.inputs?.["trusted-prompts-only"];
    if (topInput !== undefined) return [[name, topInput.default]];
    for (const job of Object.values(wf.jobs ?? {})) {
      for (const step of job.steps ?? []) {
        if (step.uses !== "$/.github/actions/resolve-workflow-options")
          continue;
        const defaultsRaw = step.with?.["defaults-json"];
        if (typeof defaultsRaw !== "string") continue;
        const parsed = JSON.parse(defaultsRaw);
        if ("trusted-prompts-only" in parsed) {
          return [[name, parsed["trusted-prompts-only"]]];
        }
      }
    }
    return [];
  }),
);

test("workflows default trusted-prompts-only to true, and each call site passes true or forwards a declared option", () => {
  assert.ok("_execute-agent.yml" in trustedPromptInputs);
  assert.deepEqual(
    trustedPromptInputs,
    Object.fromEntries(
      Object.keys(trustedPromptInputs).map((name) => [name, true]),
    ),
  );

  const passes = workflows.flatMap(([name, wf]) =>
    Object.entries(wf.jobs ?? {})
      .filter(
        ([, job]) =>
          job.with &&
          ("trusted-prompts-only" in job.with ||
            String(job.with["options-json"] ?? "").includes(
              '"trusted-prompts-only":',
            )),
      )
      .map(([jobName, job]) => [
        name,
        jobName,
        "trusted-prompts-only" in job.with
          ? job.with["trusted-prompts-only"]
          : job.with["options-json"],
      ]),
  );
  assert.ok(passes.length > 0);
  const accepted = (name, value) => {
    if (Object.is(value, true)) return true;
    const text = String(value);
    if (/"trusted-prompts-only":true\b/u.test(text)) return true;
    return (
      name in trustedPromptInputs &&
      (text.includes("trusted-prompts-only") || text.includes('"ctx":'))
    );
  };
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
  const gatedInner = `steps.opts.outputs.trusted-prompts-only == 'true' && 'false' || 'true'`;
  const gatedExpressionText = `\${{ ${gatedInner} }}`;
  assert.deepEqual(
    gated.filter(([, inputs]) => {
      if (inputs["allow-workspace-override"] === gatedExpressionText) {
        return false;
      }
      const opts = String(inputs["options-json"] ?? "");
      return !(
        opts.includes('"allow-workspace-override":') &&
        opts.includes(`toJSON(${gatedInner})`)
      );
    }),
    [],
  );
  const gatedBatches = gated.filter(([, inputs]) => inputs.command === "batch");
  assert.deepEqual(
    gatedBatches
      .filter(([, inputs]) => {
        if ("payload-file" in inputs) return true;
        const inlinePayload =
          typeof inputs["payload-json"] === "string" ||
          String(inputs["options-json"] ?? "").includes('"payload-json":');
        return !inlinePayload;
      })
      .map(([where]) => where),
    [],
  );
  const unsafeBatchEntries = gatedBatches.flatMap(([where, inputs]) => {
    let rawPayload = inputs["payload-json"];
    if (typeof rawPayload !== "string") {
      const m = /"payload-json":"((?:\\.|[^"\\])*)"/u.exec(
        String(inputs["options-json"] ?? ""),
      );
      assert.ok(m, `${where} batch step has no payload-json in options-json`);
      rawPayload = JSON.parse(`"${m[1]}"`)
        .replaceAll("{{", "{")
        .replaceAll("}}", "}");
    }
    const payload = JSON.parse(rawPayload);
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
  const stageOpts = stageWf.jobs["resolve-stage"].steps.find(
    (s) => s.uses === "$/.github/actions/resolve-workflow-options",
  );
  const stageDefaults = JSON.parse(stageOpts.with["defaults-json"]);
  for (const inputName of [
    "allowed-tools",
    "disallowed-tools",
    "permission-mode",
    "sandbox",
    "timeout-minutes",
    "cli-version",
    "trusted-prompts-only",
  ]) {
    assert.ok(
      inputName in stageDefaults,
      `run-agent-stage.yml resolve-workflow-options defaults missing ${inputName}`,
    );
  }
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
      stageWf.jobs["resolve-stage"].outputs[inputName],
      `run-agent-stage.yml resolve-stage missing output ${inputName}`,
    );
  }
  assert.match(
    String(stageWf.jobs["run-stage"].with["options-json"] ?? ""),
    /"ctx":\{0\}[\s\S]*?toJSON\(needs\.resolve-stage\.outputs\)/u,
  );

  const partWf = parseWorkflow(
    fs.readFileSync(
      path.join(__dirname, "../workflows/_partitioned-agent-stage.yml"),
      "utf8",
    ),
  );
  assert.match(partWf.on.workflow_call.inputs.role.description, /`evals`/u);
  assert.equal(
    partWf.jobs["resolve-options"],
    undefined,
    "_partitioned-agent-stage.yml must not boot a resolve-options VM hop",
  );
  assert.match(
    String(partWf.jobs["select-fallback-partitions"].if ?? ""),
    /!contains\(format\(';\{0\};', inputs\.stage-flags\), ';partitions=1;'\)/u,
    "select-fallback-partitions must be bypassed on single-partition happy paths",
  );
  assert.match(
    String(partWf.jobs["select-fallback-partitions"].if ?? ""),
    /needs\.run-primary\.result != 'success'/u,
    "select-fallback-partitions must evaluate single-partition non-success fallback",
  );
  assert.equal(
    String(partWf.jobs["run-fallback"].if ?? "").trim(),
    `\${{ !cancelled() && needs.select-fallback-partitions.outputs.run == 'true' }}`,
    "run-fallback must gate cleanly on select-fallback-partitions.outputs.run",
  );
  for (const jobName of ["run-primary", "run-fallback"]) {
    const optsJson = String(partWf.jobs[jobName].with["options-json"] ?? "");
    assert.match(
      optsJson,
      /"defaults":\{\{"allowed-tools":"Read\\nGrep\\nGlob","disallowed-tools":"Bash\\nEdit\\nWrite\\nWebFetch\\nWebSearch","max-turns":"25","trusted-prompts-only":true\}\},"ctx":\{0\}[\s\S]*?inputs\.options-json \|\| '\{\}'/u,
      jobName,
    );
    assert.ok(optsJson.includes("matrix.partition.max_turns ||"), jobName);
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
