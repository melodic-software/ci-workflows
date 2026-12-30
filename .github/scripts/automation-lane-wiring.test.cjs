"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { evaluate } = require("./actions-expression.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { STANDARDS_DIR } = require("./trusted-list-fixture.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");
const { resolveWorkflowOptions } = require("../actions/resolve-workflow-options/resolve.ts");

const jobsOf = (file) =>
  parseWorkflow(fs.readFileSync(path.join(__dirname, "../workflows", file), "utf8")).jobs;
const text = (value) => (value === null || value === undefined ? "" : String(value));
const keepBackslashes = (expression) => expression.replaceAll("\\", "\\\\");
const render = (template, contexts) =>
  String(template).replace(/\$\{\{(?:'[^']*'|[^'])*?\}\}/gu, (expression) =>
    text(evaluate(keepBackslashes(expression), contexts)),
  );
const outputsOf = (job, contexts) =>
  Object.fromEntries(
    Object.entries(job.outputs).map(([name, value]) => [name, render(value, contexts)]),
  );
const stepOf = (job, name) => job.steps.find((step) => step.name === name);

const LANES = [
  ["scan-architecture.yml", "resolve-scan-context", "run-scan"],
  ["simplify-code.yml", "select-simplify-targets", "simplify-code"],
  ["tidy-code.yml", "select-tidy-targets", "tidy-code"],
  ["triage-work-item.yml", "resolve-config", "triage-work-item"],
  ["unblock-pull-request.yml", "resolve-unblock", "unblock-pr"],
];

const stageFlags = ([file, source, agent], contexts) => {
  const jobs = jobsOf(file);
  const outputs = outputsOf(jobs[source], { inputs: {}, ...contexts });
  return render(jobs[agent].with["stage-flags"], {
    needs: { [source]: { outputs } },
  });
};

test("each lane passes its resolver's metered flag and provider to the agent stage", () => {
  assert.deepEqual(
    LANES.map((lane) => stageFlags(lane, { vars: {}, steps: {} })),
    LANES.map(() => "primary=true;metered=false;partitions=1;provider=claude"),
  );
  const configured = {
    vars: { METERED_API_KEYS_ENABLED: "true" },
    steps: { config: { outputs: { provider: "openai" } } },
  };
  assert.deepEqual(
    LANES.map((lane) => stageFlags(lane, configured)),
    LANES.map(() => "primary=true;metered=true;partitions=1;provider=openai"),
  );
});

test("the architecture scan agent gets read-only tools, its own prompt and schema, and no patch export", () => {
  const scan = jobsOf("scan-architecture.yml")["run-scan"].with;
  const stage = jobsOf("_partitioned-agent-stage.yml");
  const [resolve] = jobsOf("_execute-agent.yml")["run-agent"].steps;
  const matrix = '{"partition":[{"id":"01"},{"id":"02"}]}';
  const contexts = {
    github: { sha: "abc123" },
    needs: {
      "resolve-scan-context": {
        outputs: { partition: matrix, "partition-count": "2", effort: "high" },
      },
    },
  };
  assert.equal(render(scan["partition-matrix"], contexts), matrix);
  assert.match(render(scan["stage-flags"], contexts), /;partitions=2;/u);

  const inputs = { "options-json": render(scan["options-json"], contexts) };
  const capability = "packages/automation-core/src/capabilities/architecture-scanning";
  const expected = {
    "allowed-tools": "Read\nGrep\nGlob",
    "disallowed-tools": "Bash\nEdit\nWrite\nWebFetch\nWebSearch",
    "prompt-file": `${capability}/architecture-scan.md`,
    "json-schema-file": `${capability}/architecture-scan.schema.json`,
    "export-patch": "false",
    "checkout-ref": "abc123",
    effort: "high",
  };
  const effective = ["run-primary", "run-fallback"].map((leg) => {
    const options = render(
      stage[leg].with["options-json"].replace(/matrix\.partition\.\w+/gu, "''"),
      { inputs },
    );
    const resolved = resolveWorkflowOptions({
      optionsJson: options,
      defaultsJson: resolve.with["defaults-json"],
    });
    return Object.fromEntries(Object.keys(expected).map((key) => [key, resolved[key]]));
  });
  assert.deepEqual(effective, [expected, expected]);
});

