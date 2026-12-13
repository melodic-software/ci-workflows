"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const { runFactoryScriptStep } = require("./factory-script-test-helper.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.join(__dirname, "..", "..");

function readWorkflow(name) {
  const file = path.join(REPO_ROOT, ".github", "workflows", name);
  const text = fs.readFileSync(file, "utf8");
  return { text, doc: parseWorkflow(text) };
}

function runGithubScript(script, { github, getOctokit, context, core, env }) {
  const prev = {};
  for (const [k, v] of Object.entries(env)) {
    prev[k] = process.env[k];
    process.env[k] = v;
  }
  const fn = new Function(
    "require",
    "github",
    "getOctokit",
    "context",
    "core",
    `return (async () => {\n${script}\n})();`,
  );
  return Promise.resolve(
    fn(require, github, getOctokit || (() => github), context, core),
  ).finally(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

test("all five non-pr-pipeline factory workflows scope vars.CLAUDE_API_KEYS_DISABLED to adapter == 'claude'", () => {
  const evalExpr = (expr, { vars = {}, needs = {}, inputs = {} }) => {
    const inner = String(expr)
      .replace(/^\$\{\{\s*/u, "")
      .replace(/\s*\}\}$/u, "")
      .replace(/\bneeds\.([a-z0-9-]+)\.outputs\.([a-z0-9-]+)/gu, (_, j, o) =>
        JSON.stringify(needs[j]?.outputs?.[o] ?? ""),
      )
      .replace(/\binputs\.([a-z0-9-]+)/gu, (_, k) =>
        JSON.stringify(inputs[k] ?? ""),
      )
      .replace(/\bvars\.([A-Z0-9_]+)/gu, (_, k) =>
        JSON.stringify(vars[k] ?? ""),
      );
    return new Function("always", "cancelled", `return (${inner});`)(
      () => true,
      () => false,
    );
  };

  const { doc: threeLegDoc } = readWorkflow("_three-leg-stage.yml");
  const threeApi = threeLegDoc.jobs["run-api-key"];
  const threeSub = threeLegDoc.jobs["run-subscription"];
  assert.equal(threeApi.with?.["fallback-ready"], "next-leg");
  assert.equal(threeSub.with?.["credential-kind"], "subscription");
  assert.equal(
    threeSub.secrets?.CLAUDE_CODE_OAUTH_TOKEN,
    `\${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}`,
  );
  const makeThreeCtx = ({ disabled, adapter, handoff = "", reason = "" }) => ({
    vars: { CLAUDE_API_KEYS_DISABLED: disabled },
    inputs: { "has-primary-key": true, "skip-api-key": false, adapter },
    needs: {
      "run-api-key": { outputs: { handoff, "handoff-reason": reason } },
    },
  });
  const threeClaudeDisabled = makeThreeCtx({
    disabled: "true",
    adapter: "claude",
  });
  assert.equal(evalExpr(threeApi.if, threeClaudeDisabled), false);
  assert.equal(evalExpr(threeSub.if, threeClaudeDisabled), true);
  assert.equal(
    evalExpr(threeSub.with?.["fallback-reason"], threeClaudeDisabled),
    "api-keys-disabled",
  );
  for (const nonClaude of ["codex", "gemini", "custom-command"]) {
    const ctx = makeThreeCtx({ disabled: "true", adapter: nonClaude });
    assert.equal(evalExpr(threeApi.if, ctx), true);
    assert.equal(evalExpr(threeSub.if, ctx), false);
  }
  const threeHandoff = makeThreeCtx({
    disabled: "false",
    adapter: "claude",
    handoff: "true",
    reason: "credit-stop",
  });
  assert.equal(evalExpr(threeApi.if, threeHandoff), true);
  assert.equal(evalExpr(threeSub.if, threeHandoff), true);
  assert.equal(
    evalExpr(threeSub.with?.["fallback-reason"], threeHandoff),
    "credit-stop",
  );

  for (const [wfFile, prepJobId, stageJobId] of [
    ["factory-work.yml", "select-wip-slot", "resolve-issue"],
    ["factory-intake.yml", "resolve-config", "triage-issue"],
    ["factory-pr-pipeline-unblock.yml", "resolve-unblock", "unblock-pr"],
    ["factory-sweep.yml", "select-sweep-window", "simplify-batch"],
  ]) {
    const { doc } = readWorkflow(wfFile);
    assert.equal(
      doc.jobs[prepJobId].outputs?.adapter,
      `\${{ steps.config.outputs.adapter || 'claude' }}`,
      `${wfFile}:${prepJobId} must default adapter output to 'claude'`,
    );
    const stageJob = doc.jobs[stageJobId];
    assert.equal(stageJob.uses, "$/.github/workflows/_three-leg-stage.yml");
    assert.equal(
      stageJob.with?.adapter,
      `\${{ needs.${prepJobId}.outputs.adapter }}`,
    );
    assert.equal(
      stageJob.secrets?.CLAUDE_CODE_OAUTH_TOKEN,
      `\${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}`,
    );
  }

  const specs = [
    {
      workflowFile: "factory-dossier.yml",
      prepJobId: "resolve-config",
      prepFlag: "run-explore",
      prepActiveVal: "true",
      apiKeyJobId: "collect-exploration",
      subscriptionJobId: "collect-exploration-subscription",
    },
    {
      workflowFile: "factory-dossier.yml",
      prepJobId: "resolve-config",
      prepFlag: "run-research",
      prepActiveVal: "true",
      apiKeyJobId: "collect-research",
      subscriptionJobId: "collect-research-subscription",
    },
  ];

  for (const spec of specs) {
    const {
      workflowFile,
      prepJobId,
      prepFlag,
      prepActiveVal,
      apiKeyJobId,
      subscriptionJobId,
    } = spec;
    const { doc } = readWorkflow(workflowFile);
    const prepJob = doc.jobs[prepJobId];
    const apiJob = doc.jobs[apiKeyJobId];
    const subJob = doc.jobs[subscriptionJobId];
    assert.ok(prepJob, `${workflowFile} missing ${prepJobId}`);
    assert.ok(apiJob, `${workflowFile} missing ${apiKeyJobId}`);
    assert.ok(subJob, `${workflowFile} missing ${subscriptionJobId}`);
    assert.equal(
      prepJob.outputs?.adapter,
      `\${{ steps.config.outputs.adapter || 'claude' }}`,
      `${workflowFile}:${prepJobId} must default adapter output to 'claude'`,
    );
    assert.equal(
      apiJob.with?.["fallback-ready"],
      "next-leg",
      `${workflowFile}:${apiKeyJobId} must advertise fallback-ready: next-leg`,
    );
    assert.equal(subJob.with?.["credential-kind"], "subscription");
    assert.equal(
      subJob.secrets?.CLAUDE_CODE_OAUTH_TOKEN,
      `\${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}`,
    );

    const makeCtx = ({ disabled, adapter, handoff = "", reason = "" }) => ({
      vars: { CLAUDE_API_KEYS_DISABLED: disabled },
      needs: {
        [prepJobId]: { outputs: { [prepFlag]: prepActiveVal, adapter } },
        [apiKeyJobId]: { outputs: { handoff, "handoff-reason": reason } },
      },
    });

    const claudeDisabled = makeCtx({ disabled: "true", adapter: "claude" });
    assert.equal(
      evalExpr(apiJob.if, claudeDisabled),
      false,
      `${workflowFile}:${apiKeyJobId} must skip for adapter=claude when CLAUDE_API_KEYS_DISABLED=true`,
    );
    assert.equal(
      evalExpr(subJob.if, claudeDisabled),
      true,
      `${workflowFile}:${subscriptionJobId} must run for adapter=claude when CLAUDE_API_KEYS_DISABLED=true`,
    );
    assert.equal(
      evalExpr(subJob.with?.["fallback-reason"], claudeDisabled),
      "api-keys-disabled",
    );

    for (const nonClaude of ["codex", "gemini", "custom-command"]) {
      const nonClaudeDisabled = makeCtx({
        disabled: "true",
        adapter: nonClaude,
      });
      assert.equal(
        evalExpr(apiJob.if, nonClaudeDisabled),
        true,
        `${workflowFile}:${apiKeyJobId} must stay eligible for adapter=${nonClaude} when CLAUDE_API_KEYS_DISABLED=true`,
      );
      assert.equal(
        evalExpr(subJob.if, nonClaudeDisabled),
        false,
        `${workflowFile}:${subscriptionJobId} must not hijack adapter=${nonClaude} when CLAUDE_API_KEYS_DISABLED=true`,
      );
    }

    const claudeEnabledHandoff = makeCtx({
      disabled: "false",
      adapter: "claude",
      handoff: "true",
      reason: "credit-stop",
    });
    assert.equal(evalExpr(apiJob.if, claudeEnabledHandoff), true);
    assert.equal(evalExpr(subJob.if, claudeEnabledHandoff), true);
    assert.equal(
      evalExpr(subJob.with?.["fallback-reason"], claudeEnabledHandoff),
      "credit-stop",
    );
  }
});

test("factory-work.yml resolves PR template in select-wip-slot and normalizes publish-work dynamically", async () => {
  const { doc } = readWorkflow("factory-work.yml");
  const { executeCommand } = await import(
    path.join(REPO_ROOT, ".github", "actions", "run-factory-core", "cli.mjs")
  );
  const selectJob = doc.jobs["select-wip-slot"];
  assert.equal(
    selectJob.outputs?.["required-sections"],
    `\${{ steps.pr-template.outputs.required-sections || steps.local-pr-template.outputs.required-sections }}`,
  );
  const localTplStep = selectJob.steps.find(
    (s) => s.id === "local-pr-template",
  );
  const fetchTplStep = selectJob.steps.find(
    (s) => s.id === "fetch-pr-template",
  );
  const resolveTplStep = selectJob.steps.find((s) => s.id === "pr-template");
  const stageStep = selectJob.steps.find((s) => s.id === "stage");
  const prepareStep = doc.jobs["publish-work"].steps.find(
    (s) => s.id === "prepare-pr-body",
  );
  const publishStep = doc.jobs["publish-work"].steps.find(
    (s) => s.id === "publish",
  );
  assert.equal(localTplStep?.uses, "$/.github/actions/run-factory-core");
  assert.equal(localTplStep?.with?.command, "resolve-pr-template");
  assert.ok(fetchTplStep?.with?.script);
  assert.match(
    String(fetchTplStep?.if),
    /steps\.local-pr-template\.outputs\.pr-template-source != 'repo'/u,
  );
  assert.equal(resolveTplStep?.uses, "$/.github/actions/run-factory-core");
  assert.equal(resolveTplStep?.with?.command, "resolve-pr-template");
  assert.match(
    String(resolveTplStep?.if),
    /steps\.local-pr-template\.outputs\.pr-template-source != 'repo'/u,
  );
  assert.ok(stageStep?.with?.script);
  assert.equal(
    prepareStep?.env?.REQUIRED_SECTIONS,
    `\${{ needs.select-wip-slot.outputs.required-sections }}`,
  );

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "factory-work-pr-tpl-"));
  const origCwd = process.cwd();
  try {
    process.chdir(tmp);
    fs.mkdirSync(path.join(tmp, ".github"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, ".github", "PULL_REQUEST_TEMPLATE.md"),
      "<!--\n## Inactive\n-->\n```markdown\n## Fenced\n```\n",
      "utf8",
    );
    const localInactive = executeCommand({
      command: "resolve-pr-template",
      workspaceDir: tmp,
    });
    assert.equal(localInactive.outputs["pr-template-source"], "default");

    const tplPayloadFile = path.join(tmp, "pr-template-input.json");
    const orgTemplateMd =
      "<!-- ## Ignored -->\n## Motivation\n\n## Testing (unit + e2e)\n\n## Rollout\n";
    await runFactoryScriptStep(fetchTplStep, {
      github: {
        rest: {
          repos: {
            getContent: async ({ owner, repo, path: reqPath }) => {
              assert.equal(owner, "acme");
              assert.equal(repo, ".github");
              assert.equal(reqPath, ".github/PULL_REQUEST_TEMPLATE.md");
              return {
                data: {
                  content: Buffer.from(orgTemplateMd, "utf8").toString(
                    "base64",
                  ),
                },
              };
            },
          },
        },
      },
      context: { repo: { owner: "acme", repo: "demo" } },
      core: { info: () => {} },
      env: { TEMPLATE_PAYLOAD: tplPayloadFile },
    });
    const stagedInput = JSON.parse(fs.readFileSync(tplPayloadFile, "utf8"));
    assert.equal(stagedInput.orgTemplate, orgTemplateMd);

    const resolvedFallback = executeCommand({
      command: "resolve-pr-template",
      workspaceDir: tmp,
      payloadFile: tplPayloadFile,
    });
    assert.equal(resolvedFallback.outputs["pr-template-source"], "org");
    assert.deepEqual(
      JSON.parse(resolvedFallback.outputs["required-sections"]),
      ["Motivation", "Testing (unit + e2e)", "Rollout"],
    );

    const contextDir = path.join(tmp, "ctx");
    const stageOutputs = {};
    await runFactoryScriptStep(stageStep, {
      github: {
        rest: {
          issues: {
            get: async () => ({
              data: { title: "Fix crash", body: "Details", labels: [] },
            }),
          },
        },
      },
      context: { repo: { owner: "acme", repo: "demo" } },
      core: {
        setOutput: (k, v) => {
          stageOutputs[k] = v;
        },
      },
      env: {
        SELECTED_ISSUE: "42",
        SLOT_ID: "slot-1",
        PRE_PUSH_SIMPLIFY: "true",
        PR_TEMPLATE: resolvedFallback.outputs["pr-template-markdown"],
        REQUIRED_SECTIONS: resolvedFallback.outputs["required-sections"],
        RUN_ATTEMPT: "1",
        CONTEXT_DIR: contextDir,
      },
    });
    const ctxJson = JSON.parse(
      fs.readFileSync(path.join(contextDir, "context.json"), "utf8"),
    );
    assert.equal(ctxJson.pr_template, orgTemplateMd);
    assert.deepEqual(ctxJson.required_sections, [
      "Motivation",
      "Testing (unit + e2e)",
      "Rollout",
    ]);

    const artifactName = "custom-work.json";
    fs.writeFileSync(
      path.join(tmp, artifactName),
      JSON.stringify({
        status: "ready",
        summary: "Fixes null crash",
        pr_title: "fix: guard null input",
        pr_body: "Guards null input cleanly.",
        tdd_proof: {
          applicable: true,
          test_command: "node --test",
          failed_before_fix: true,
          passed_after_fix: true,
        },
      }),
      "utf8",
    );
    const normalizeInput = path.join(tmp, "custom-pr-body-input.json");
    const normalizedBodyFile = path.join(tmp, "custom-pr-body.md");
    const ghOut = path.join(tmp, "custom-gh-out");
    fs.writeFileSync(ghOut, "", "utf8");
    const prep = spawnSync("bash", ["-c", prepareStep.run], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      env: {
        ...process.env,
        SELECTED_ISSUE: "42",
        REQUIRED_SECTIONS: resolvedFallback.outputs["required-sections"],
        ARTIFACT_NAME: artifactName,
        OUTPUT_DIR: tmp,
        PUSHED: "true",
        BRANCH: "factory/issue-42",
        NORMALIZE_INPUT: normalizeInput,
        NORMALIZED_BODY_FILE: normalizedBodyFile,
        LEG_LABEL: "factory-work",
        GITHUB_OUTPUT: ghOut,
      },
    });
    assert.equal(prep.status, 0, prep.stderr);
    executeCommand({
      command: "normalize-pr-body",
      workspaceDir: tmp,
      payloadFile: normalizeInput,
    });
    assert.equal(publishStep?.uses, "$/.github/actions/publish-factory-work");
    const { publishWork } = require(
      path.join(
        REPO_ROOT,
        ".github",
        "actions",
        "publish-factory-work",
        "publish.cjs",
      ),
    );
    let createdPayload = null;
    await publishWork({
      github: {
        rest: {
          pulls: {
            list: async () => ({ data: [] }),
            create: async (params) => {
              createdPayload = params;
              return { data: { number: 123 } };
            },
          },
        },
      },
      context: { repo: { owner: "acme", repo: "demo" } },
      core: { setOutput: () => {} },
      env: {
        SELECTED_ISSUE: "42",
        SLOT_ID: "slot-1",
        ARTIFACT_NAME: artifactName,
        OUTPUT_DIR: tmp,
        PUSHED: "true",
        BRANCH: "factory/issue-42",
        DEFAULT_BRANCH: "main",
        NORMALIZED_BODY_FILE: normalizedBodyFile,
        SUMMARY_PAYLOAD: path.join(tmp, "summary.json"),
      },
    });
    assert.match(createdPayload.body, /^Closes #42\n\n## Motivation$/mu);
    assert.match(createdPayload.body, /^## Testing \(unit \+ e2e\)$/mu);
    assert.match(createdPayload.body, /^## Rollout$/mu);
    assert.doesNotMatch(createdPayload.body, /^## Summary$/mu);
    assert.doesNotMatch(createdPayload.body, /^## Fix$/mu);
  } finally {
    process.chdir(origCwd);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("factory-work.yml select-wip-slot counts earlier in-progress runs for CONWIP without mutual starvation", async () => {
  const { doc } = readWorkflow("factory-work.yml");
  const selectJob = doc.jobs["select-wip-slot"];
  assert.equal(selectJob.permissions?.actions, "read");
  const fetchStep = selectJob.steps.find(
    (s) => s.name === "Fetch candidate queue with bounded retry",
  );
  assert.ok(fetchStep?.with?.script);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "factory-work-conwip-"));
  try {
    const payloadFile = path.join(tmp, "wip-candidates.json");
    const runFetch = async ({ runId, inProgressIds, actionsError = null }) => {
      const infoLogs = [];
      const github = {
        rest: {
          pulls: { list: async () => ({ data: [] }) },
          issues: {
            get: async ({ issue_number }) => ({
              data: {
                number: issue_number,
                labels: [],
                issue_field_values: [
                  {
                    issue_field_name: "Work status",
                    single_select_option: { name: "agent-ready" },
                  },
                ],
              },
            }),
          },
          actions: {
            getWorkflowRun: async () => {
              if (actionsError) throw actionsError;
              return { data: { workflow_id: 777 } };
            },
            listWorkflowRuns: async ({ workflow_id, status }) => {
              assert.equal(workflow_id, 777);
              assert.equal(status, "in_progress");
              return {
                data: { workflow_runs: inProgressIds.map((id) => ({ id })) },
              };
            },
          },
        },
      };
      await runFactoryScriptStep(fetchStep, {
        github,
        context: { repo: { owner: "acme", repo: "demo" }, runId },
        core: { info: (msg) => infoLogs.push(msg) },
        env: {
          EXPLICIT_ISSUE: "55",
          MAX_CONCURRENT: "4",
          CONWIP_ENABLED: "true",
          LOW_WATER: "10",
          HIGH_WATER: "25",
          BYPASS_LABELS: "[]",
          PAYLOAD_FILE: payloadFile,
        },
      });
      return {
        payload: JSON.parse(fs.readFileSync(payloadFile, "utf8")),
        infoLogs,
      };
    };

    const saturated = await runFetch({
      runId: 150,
      inProgressIds: [101, 102, 103, 104, 150, 200],
    });
    assert.equal(saturated.payload.activeWork.length, 4);
    assert.deepEqual(
      saturated.payload.activeWork.map((w) => w.issueNumber),
      [-101, -102, -103, -104],
    );

    const earliestInBurst = await runFetch({
      runId: 101,
      inProgressIds: [101, 102, 103, 104, 105],
    });
    assert.equal(earliestInBurst.payload.activeWork.length, 0);

    const err403 = Object.assign(new Error("Resource not accessible"), {
      status: 403,
    });
    const fallbackOnMissingActionsRead = await runFetch({
      runId: 150,
      inProgressIds: [],
      actionsError: err403,
    });
    assert.equal(fallbackOnMissingActionsRead.payload.activeWork.length, 0);
    assert.equal(fallbackOnMissingActionsRead.infoLogs.length, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("factory-pr-pipeline-unblock.yml fetch enriches only github-actions logs, redacts tokens, and classifies human vs bot threads", async () => {
  const { doc } = readWorkflow("factory-pr-pipeline-unblock.yml");
  const { executeCommand } = await import(
    path.join(REPO_ROOT, ".github", "actions", "run-factory-core", "cli.mjs")
  );
  const fetchStep = doc.jobs["resolve-unblock"].steps.find(
    (s) => s.id === "fetch",
  );
  assert.equal(fetchStep?.uses, "$/.github/actions/collect-unblock-context");
  const actionDir = path.join(
    REPO_ROOT,
    ".github",
    "actions",
    "collect-unblock-context",
  );
  const actionDoc = parseWorkflow(
    fs.readFileSync(path.join(actionDir, "action.yml"), "utf8"),
  );
  const collectStep = actionDoc.runs.steps.find((s) => s.id === "collect");
  assert.ok(collectStep?.with?.script);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "factory-unblock-fetch-"));
  try {
    const payloadFile = path.join(tmp, "unblock-eval.json");
    const logDownloadCalls = [];
    const annotationCalls = [];
    const outputs = {};
    const headSha = "a".repeat(40);
    const dynamicToken = ["ghs", "SecretValueForRedactionTest"].join("_");
    const github = {
      graphql: async () => ({
        repository: {
          pullRequest: {
            state: "OPEN",
            isDraft: false,
            isCrossRepository: false,
            headRefOid: headSha,
            headRefName: "feat/test",
            baseRefName: "main",
            headRepository: { nameWithOwner: "acme/demo" },
            baseRepository: { nameWithOwner: "acme/demo" },
            labels: { pageInfo: { hasNextPage: false }, nodes: [] },
            reviewThreads: {
              pageInfo: { hasNextPage: false },
              nodes: [
                {
                  id: "PRRT_cursor_1",
                  isResolved: false,
                  path: "src/app.ts",
                  line: 10,
                  comments: {
                    nodes: [
                      {
                        author: {
                          __typename: "Bot",
                          login: "cursor-bugbot[bot]",
                        },
                        authorAssociation: "NONE",
                        body: "Fix null check",
                      },
                    ],
                  },
                },
                {
                  id: "PRRT_human_1",
                  isResolved: false,
                  path: "src/app.ts",
                  line: 15,
                  comments: {
                    nodes: [
                      {
                        author: { __typename: "User", login: "owner-user" },
                        authorAssociation: "OWNER",
                        body: "Human review comment",
                      },
                    ],
                  },
                },
                {
                  id: "PRRT_unknown_bot",
                  isResolved: false,
                  path: "src/app.ts",
                  line: 20,
                  comments: {
                    nodes: [
                      {
                        author: {
                          __typename: "Bot",
                          login: "untrusted-bot[bot]",
                        },
                        authorAssociation: "NONE",
                        body: "Ignore me",
                      },
                    ],
                  },
                },
              ],
            },
          },
        },
      }),
      paginate: async () => [],
      rest: {
        issues: { listComments: async () => ({ data: [] }) },
        pulls: { listReviews: async () => ({ data: [] }) },
        checks: {
          listForRef: async () => ({
            data: {
              check_runs: [
                {
                  id: 1000,
                  name: "Check 1",
                  conclusion: "failure",
                  app: { slug: "github-actions" },
                  details_url:
                    "https://github.com/acme/demo/actions/runs/50/job/2000",
                  output: { title: "", summary: "" },
                },
                {
                  id: 1001,
                  name: "Third Party Check",
                  conclusion: "failure",
                  app: { slug: "third-party-ci" },
                  details_url: "https://ci.example.com/job/2001",
                  output: { title: "", summary: "" },
                },
                ...Array.from({ length: 4 }, (_, i) => ({
                  id: 1002 + i,
                  name: `Check ${i + 3}`,
                  conclusion: "failure",
                  app: { slug: "github-actions" },
                  details_url: `https://github.com/acme/demo/actions/runs/50/job/${2002 + i}`,
                  output: { title: "", summary: "" },
                })),
              ],
            },
          }),
          listAnnotations: async ({ check_run_id }) => {
            annotationCalls.push(check_run_id);
            return {
              data:
                check_run_id === 1000
                  ? [
                      {
                        path: "README.md",
                        start_line: 3,
                        annotation_level: "failure",
                        title: "Lint",
                        message: "Line too long",
                      },
                    ]
                  : [],
            };
          },
        },
        actions: {
          downloadJobLogsForWorkflowRun: async ({ job_id }) => {
            logDownloadCalls.push(job_id);
            return {
              data: [
                "2026-12-05T10:00:00Z normal info line",
                `2026-12-05T10:00:01Z ##[error]Job ${job_id} failed token=${dynamicToken}`,
                "2026-12-05T10:00:02Z VIOLATION: missing test",
              ].join("\n"),
            };
          },
        },
      },
    };

    await runGithubScript(collectStep.with.script, {
      github,
      context: { repo: { owner: "acme", repo: "demo" } },
      core: {
        setOutput: (k, v) => {
          outputs[k] = v;
        },
        info: () => {},
      },
      env: {
        ACTION_PATH: actionDir,
        PR_NUMBER: "77",
        UNBLOCK_ENABLED: "true",
        REVIEWERS_TRUSTED_BOTS: JSON.stringify(["cursor-bugbot", "claude"]),
        MAX_ROUNDS: "3",
        INPUT_PIPELINE_OUTCOME: "",
        TRIGGER_EVENT: "workflow_run",
        EVAL_PAYLOAD_FILE: payloadFile,
      },
    });

    executeCommand({
      command: "evaluate-unblock",
      workspaceDir: tmp,
      payloadFile,
    });

    const payload = JSON.parse(fs.readFileSync(payloadFile, "utf8"));
    assert.deepEqual(
      payload.unresolvedThreads.map((t) => [
        t.id,
        t.authorIsBot,
        t.autoResolvable,
      ]),
      [
        ["PRRT_cursor_1", true, true],
        ["PRRT_human_1", false, false],
      ],
    );
    assert.equal(annotationCalls.length, 5);
    assert.equal(logDownloadCalls.length, 4);
    assert.equal(logDownloadCalls.includes(2001), false);
    assert.equal(logDownloadCalls[0], 2000);
    assert.match(
      payload.failingChecks[0].excerpt,
      /README\.md:3 \[failure\] Lint: Line too long/u,
    );
    assert.match(
      payload.failingChecks[0].excerpt,
      /##\[error\]Job 2000 failed token=\[REDACTED\]/u,
    );
    assert.equal(
      payload.failingChecks[0].excerpt.includes(dynamicToken),
      false,
    );
    assert.match(payload.failingChecks[0].excerpt, /VIOLATION: missing test/u);
    assert.equal(payload.failingChecks[5].excerpt, "");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("factory-pr-pipeline-unblock.yml validate-threads + resolve-threads enforces bot-only allowlist, verification_passed, and github.token only", async () => {
  const { doc } = readWorkflow("factory-pr-pipeline-unblock.yml");
  const { executeCommand } = await import(
    path.join(REPO_ROOT, ".github", "actions", "run-factory-core", "cli.mjs")
  );
  const validateStep = doc.jobs["publish-unblock"].steps.find(
    (s) => s.id === "validate-threads",
  );
  const resolveStep = doc.jobs["publish-unblock"].steps.find(
    (s) => s.id === "resolve-threads",
  );
  assert.equal(validateStep?.uses, "$/.github/actions/run-factory-core");
  assert.equal(validateStep?.with?.command, "validate-resolved-threads");
  assert.equal(resolveStep?.uses, "$/.github/actions/run-factory-script");
  assert.equal(resolveStep?.with?.script, "unblock:resolve-threads");
  assert.equal(resolveStep?.env?.MINT_TOKEN, undefined);
  assert.doesNotMatch(
    fs.readFileSync(
      path.join(REPO_ROOT, ".github", "scripts", "factory-unblock-ops.cjs"),
      "utf8",
    ),
    /\bgetOctokit\b/u,
  );

  const tmp = fs.mkdtempSync(
    path.join(os.tmpdir(), "factory-unblock-threads-"),
  );
  try {
    const contextFile = path.join(tmp, "context.json");
    const outputFile = path.join(tmp, "out.json");
    fs.writeFileSync(
      contextFile,
      JSON.stringify({
        configuredReviewerBots: ["claude", "cursor-bugbot"],
        unresolvedThreads: [
          {
            id: "PRRT_bot_1",
            authorLogin: "cursor-bugbot[bot]",
            authorIsBot: true,
          },
          { id: "PRRT_human_1", authorLogin: "repo-owner", authorIsBot: false },
        ],
      }),
      "utf8",
    );
    fs.writeFileSync(
      outputFile,
      JSON.stringify({
        status: "no-changes",
        summary: "Already fixed at HEAD",
        changed_files: [],
        verification_command: "npm test",
        verification_passed: true,
        escalation_reason: "",
        resolved_threads: [
          {
            id: "PRRT_bot_1",
            reply: "Verified at HEAD in src/a.ts \u2014 fixed.",
          },
          { id: "PRRT_human_1", reply: "Human thread must not auto-resolve" },
          { id: "PRRT_forged_999", reply: "Should never resolve" },
        ],
      }),
      "utf8",
    );

    const validated = executeCommand({
      command: "validate-resolved-threads",
      workspaceDir: tmp,
      payload: { outputFile, contextFile, hasPatch: false, pushed: false },
    });
    assert.equal(validated.outputs["rejected-thread-count"], "2");

    const calls = [];
    const outputs = {};
    await runFactoryScriptStep(resolveStep, {
      github: {
        graphql: async (query, vars) => {
          calls.push({ query, vars });
          return {};
        },
      },
      context: { repo: { owner: "acme", repo: "demo" } },
      core: {
        setOutput: (k, v) => {
          outputs[k] = v;
        },
        info: () => {},
      },
      env: {
        VALIDATED_THREADS_JSON: validated.outputs["validated-threads-json"],
        REJECTED_THREAD_COUNT: validated.outputs["rejected-thread-count"],
      },
    });

    assert.equal(outputs["resolved-thread-count"], "1");
    assert.equal(calls.length, 2);
    assert.match(calls[0].query, /addPullRequestReviewThreadReply/u);
    assert.equal(calls[0].vars.threadId, "PRRT_bot_1");
    assert.doesNotMatch(calls[0].vars.body, /\u2014/u);
    assert.match(calls[1].query, /resolveReviewThread/u);
    assert.equal(calls[1].vars.threadId, "PRRT_bot_1");

    fs.writeFileSync(
      outputFile,
      JSON.stringify({
        status: "no-changes",
        summary: "Could not run tests",
        changed_files: [],
        verification_command: "",
        verification_passed: false,
        escalation_reason: "",
        resolved_threads: [{ id: "PRRT_bot_1", reply: "Claimed fixed" }],
      }),
      "utf8",
    );
    const blocked = executeCommand({
      command: "validate-resolved-threads",
      workspaceDir: tmp,
      payload: { outputFile, contextFile, hasPatch: false, pushed: false },
    });
    assert.equal(blocked.outputs["validated-threads-json"], "[]");
    assert.equal(blocked.outputs["skipped-reason"], "verification-not-passed");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
