"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { evaluate, evaluateTemplate } = require("./actions-expression.cjs");
const { ACTIONS_DIR, REPO_ROOT } = require("./github-module-graph.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const WORKFLOWS_DIR = path.join(REPO_ROOT, ".github", "workflows");
const readYaml = (file) => parseWorkflow(fs.readFileSync(file, "utf8"));

test("a clean primary review publishes the trusted Codex advisory without waiting for fallback", async () => {
  const { CODEX_BOT_USER_ID, CODEX_BOT_USER_LOGIN } = await import("#automation-core/code-hosting");
  const { collectOwnerReleaseEvidence } = await import("./collect-owner-release.mjs");
  const { handlePrReducePayload } = await import("./stage-pr-verdicts.mjs");
  const { executeCommandAsync } = await import("#actions/run-automation-core/cli.ts");
  const { publishPrVerdict } = await import("./automation-pr-review-ops.mjs");
  const dir = makeTemporaryDirectory("codex-advisory-");
  const sha = "a".repeat(40);
  const env = {
    PR_NUMBER: "7",
    HEAD_SHA: sha,
    CTX_RESULT: "success",
    RUN_CODE: "true",
    CODE_LEGS: "primary,success,,,false",
    SEC_SENSITIVE: "false",
    PARTITION_SUMMARY_JSON: JSON.stringify({
      coverage_mode: "full",
      unseen_files: [],
      partitions: [{ id: "01" }],
    }),
    OUTPUTS_DIR: dir,
    OWNER_RELEASE_FILE: path.join(dir, "release.json"),
    REDUCE_PAYLOAD: path.join(dir, "payload.json"),
    COMMENT_OUT: path.join(dir, "comment.md"),
    COMMENTS_FILE: path.join(dir, "comments.json"),
  };
  const primary = {
    head_sha: sha,
    partition_id: "p01",
    coverage_mode: "full",
    verdict: "pass",
    findings: [],
  };
  fs.writeFileSync(
    path.join(dir, "automation-structured-output-code-review-p01-primary-1.json"),
    JSON.stringify(primary),
  );
  const context = { repo: { owner: "org", repo: "repo" }, payload: {} };
  const posted = [];
  const comments = [];
  const events = [];
  const github = {
    rest: {
      pulls: {
        listReviews: async () => ({ data: [] }),
        get: async () => ({ data: { state: "open", assignees: [] } }),
      },
      issues: {
        listComments: async () => ({ data: comments }),
        listEvents: async () => ({ data: events }),
        createComment: async ({ body }) => posted.push(body),
      },
    },
  };
  async function render(extra = {}) {
    await collectOwnerReleaseEvidence({
      github,
      context,
      env: { ...env, OWNER_RELEASE_OUT: env.OWNER_RELEASE_FILE },
    });
    assert.match(handlePrReducePayload({ ...env, ...extra }), /needs-codex-fallback=false/u);
    const { outputs } = await executeCommandAsync({
      command: "reduce-pr-verdicts",
      workspaceDir: dir,
      payloadFile: env.REDUCE_PAYLOAD,
    });
    const reduced = JSON.parse(outputs["result-json"]);
    assert.equal(reduced.pipelineOutcome, "pass");
    await publishPrVerdict({
      github,
      context,
      env: { ...env, REDUCED_JSON: outputs["result-json"] },
      core: {
        warning: assert.fail,
        setFailed: assert.fail,
        info() {},
        setOutput() {},
        exportVariable() {},
      },
    });
    return fs.readFileSync(env.COMMENT_OUT, "utf8");
  }
  const ordinary = await render();
  assert.deepEqual(posted, []);
  for (const [open, status] of [
    [false, "clean"],
    [true, "unresolved"],
  ]) {
    const state = {
      code_review: { commit_sha: sha, status: "completed", has_unresolved_findings: open },
    };
    comments[0] = {
      id: 1,
      user: { id: CODEX_BOT_USER_ID, login: CODEX_BOT_USER_LOGIN, type: "Bot" },
      body: `<!-- codex-pull-request-review-summary -->\n<!-- codex-review-state:v1 ${JSON.stringify(state)} -->`,
    };
    const body = await render();
    assert.match(body, new RegExp(`codex_advisory_code=${status}\\b`, "u"));
    assert.match(body, new RegExp(`Codex advisory.*non-blocking.*${status}`, "iu"));
    assert.equal(posted.pop(), body);
  }
  const option = "codex-advisory-disabled";
  const resolver = readYaml(path.join(ACTIONS_DIR, "resolve-workflow-options/action.yml"));
  const workflow = readYaml(path.join(WORKFLOWS_DIR, "_resolve-pr-context.yml"));
  const action = readYaml(path.join(ACTIONS_DIR, "publish-pr-verdict/action.yml"));
  const disabled = evaluate(resolver.outputs[option].value, {
    steps: { resolve: { outputs: { [option]: "true" } } },
  });
  const outputs = {
    [option]: evaluate(workflow.jobs["resolve-pr-context"].outputs[option], {
      steps: { opts: { outputs: { [option]: disabled } } },
    }),
  };
  const ctxOption = evaluate(workflow.on.workflow_call.outputs[option].value, {
    jobs: { "resolve-pr-context": { outputs } },
  });
  const prepare = action.runs.steps.find(({ id }) => id === "prepare-reduce");
  const disable = evaluate(prepare.env.CODEX_ADVISORY_DISABLED, {
    steps: { opts: { outputs: { [option]: ctxOption } } },
  });
  assert.equal(disable, "true");
  assert.equal(await render({ CODEX_ADVISORY_DISABLED: disable }), ordinary);
  events.push({ event: "base_ref_changed", created_at: "2026-12-26T00:00:00Z" });
  assert.equal(await render(), ordinary);
  assert.deepEqual(posted, []);
});

const HARNESS_ORDER = ["codex", "gemini", "claude-code"];
const HARNESS_SETTINGS = { "claude-code": { workflowSizeGuideline: "small" } };
const WITHHELD = { "review-pull-request.yml": { "harness-settings": undefined } };

function resolveConfigOutput(job, key, value) {
  const review = job.uses === "$/.github/workflows/_resolve-pr-context.yml";
  const context = review && readYaml(path.join(WORKFLOWS_DIR, "_resolve-pr-context.yml"));
  const resolver = review ? context.jobs["resolve-pr-context"] : job;
  const step = resolver.steps?.find(
    (item) => item.with?.command === (review ? "batch" : "resolve-config"),
  );
  if (!step || !resolver.outputs[key]) return {};
  const steps = { [step.id]: { outputs: { [key]: JSON.stringify(value) } } };
  const outputs = { [key]: evaluate(resolver.outputs[key], { steps }) };
  if (!review) return outputs;
  const jobs = { "resolve-pr-context": { outputs } };
  return {
    [key]: evaluate(context.on.workflow_call.outputs[key].value, { jobs }),
    "stage-budgets-json": evaluate(resolver.outputs["stage-budgets-json"], { steps }),
  };
}

test("every partitioned stage forwards the harness order and, except reviews, the harness settings", async () => {
  const { resolveWorkflowOptions } = await import("#actions/resolve-workflow-options/resolve.ts");
  const expected = { "allowed-harnesses": HARNESS_ORDER, "harness-settings": HARNESS_SETTINGS };
  const callers = [];
  for (const file of fs.globSync("*.{yml,yaml}", { cwd: WORKFLOWS_DIR })) {
    const { jobs } = readYaml(path.join(WORKFLOWS_DIR, file));
    for (const [id, job] of Object.entries(jobs ?? {})) {
      if (!job.uses?.endsWith("/_partitioned-agent-stage.yml")) continue;
      callers.push(file);
      const needs = Object.fromEntries(
        [job.needs].flat().map((name) => {
          const outputs = Object.entries(expected).map(([key, value]) =>
            resolveConfigOutput(jobs[name], key, value),
          );
          return [name, { outputs: Object.assign({}, ...outputs) }];
        }),
      );
      const optionsJson = evaluate(job.with["options-json"].replaceAll("\\", "\\\\"), { needs });
      const resolved = resolveWorkflowOptions({ optionsJson });
      for (const [key, value] of Object.entries({ ...expected, ...WITHHELD[file] })) {
        assert.equal(resolved[key], JSON.stringify(value), `${file}#${id} ${key}`);
      }
    }
  }
  for (const file of ["ad-hoc-agent.yml", "review-pull-request.yml"]) {
    assert.ok(callers.includes(file), file);
  }
  for (const action of ["run-automation-core", "resolve-workflow-options"]) {
    const { outputs } = readYaml(path.join(WORKFLOWS_DIR, "../actions", action, "action.yml"));
    for (const key of Object.keys(expected)) {
      assert.match(outputs[key]?.value ?? "", new RegExp(`outputs\\.${key} `, "u"), action);
    }
  }
  const agentStage = readYaml(path.join(WORKFLOWS_DIR, "_execute-agent.yml"));
  const adapter = agentStage.jobs["run-agent"].steps.find(({ id }) => id === "adapter");
  const steps = { opts: { outputs: { "harness-settings": JSON.stringify(HARNESS_SETTINGS) } } };
  assert.equal(
    evaluate(adapter.env.AUTOMATION_INVOKE_HARNESS_SETTINGS, { steps }),
    JSON.stringify(HARNESS_SETTINGS),
  );
});

test("a Codex primary follows the ad-hoc caller's harness order and metering switch", async () => {
  const { selectPendingPartitionsPlan } = await import("./partitioned-leg-ops.mjs");
  const { jobs } = readYaml(path.join(WORKFLOWS_DIR, "ad-hoc-agent.yml"));
  const resolver = jobs["resolve-ad-hoc"];
  const caller = jobs["run-ad-hoc-agent"].with;
  const plan = (harnesses, metered) => {
    const vars = { METERED_API_KEYS_ENABLED: metered };
    const outputs = {
      ...resolveConfigOutput(resolver, "allowed-harnesses", harnesses),
      provider: "openai",
      harness: "codex",
      mode: "readonly",
      "use-metered-api-keys": String(evaluate(resolver.outputs["use-metered-api-keys"], { vars })),
    };
    const needs = { "resolve-ad-hoc": { outputs } };
    return selectPendingPartitionsPlan({
      stage: evaluate(caller.stage, { needs }),
      stageFlags: evaluateTemplate(caller["stage-flags"], { needs }),
      optionsJson: evaluate(caller["options-json"], { needs }),
      priorLeg: "primary",
      priorResult: "failure",
      partitionMatrixJson: '{"partition":[{"id":"01"}]}',
      env: { ...vars, HAS_GEMINI_KEY: "true" },
    });
  };
  assert.equal(plan(HARNESS_ORDER, "true").fallback.provider, "google");
  assert.equal(plan(["codex", "claude-code", "gemini"], "true").fallback.provider, "anthropic");
  assert.equal(plan(HARNESS_ORDER, "false").fallback.provider, "anthropic");
  assert.equal(plan(["codex", "gemini"], "false").run, false);
});

test("the partition selector passes the selected provider, matching model and credential through the action and workflow", async () => {
  const { selectPendingPartitions } = await import("./partitioned-leg-ops.mjs");
  const { resolveWorkflowOptions } = await import("#actions/resolve-workflow-options/resolve.ts");
  const { jobs } = readYaml(path.join(WORKFLOWS_DIR, "_partitioned-agent-stage.yml"));
  const agent = readYaml(path.join(WORKFLOWS_DIR, "_execute-agent.yml"));
  const action = readYaml(path.join(ACTIONS_DIR, "run-github-operation/action.yml"));
  const select = jobs["select-fallback-partitions"];
  const plan = select.steps.find(({ id }) => id === "plan");
  const leg = jobs["run-fallback"];
  assert.doesNotMatch(JSON.stringify(select), /secrets\./u);
  assert.doesNotMatch(leg.with["options-json"], /"provider":"[^"]+"/u);
  const inputs = {
    "stage-flags": "primary=true;metered=true;partitions=1;provider=claude",
    "options-json": JSON.stringify({
      ctx: {
        "allowed-harnesses": ["gemini", "claude-code"],
        "model-level": "strong",
        model: "opus",
      },
    }),
    "partition-matrix": '{"partition":[{"id":"01"}]}',
    stage: "ad-hoc",
  };
  const secrets = {
    GEMINI_API_KEY: "paid",
    FALLBACK_CLAUDE_CODE_OAUTH_TOKEN: "subscription",
    AGENT_CREDENTIAL: "byo",
  };
  const keyAvailable = (environment, credentials) => {
    const key = "has-gemini-key";
    const hasKey = evaluate(agent.jobs["run-agent"].outputs[key], {
      runner: { environment },
      secrets: credentials,
    });
    return evaluate(agent.on.workflow_call.outputs[key].value, {
      jobs: { "run-agent": { outputs: { [key]: hasKey } } },
    });
  };
  assert.equal(keyAvailable("self-hosted", secrets), false);
  assert.equal(keyAvailable("github-hosted", { GEMINI_API_KEY: "" }), false);
  const primary = {
    result: "failure",
    outputs: { provider: "anthropic", "has-gemini-key": keyAvailable("github-hosted", secrets) },
  };
  const needs = { "run-primary": primary };
  const map = (entries, ctx) =>
    Object.fromEntries(
      Object.entries(entries).map(([key, expr]) => [key, evaluateTemplate(expr, ctx)]),
    );
  const runSelector = (vars, overrides = {}) => {
    const env = { ...map(plan.env, { vars, inputs, needs, runner: {}, github: {} }), ...overrides };
    const outputs = {};
    selectPendingPartitions({
      env,
      core: {
        setOutput: (name, value) => {
          outputs[name] = value;
        },
      },
    });
    const exposed = Object.fromEntries(
      Object.keys(outputs).map((key) => [
        key,
        evaluate(action.outputs[key].value, { steps: { js: { outputs } } }),
      ]),
    );
    return map(select.outputs, { steps: { plan: { outputs: exposed } } });
  };
  for (const [metered, provider, kind, model] of [
    ["true", "google", "api-key", "pro"],
    ["false", "anthropic", "fallback", "opus"],
  ]) {
    const vars = { METERED_API_KEYS_ENABLED: metered };
    needs["select-fallback-partitions"] = { outputs: runSelector(vars) };
    assert.equal(evaluate(leg.if, { needs }), true);
    const expr = leg.with["options-json"]
      .replaceAll("\\", "\\\\")
      .replace(/matrix\.partition\.\w+/gu, "''");
    const options = resolveWorkflowOptions({ optionsJson: evaluate(expr, { needs, inputs }) });
    assert.deepEqual(
      [options.provider, options["credential-kind"], options.model],
      [provider, kind, model],
    );
    assert.equal(options["tool-profile"], metered === "true" ? "readonly-inspect" : "");
    const forwarded = map(leg.secrets, { needs, secrets, vars });
    assert.deepEqual(Object.values(forwarded).filter(Boolean), [
      metered === "true" ? "paid" : "subscription",
    ]);
  }
  const restricted = { METERED_API_KEYS_ENABLED: "true", ANTHROPIC_PROVIDER_DISABLED: "true" };
  const opts = JSON.parse(inputs["options-json"]);
  assert.equal(runSelector(restricted)["fallback-provider"], "google");
  for (const overrides of [
    { HAS_GEMINI_KEY: "false" },
    { GOOGLE_PROVIDER_DISABLED: "true" },
    { STAGE_FLAGS: inputs["stage-flags"].replace("metered=true", "metered=false") },
    { PRIOR_FAILURE_CLASS: "max-turns" },
    { STAGE_OPTIONS_JSON: JSON.stringify({ ...opts, "block-outside-reads": true }) },
    { STAGE_OPTIONS_JSON: JSON.stringify({ ...opts, "tool-profile": "readonly-verify" }) },
    { STAGE_OPTIONS_JSON: JSON.stringify({ ...opts, "tool-profile": "readonly-research" }) },
    { STAGE_OPTIONS_JSON: JSON.stringify({ ...opts, "tool-profile": "workspace-edit" }) },
  ]) {
    const skipped = runSelector(restricted, overrides);
    assert.equal(skipped.run, "false", JSON.stringify(overrides));
    for (const [key, value] of Object.entries(skipped)) {
      if (key.startsWith("fallback-")) assert.equal(value, "", key);
    }
  }
});

test("model levels follow the chosen harness, stage floor and explicit overrides", async () => {
  const { resolveStageModel } = await import(
    "#actions/run-automation-core/commands/config-resolution.ts"
  );
  const gemini = (capabilityTier, defaultLevel, model) =>
    resolveStageModel({
      enabled: true,
      harness: "gemini",
      overridden: false,
      defaultLevel,
      stageExec: { profile: { capabilityTier }, model },
      payload: {},
    });
  assert.equal(gemini("fast", "fast"), "flash-lite");
  assert.equal(gemini("balanced", "balanced"), "flash");
  assert.equal(gemini("fast", "frontier"), "pro");
  assert.equal(gemini("strong", "balanced", "explicit"), "explicit");
});

test("review provenance fingerprints the selected harness's model catalog", async () => {
  const { resolveJudgeProvenance } = await import(
    "#actions/run-automation-core/commands/adapter-payload.ts"
  );
  const catalogSha = (harness, model) =>
    resolveJudgeProvenance({ stage: "code-review", harness, model, promptPath: "" }).catalogSha;
  assert.equal(catalogSha("gemini", "pro"), catalogSha("gemini", "flash"));
  assert.notEqual(catalogSha("claude-code", "best"), catalogSha("gemini", "pro"));
});