const PUBLISHERS = [
  [
    "simplify-code.yml",
    "select-simplify-targets",
    "push-simplification",
    "publish-simplification",
    "simplify-should-run",
  ],
  ["tidy-code.yml", "select-tidy-targets", "push-tidying", "publish-tidying", "tidy-should-run"],
];

test("the pull-request token is minted only with a full broker and no kill switch", () => {
  const cases = [
    ["https://broker.example", "lanes", "", true],
    ["https://broker.example", "lanes", "skipped-kill-switch", false],
    ["", "lanes", "", false],
    ["https://broker.example", "", "", false],
  ];
  const mints = ([file, source, push, publish, shouldRun]) => {
    const jobs = jobsOf(file);
    const mint = stepOf(jobs[publish], "Mint OIDC pull-request token");
    return cases.map(([url, audience, skipStatus]) => {
      const steps = {
        plan: { outputs: { [shouldRun]: "true" } },
        opts: { outputs: { "broker-url": url, "broker-audience": audience } },
      };
      const outputs = outputsOf(jobs[source], { inputs: {}, vars: {}, steps });
      const needs = {
        [source]: { outputs },
        [push]: { outputs: { "skip-status": skipStatus } },
      };
      return evaluate(mint.if, { needs });
    });
  };
  assert.deepEqual(
    PUBLISHERS.map(mints),
    PUBLISHERS.map(() => cases.map(([, , , expected]) => expected)),
  );
});

test("the triage plan decides which jobs run, and a manual dispatch overrides a hold", async () => {
  const { planWorkTriage } = await import("./automation-work-triage-ops.mjs");
  const jobs = jobsOf("triage-work-item.yml");
  const step = stepOf(jobs["resolve-config"], "Plan triage jobs");
  const started = ({ eventName = "issues", enabled = "true", dedup, preclassify, admission }) => {
    const contexts = {
      github: { event_name: eventName },
      inputs: { "issue-number": "7" },
      steps: {
        admission: { outputs: admission ?? {} },
        config: { outputs: { "stage-enabled": enabled } },
        dedup: { outputs: dedup ?? {} },
        preclassify: { outputs: preclassify ?? {} },
      },
    };
    const env = Object.fromEntries(
      Object.entries(step.env).map(([key, value]) => [key, render(value, contexts)]),
    );
    const plan = {};
    planWorkTriage({
      core: { notice() {}, setOutput: (name, value) => Object.assign(plan, { [name]: value }) },
      env,
    });
    const outputs = outputsOf(jobs["resolve-config"], {
      ...contexts,
      vars: {},
      steps: { ...contexts.steps, plan: { outputs: plan } },
    });
    const needs = { "resolve-config": { outputs } };
    return ["triage-work-item", "apply-triage"].map((name) =>
      evaluate(jobs[name].if.replace("always() && !cancelled()", "true"), { needs }),
    );
  };
  const held = { "triage-held": "true" };
  assert.deepEqual(started({}), [true, true]);
  assert.deepEqual(started({ admission: held }), [false, false]);
  assert.deepEqual(started({ admission: held, eventName: "workflow_dispatch" }), [true, true]);
  assert.deepEqual(started({ enabled: "false" }), [false, false]);
  assert.deepEqual(started({ dedup: { "already-triaged": "true" } }), [false, false]);
  assert.deepEqual(started({ admission: { "scope-excluded": "true" } }), [false, true]);
  assert.deepEqual(started({ preclassify: { "deterministic-feature": "true" } }), [false, true]);
});

