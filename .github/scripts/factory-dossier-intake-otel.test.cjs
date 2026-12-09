"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { runFactoryScriptStep } = require("./factory-script-test-helper.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.join(__dirname, "..", "..");
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;

function readWorkflow(name) {
  const file = path.join(REPO_ROOT, ".github", "workflows", name);
  const text = fs.readFileSync(file, "utf8");
  return { text, doc: parseWorkflow(text) };
}

function readAction(name) {
  const file = path.join(REPO_ROOT, ".github", "actions", name, "action.yml");
  const text = fs.readFileSync(file, "utf8");
  return { text, doc: parseWorkflow(text) };
}

function runGithubScript(script, { github, context, core, env }) {
  const prev = {};
  for (const [k, v] of Object.entries(env)) {
    prev[k] = process.env[k];
    process.env[k] = v;
  }
  const fn = new AsyncFunction("require", "github", "context", "core", script);
  return Promise.resolve(fn(require, github, context, core)).finally(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

function readOutcomeScript() {
  const { doc } = readAction("report-lane-outcome");
  const step = doc.runs?.steps?.find((s) => s.id === "outcome");
  assert.ok(step?.with?.script, "report-lane-outcome must carry a script");
  return step.with.script;
}

test("factory-dossier.yml posts and updates a sanitized sticky summary comment right after commit push", async () => {
  const { text, doc } = readWorkflow("factory-dossier.yml");
  assert.doesNotMatch(
    text,
    /\u2014/u,
    "factory-dossier.yml must contain zero em-dashes",
  );
  assert.ok(
    text.split("\n").length <= 1000,
    "factory-dossier.yml must stay within 1000 lines",
  );

  const steps = doc.jobs["publish-dossier"].steps;
  const pushIndex = steps.findIndex((s) => s.id === "push");
  const renderIndex = steps.findIndex(
    (s) =>
      s.uses === "$/.github/actions/run-factory-core" &&
      s.with?.command === "render-dossier-comment",
  );
  const commentIndex = steps.findIndex((s) => s.id === "comment");
  assert.notEqual(pushIndex, -1, "publish-dossier must define push step");
  assert.ok(
    renderIndex > pushIndex && renderIndex < commentIndex,
    "render-dossier-comment step must run between push and sticky dossier comment",
  );
  const commentStep = steps[commentIndex];
  assert.equal(
    commentStep.if,
    `\${{ needs.resolve-config.outputs.run-prune != 'true' && steps.stage.outputs.events != '' }}`,
  );
  assert.equal(
    commentStep["continue-on-error"],
    true,
    "sticky dossier comment step must set continue-on-error: true so transient API errors cannot block event label emission",
  );
  assert.ok(commentStep.with?.script);

  const tmpDir = makeTemporaryDirectory("dossier-comment-");
  const longExplore = [
    "# Exploration",
    "Found root cause by @alice \u2014 check <!<!---- factory-intake-triage ---->>, </details >, </details\n>, and <img src=x>.",
    "A".repeat(1400),
  ].join("\n\n");
  const shortResearch =
    "Research notes from @bob \u2014 confirmed existing fix with <!-- marker -->.";
  fs.writeFileSync(path.join(tmpDir, "explore.md"), longExplore, "utf8");
  fs.writeFileSync(path.join(tmpDir, "research.md"), shortResearch, "utf8");
  const commentOutFile = path.join(tmpDir, "comment.md");
  const { executeCommand } = await import(
    path.join(REPO_ROOT, ".github", "actions", "run-factory-core", "cli.mjs")
  );
  executeCommand({
    command: "render-dossier-comment",
    workspaceDir: tmpDir,
    payload: {
      branch: "dossier/issue-42",
      owner: "acme",
      repo: "demo",
      commandLabel: "needs-prototype",
      events: ["explored", "researched"],
      pivot: true,
      stageDir: tmpDir,
      outputFile: commentOutFile,
    },
  });

  const created = [];
  const updated = [];
  const existingComments = [
    {
      id: 101,
      user: { login: "untrusted-user", type: "User" },
      body: "<!-- factory-dossier-summary --> spoofed",
    },
  ];

  await runFactoryScriptStep(commentStep, {
    github: {
      paginate: async () => existingComments,
      rest: {
        issues: {
          listComments: () => {},
          createComment: async (params) => created.push(params),
          updateComment: async (params) => updated.push(params),
        },
      },
    },
    context: { repo: { owner: "acme", repo: "demo" } },
    core: {},
    env: {
      ISSUE_NUMBER: "42",
      COMMENT_OUT: commentOutFile,
    },
  });

  assert.equal(
    created.length,
    1,
    "must ignore spoofed human comment and create a new bot comment",
  );
  assert.equal(updated.length, 0);
  const body = created[0].body;
  assert.equal(created[0].issue_number, 42);
  assert.ok(body.startsWith("<!-- factory-dossier-summary -->\n"));
  assert.match(body, /^### Factory Dossier: dossier\/issue-42$/mu);
  assert.ok(
    body.includes(
      "[dossier/explore.md](https://github.com/acme/demo/blob/dossier/issue-42/dossier/explore.md)",
    ),
  );
  assert.ok(
    body.includes(
      "[dossier/research.md](https://github.com/acme/demo/blob/dossier/issue-42/dossier/research.md)",
    ),
  );
  assert.ok(body.includes("`explored`, `researched`, `prototyped`"));
  assert.ok(body.includes("`true`"));
  assert.ok(body.includes("<details>\n<summary>Dossier preview</summary>"));
  assert.equal(
    body.includes("\u2014"),
    false,
    "comment body must contain zero em-dashes",
  );
  assert.equal(body.includes("@alice"), false, "mentions must be neutralized");
  assert.equal(body.includes("@bob"), false, "mentions must be neutralized");
  assert.ok(body.includes("@\u200balice"));
  assert.ok(body.includes("@\u200bbob"));
  assert.equal(
    body.includes("<!-- factory-intake-triage -->"),
    false,
    "nested comment reconstruction must be impossible",
  );
  assert.equal(body.includes("<!-- marker -->"), false);
  assert.equal(body.includes("</details >"), false);
  assert.equal(body.includes("</details\n>"), false);
  assert.equal(body.includes("<img src=x>"), false);
  assert.ok(body.includes("&lt;/details &gt;"));
  assert.ok(body.includes("&lt;/details\n&gt;"));
  assert.ok(body.includes("&lt;img src=x&gt;"));

  const exploreSection = body
    .split("#### `dossier/explore.md`\n\n")[1]
    .split("\n\n#### `dossier/research.md`")[0];
  assert.equal(
    /[<>]/u.test(exploreSection),
    false,
    "explore excerpt must contain zero unescaped angle brackets",
  );
  assert.ok(
    exploreSection.length <= 1200,
    `explore excerpt must be <= 1200 chars (got ${exploreSection.length})`,
  );

  existingComments.push({
    id: 202,
    user: { login: "github-actions[bot]", type: "Bot" },
    body,
  });

  const commentOutFile2 = path.join(tmpDir, "comment2.md");
  executeCommand({
    command: "render-dossier-comment",
    workspaceDir: tmpDir,
    payload: {
      branch: "dossier/issue-42",
      owner: "acme",
      repo: "demo",
      commandLabel: "needs-exploration",
      events: ["explored"],
      pivot: false,
      stageDir: tmpDir,
      outputFile: commentOutFile2,
    },
  });

  await runFactoryScriptStep(commentStep, {
    github: {
      paginate: async () => existingComments,
      rest: {
        issues: {
          listComments: () => {},
          createComment: async (params) => created.push(params),
          updateComment: async (params) => updated.push(params),
        },
      },
    },
    context: { repo: { owner: "acme", repo: "demo" } },
    core: {},
    env: {
      ISSUE_NUMBER: "42",
      COMMENT_OUT: commentOutFile2,
    },
  });

  assert.equal(created.length, 1);
  assert.equal(
    updated.length,
    1,
    "must update existing trusted bot sticky comment",
  );
  assert.equal(updated[0].comment_id, 202);
  assert.ok(updated[0].body.includes("`false`"));

  await runFactoryScriptStep(commentStep, {
    github: {
      paginate: async () => existingComments,
      rest: {
        issues: {
          listComments: () => {},
          createComment: async (params) => created.push(params),
          updateComment: async () => {
            throw Object.assign(new Error("Not Found"), { status: 404 });
          },
        },
      },
    },
    context: { repo: { owner: "acme", repo: "demo" } },
    core: {},
    env: {
      ISSUE_NUMBER: "42",
      COMMENT_OUT: commentOutFile2,
    },
  });

  assert.equal(
    created.length,
    2,
    "must fall back to createComment when updateComment returns 404",
  );
});

test("factory-intake.yml exposes dossier-command output for 0, 1, and multiple matched dossier labels", async () => {
  const { text, doc } = readWorkflow("factory-intake.yml");
  assert.doesNotMatch(
    text,
    /\u2014/u,
    "factory-intake.yml must contain zero em-dashes",
  );
  assert.equal(
    doc.on.workflow_call.outputs["dossier-command"]?.value,
    `\${{ jobs.apply-triage.outputs.dossier-command }}`,
  );
  assert.equal(
    doc.on.workflow_call.outputs.traceparent?.value,
    `\${{ jobs.apply-triage.outputs.traceparent }}`,
  );
  assert.equal(
    doc.jobs["apply-triage"].outputs["dossier-command"],
    `\${{ steps.apply.outputs.dossier-command }}`,
  );

  const applyStep = doc.jobs["apply-triage"].steps.find(
    (s) => s.id === "apply",
  );
  assert.ok(applyStep?.with?.script);

  const tmpDir = makeTemporaryDirectory("intake-dossier-cmd-");
  const allRepoLabels = [
    "bug",
    "enhancement",
    "needs-human",
    "needs-exploration",
    "needs-research",
    "needs-prototype",
  ];

  async function runApply(
    triageLabels,
    allowedLabels,
    alreadyTriaged = "false",
  ) {
    const artifactName = "triage.json";
    fs.writeFileSync(
      path.join(tmpDir, artifactName),
      JSON.stringify({
        issue_type: "Bug",
        labels: triageLabels,
        needs_human: false,
        conwip_eligible: true,
        triage_summary: "Triaged issue.",
      }),
      "utf8",
    );
    const outputs = {};
    await runFactoryScriptStep(applyStep, {
      github: {
        paginate: async () => allRepoLabels.map((name) => ({ name })),
        rest: {
          issues: {
            listLabelsForRepo: () => {},
            addLabels: async () => {},
          },
        },
      },
      context: { repo: { owner: "acme", repo: "demo" } },
      core: {
        setOutput: (k, v) => {
          outputs[k] = String(v);
        },
      },
      env: {
        ISSUE_NUMBER: "77",
        ENABLED: "true",
        ALREADY_TRIAGED: alreadyTriaged,
        BODY_SHA256: "a".repeat(64),
        ALLOWED_LABELS: allowedLabels,
        ARTIFACT_NAME: artifactName,
        OUTPUT_DIR: tmpDir,
        COMMENT_PAYLOAD: path.join(tmpDir, "comment-payload.json"),
        COMMENT_OUT: path.join(tmpDir, "comment.md"),
        SUMMARY_PAYLOAD: path.join(tmpDir, "summary.json"),
      },
    });
    return outputs;
  }

  const allowAll = allRepoLabels.join(",");
  assert.equal((await runApply(["bug"], allowAll))["dossier-command"], "");
  assert.equal(
    (await runApply(["bug", "needs-exploration"], allowAll))["dossier-command"],
    "needs-exploration",
  );
  assert.equal(
    (await runApply(["needs-research"], allowAll))["dossier-command"],
    "needs-research",
  );
  assert.equal(
    (await runApply(["needs-prototype"], allowAll))["dossier-command"],
    "needs-prototype",
  );
  assert.equal(
    (await runApply(["needs-exploration", "needs-research"], allowAll))[
      "dossier-command"
    ],
    "all",
  );
  assert.equal(
    (await runApply(["needs-exploration"], "bug"))["dossier-command"],
    "",
    "unallowed dossier labels must not emit dossier-command",
  );
  assert.equal(
    (await runApply(["needs-exploration"], allowAll, "true"))[
      "dossier-command"
    ],
    "",
    "already-triaged issues must emit empty dossier-command",
  );
});

test("_agent-leg.yml defaults otel-receiver to true and forwards real token/cost/duration telemetry end-to-end", async () => {
  const { doc: agentLeg } = readWorkflow("_agent-leg.yml");
  assert.equal(
    agentLeg.on.workflow_call.inputs["otel-receiver"].default,
    "true",
  );

  const steps = agentLeg.jobs["run-agent-leg"].steps;
  const telemetryStep = steps.find((s) => s.id === "emit-telemetry");
  assert.ok(telemetryStep, "_agent-leg.yml must define emit-telemetry step");
  assert.equal(
    telemetryStep.with["duration-ms"],
    `\${{ steps.review-outcome.outputs.duration-ms }}`,
  );
  assert.equal(
    telemetryStep.with["input-tokens"],
    `\${{ steps.review-outcome.outputs.input-tokens }}`,
  );
  assert.equal(
    telemetryStep.with["output-tokens"],
    `\${{ steps.review-outcome.outputs.output-tokens }}`,
  );
  assert.equal(
    telemetryStep.with["cache-read-tokens"],
    `\${{ steps.review-outcome.outputs.cache-read-tokens }}`,
  );
  assert.equal(
    telemetryStep.with["cost-usd"],
    `\${{ steps.review-outcome.outputs.cost-usd }}`,
  );

  const { doc: outcomeAction } = readAction("report-lane-outcome");
  for (const outputName of [
    "duration-ms",
    "input-tokens",
    "output-tokens",
    "cache-read-tokens",
    "cost-usd",
  ]) {
    assert.ok(
      outcomeAction.outputs[outputName],
      `report-lane-outcome must declare output ${outputName}`,
    );
  }

  const { doc: publishAction } = readAction("publish-stage-telemetry");
  for (const inputName of [
    "duration-ms",
    "input-tokens",
    "output-tokens",
    "cache-read-tokens",
    "cost-usd",
  ]) {
    assert.ok(
      publishAction.inputs[inputName],
      `publish-stage-telemetry must declare optional input ${inputName}`,
    );
    assert.equal(publishAction.inputs[inputName].required, false);
  }

  const tmpDir = makeTemporaryDirectory("agent-leg-otel-e2e-");
  const executionFile = path.join(tmpDir, "execution.json");
  const logFile = path.join(tmpDir, "leg.jsonl");
  const secretNeedle = "sk-ant-never-leak-this-secret-value";
  fs.writeFileSync(
    executionFile,
    JSON.stringify([
      {
        type: "assistant",
        message: {
          content: [
            { type: "text", text: `Transcript containing ${secretNeedle}` },
          ],
        },
      },
      {
        type: "result",
        subtype: "success",
        is_error: false,
        num_turns: 5,
        duration_ms: 42350,
        total_cost_usd: 0.1842,
        usage: {
          input_tokens: 999,
          output_tokens: 111,
          cache_read_input_tokens: 222,
        },
        modelUsage: { "claude-sonnet-4-6": {} },
      },
    ]),
    "utf8",
  );
  fs.writeFileSync(
    logFile,
    `${JSON.stringify({
      usage: {
        input_tokens: 12000,
        output_tokens: 1850,
        cache_read_input_tokens: 95000,
        cache_creation_input_tokens: 300,
      },
    })}\n`,
    "utf8",
  );

  const actionDir = path.join(
    REPO_ROOT,
    ".github",
    "actions",
    "report-lane-outcome",
  );
  const outcomeScript = readOutcomeScript();

  const outputsWithLog = {};
  await runGithubScript(outcomeScript, {
    github: {},
    context: {},
    core: {
      setOutput: (k, v) => {
        outputsWithLog[k] = String(v);
      },
      notice: () => {},
      warning: () => {},
      error: () => {},
      setFailed: (msg) => {
        throw new Error(`unexpected setFailed: ${msg}`);
      },
    },
    env: {
      ACTION_PATH: actionDir,
      LANE_OUTCOME: "success",
      EXECUTION_FILE: executionFile,
      LOG_FILE: logFile,
      LANE_NAME: "dossier-explore",
      LANE_ID: "dossier-explore",
      CREDENTIAL: "CLAUDE_CODE_OAUTH_TOKEN",
      MAX_TURNS: "25",
    },
  });

  assert.equal(outputsWithLog.duration_ms, "42350");
  assert.equal(outputsWithLog.cost_usd, "0.1842");
  assert.equal(outputsWithLog.input_tokens, "12000");
  assert.equal(outputsWithLog.output_tokens, "1850");
  assert.equal(outputsWithLog.cache_read_tokens, "95000");

  const outputsWithoutLog = {};
  await runGithubScript(outcomeScript, {
    github: {},
    context: {},
    core: {
      setOutput: (k, v) => {
        outputsWithoutLog[k] = String(v);
      },
      notice: () => {},
      warning: () => {},
      error: () => {},
      setFailed: (msg) => {
        throw new Error(`unexpected setFailed: ${msg}`);
      },
    },
    env: {
      ACTION_PATH: actionDir,
      LANE_OUTCOME: "success",
      EXECUTION_FILE: executionFile,
      LOG_FILE: "",
      LANE_NAME: "dossier-explore",
      LANE_ID: "dossier-explore",
      CREDENTIAL: "CLAUDE_CODE_OAUTH_TOKEN",
      MAX_TURNS: "25",
    },
  });
  assert.equal(outputsWithoutLog.duration_ms, "42350");
  assert.equal(outputsWithoutLog.cost_usd, "0.1842");
  assert.equal(outputsWithoutLog.input_tokens, "999");
  assert.equal(outputsWithoutLog.output_tokens, "111");
  assert.equal(outputsWithoutLog.cache_read_tokens, "222");
  assert.equal(
    "usage" in JSON.parse(outputsWithoutLog.record),
    false,
    "annotation lane-outcome record must keep reading usage from log-file alone",
  );

  const partialLogFile = path.join(tmpDir, "leg-partial.jsonl");
  fs.writeFileSync(
    partialLogFile,
    `${JSON.stringify({
      usage: {
        input_tokens: 7777,
      },
    })}\n`,
    "utf8",
  );
  const outputsWithPartialLog = {};
  await runGithubScript(outcomeScript, {
    github: {},
    context: {},
    core: {
      setOutput: (k, v) => {
        outputsWithPartialLog[k] = String(v);
      },
      notice: () => {},
      warning: () => {},
      error: () => {},
      setFailed: (msg) => {
        throw new Error(`unexpected setFailed: ${msg}`);
      },
    },
    env: {
      ACTION_PATH: actionDir,
      LANE_OUTCOME: "success",
      EXECUTION_FILE: executionFile,
      LOG_FILE: partialLogFile,
      LANE_NAME: "dossier-explore",
      LANE_ID: "dossier-explore",
      CREDENTIAL: "CLAUDE_CODE_OAUTH_TOKEN",
      MAX_TURNS: "25",
    },
  });
  assert.equal(outputsWithPartialLog.input_tokens, "7777");
  assert.equal(outputsWithPartialLog.output_tokens, "111");
  assert.equal(outputsWithPartialLog.cache_read_tokens, "222");

  const { buildTelemetryPayload } = await import(
    path.join(
      REPO_ROOT,
      ".github",
      "actions",
      "publish-stage-telemetry",
      "stage-payload.mjs",
    )
  );
  const { executeCommandAsync } = await import(
    path.join(REPO_ROOT, ".github", "actions", "run-factory-core", "cli.mjs")
  );
  const { computeKpiRollup } = await import(
    path.join(REPO_ROOT, "packages", "factory-core", "src", "index.mjs")
  );

  const otelFile = path.join(tmpDir, "telemetry.jsonl");
  const payloadFile = path.join(tmpDir, "payload.json");
  const stagedPayload = buildTelemetryPayload({
    PIPELINE_NAME: "agent-leg",
    TASK_NAME: "dossier-explore",
    STAGE: "agent-leg",
    LANE: "dossier-explore",
    TASK_RESULT: "success",
    FAILURE_CLASS: "",
    PARENT_TRACEPARENT: `00-${"a".repeat(32)}-${"b".repeat(16)}-01`,
    RUN_ID: "98765",
    RUN_ATTEMPT: "1",
    JOB_ID: "run-agent-leg",
    CREDENTIAL: "CLAUDE_CODE_OAUTH_TOKEN",
    MODELS: "claude-sonnet-4-6",
    TURNS: "5",
    MAX_TURNS: "25",
    DURATION_MS: outputsWithLog.duration_ms,
    INPUT_TOKENS: outputsWithLog.input_tokens,
    OUTPUT_TOKENS: outputsWithLog.output_tokens,
    CACHE_READ_TOKENS: outputsWithLog.cache_read_tokens,
    COST_USD: outputsWithLog.cost_usd,
    OTEL_FILE: otelFile,
  });
  fs.writeFileSync(payloadFile, JSON.stringify(stagedPayload), "utf8");

  await executeCommandAsync({
    command: "emit-telemetry",
    workspaceDir: tmpDir,
    payloadFile,
  });

  const rawJsonl = fs.readFileSync(otelFile, "utf8");
  assert.equal(
    rawJsonl.includes(secretNeedle),
    false,
    "telemetry artifact must never contain transcript text or secrets",
  );

  const records = rawJsonl
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(
    records.length,
    2,
    "must write one OTLP span and one lane-outcome record",
  );

  const span = records[0].resourceSpans[0].scopeSpans[0].spans[0];
  const spanAttrs = Object.fromEntries(
    span.attributes.map((a) => [
      a.key,
      a.value.intValue ??
        a.value.doubleValue ??
        a.value.stringValue ??
        a.value.boolValue,
    ]),
  );
  assert.equal(spanAttrs["gen_ai.usage.input_tokens"], "12000");
  assert.equal(spanAttrs["gen_ai.usage.output_tokens"], "1850");
  assert.equal(spanAttrs["gen_ai.usage.cache_read.input_tokens"], "95000");
  assert.equal(
    BigInt(span.endTimeUnixNano) - BigInt(span.startTimeUnixNano),
    42350000000n,
  );

  const laneOutcome = records[1];
  assert.equal(laneOutcome.kind, "lane-outcome");
  assert.equal(laneOutcome.durationMs, 42350);
  assert.equal(laneOutcome.costUsd, 0.1842);
  assert.deepEqual(laneOutcome.usage, {
    input: 12000,
    output: 1850,
    cacheRead: 95000,
  });

  const rollup = computeKpiRollup([laneOutcome]);
  assert.equal(rollup.tokenUsage.totalInputTokens, 12000);
  assert.equal(rollup.tokenUsage.totalOutputTokens, 1850);
  assert.equal(rollup.tokenUsage.totalCacheReadTokens, 95000);
  assert.equal(rollup.tokenUsage.peakLegTokens, 13850);
  assert.equal(rollup.tokenUsage.totalCostUsd, 0.1842);
  assert.equal(rollup.perfBudget.maxDurationMs, 42350);
});

test("factory-dossier.yml stages latest 30 issue comments with 4000-char truncation into .factory-context/context.json", async () => {
  const { doc } = readWorkflow("factory-dossier.yml");
  const stageStep = doc.jobs["resolve-config"].steps.find(
    (s) => s.id === "stage",
  );
  assert.ok(stageStep?.with?.script, "resolve-config must define stage step");

  const tmpDir = makeTemporaryDirectory("dossier-stage-comments-");
  const allComments = Array.from({ length: 45 }, (_, idx) => ({
    id: 5000 + idx,
    user: {
      login: idx % 5 === 0 ? "github-actions[bot]" : `contributor-${idx}`,
      type: idx % 5 === 0 ? "Bot" : "User",
    },
    created_at: `2026-12-05T10:${String(idx).padStart(2, "0")}:00Z`,
    body:
      idx === 44
        ? `${"Z".repeat(3984)}\u{1F680}${"Y".repeat(500)}`
        : `Progress note #${idx}`,
  }));

  const paginateCalls = [];
  const outputs = {};
  await runFactoryScriptStep(stageStep, {
    github: {
      paginate: async (fn, params) => {
        paginateCalls.push({ fn, params });
        return allComments;
      },
      rest: {
        issues: {
          get: async ({ issue_number }) => ({
            data: {
              number: issue_number,
              title: "Track post-filing progress",
              body: "Original issue description",
              labels: [{ name: "needs-exploration" }, "bug"],
            },
          }),
          listComments: () => {},
        },
      },
    },
    context: { repo: { owner: "acme", repo: "demo" } },
    core: {
      setOutput: (k, v) => {
        outputs[k] = String(v);
      },
    },
    env: {
      ISSUE_NUMBER: "21111",
      COMMAND_LABEL: "needs-exploration",
      DOSSIER_BRANCH: "dossier/issue-21111",
      RUN_ATTEMPT: "2",
      CONTEXT_DIR: tmpDir,
    },
  });

  assert.deepEqual(
    Object.keys(outputs),
    ["artifact-name"],
    "stage step must only emit artifact-name output to preserve untrusted data boundary",
  );
  assert.equal(outputs["artifact-name"], "factory-dossier-context-21111-2");
  assert.equal(paginateCalls.length, 1);
  assert.deepEqual(paginateCalls[0].params, {
    owner: "acme",
    repo: "demo",
    issue_number: 21111,
    per_page: 100,
  });

  const staged = JSON.parse(
    fs.readFileSync(path.join(tmpDir, "context.json"), "utf8"),
  );
  assert.equal(staged.kind, "dossier");
  assert.equal(staged.issue_number, 21111);
  assert.equal(staged.title, "Track post-filing progress");
  assert.deepEqual(staged.labels, ["needs-exploration", "bug"]);
  assert.equal(
    staged.comments.length,
    30,
    "must cap staged comments at latest 30",
  );
  assert.equal(
    staged.comments[0].id,
    5015,
    "must retain the latest 30 comments in chronological order",
  );
  assert.equal(staged.comments[29].id, 5044);
  assert.deepEqual(
    Object.keys(staged.comments[0]).sort(),
    ["author", "author_type", "body", "created_at", "id"],
    "each comment must carry exact expected schema keys",
  );
  assert.equal(staged.comments[0].author, "github-actions[bot]");
  assert.equal(staged.comments[0].author_type, "Bot");
  assert.equal(staged.comments[0].created_at, "2026-12-05T10:15:00Z");
  assert.equal(staged.comments[0].body, "Progress note #15");

  const truncated = staged.comments[29].body;
  assert.ok(
    truncated.length <= 4000,
    `truncated comment must be <= 4000 chars (got ${truncated.length})`,
  );
  assert.ok(
    truncated.endsWith("\n...[truncated]"),
    "oversized comment must end with clean truncation suffix",
  );
  assert.equal(
    truncated.isWellFormed(),
    true,
    "truncated UTF-16 string must not split a surrogate pair",
  );

  for (const name of ["dossier-explore", "dossier-research"]) {
    const dir = path.join(
      REPO_ROOT,
      "packages",
      "factory-core",
      "src",
      "slices",
      "dossier",
    );
    const prompt = fs.readFileSync(path.join(dir, `${name}.md`), "utf8");
    const manifest = JSON.parse(
      fs.readFileSync(path.join(dir, `${name}.manifest.json`), "utf8"),
    );
    assert.match(
      prompt,
      /comments/iu,
      `${name}.md must document staged issue comments in Inputs`,
    );
    assert.doesNotMatch(
      prompt,
      /\u2014/u,
      `${name}.md must have zero em-dashes`,
    );
    assert.ok(
      Buffer.byteLength(prompt, "utf8") <= manifest.maxBytes,
      `${name}.md must stay within manifest maxBytes (${manifest.maxBytes})`,
    );
  }
});