test("triage leaves skipped reasons empty and acts only on what the apply step produced", () => {
  const jobs = jobsOf("triage-work-item.yml");
  const outputs = outputsOf(jobs["resolve-config"], {
    inputs: {},
    vars: {},
    steps: {},
  });
  assert.deepEqual(
    [
      "preclassify-reason",
      "trusted-actor-reason",
      "scope-exclusion-reason",
      "triage-admission-reason",
    ].map((name) => outputs[name]),
    ["", "", "", ""],
  );

  const runs = (name, steps) => evaluate(stepOf(jobs["apply-triage"], name).if, { steps });
  const killed = {
    mint: { outputs: { "skip-status": "skipped-kill-switch" } },
    handoff: { outputs: { "handoff-artifact-name": "" } },
  };
  const applied = {
    mint: { outputs: { "skip-status": "" } },
    apply: {
      outputs: {
        "should-comment": "true",
        "investigation-chain-allowed": "true",
      },
    },
    handoff: { outputs: { "handoff-artifact-name": "handoff-1" } },
  };
  const names = [
    "Post or update sticky triage comment",
    "Upload triage investigation handoff artifact",
  ];
  assert.equal(runs("Apply triage labels and prepare payloads", killed), false);
  assert.deepEqual(
    names.map((name) => [runs(name, killed), runs(name, applied)]),
    [
      [false, true],
      [false, true],
    ],
  );
});

test("the unblock context artifact keeps its name", async () => {
  const { stageWorkflowPayload } = await import("./stage-workflow-payload.mjs");
  const { env } = stepOf(
    jobsOf("unblock-pull-request.yml")["resolve-unblock"],
    "Stage unblock remediation context",
  );
  const root = makeTemporaryDirectory("unblock-wiring-");
  const payload = path.join(root, "payload.json");
  const output = path.join(root, "output");
  fs.writeFileSync(payload, "{}");
  stageWorkflowPayload("unblock-stage-context", {
    ...env,
    STANDARDS_DIR,
    EVAL_PAYLOAD_FILE: payload,
    CONTEXT_DIR: path.join(root, "context"),
    PR_NUMBER: "7",
    RUN_ATTEMPT: "2",
    GITHUB_OUTPUT: output,
  });
  assert.equal(fs.readFileSync(output, "utf8"), "artifact-name=automation-unblock-context-7-2\n");
});

test("verify-trigger passes its schedule switch to the gate as true or false", () => {
  const gate = stepOf(jobsOf("verify-trigger.yml")["verify-trigger"], "Check trusted trigger");
  assert.deepEqual(
    [true, false].map((allow) =>
      render(gate.with["allow-schedule"], {
        inputs: { "allow-schedule": allow },
      }),
    ),
    ["true", "false"],
  );
});

const SKIPPED_MINT = { outputs: { "skip-status": "skipped-kill-switch" } };
const MINTED = { outputs: { "skip-status": "" } };

test("architecture proposals are published unless the mint step reports the kill switch", () => {
  const { if: condition } = stepOf(
    jobsOf("scan-architecture.yml")["publish-proposals"],
    "Publish deduplicated tier-2 architecture proposals",
  );
  assert.deepEqual(
    [SKIPPED_MINT, MINTED, {}].map((mint) => evaluate(condition, { steps: { mint } })),
    [false, true, true],
  );
});

test("a triage run the kill switch stops renders no summary and reports the task as skipped", () => {
  const job = jobsOf("triage-work-item.yml")["apply-triage"];
  const summary = stepOf(job, "Write triage step summary");
  const telemetry = stepOf(job, "Publish triage trace telemetry");
  const applied = (value) => ({ outputs: { "triage-applied": value } });
  const outcomes = [
    { mint: SKIPPED_MINT },
    { mint: MINTED, apply: applied("true") },
    { mint: MINTED, apply: applied("false") },
    { mint: {} },
  ].map((steps) => [
    evaluate(summary.if.replace("!cancelled()", "true"), { steps }),
    JSON.parse(render(telemetry.with["options-json"], { steps, needs: {}, github: {} }))[
      "task-result"
    ],
  ]);
  assert.deepEqual(outcomes, [
    [false, "skipped"],
    [true, "success"],
    [true, "failure"],
    [true, "failure"],
  ]);
});
