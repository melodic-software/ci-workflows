"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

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
  const specs = [
    {
      workflowFile: "factory-work.yml",
      prepJobId: "select-wip-slot",
      prepFlag: "selected-issue",
      prepActiveVal: "42",
      apiKeyJobId: "resolve-api-key",
      subscriptionJobId: "resolve-subscription",
    },
    {
      workflowFile: "factory-intake.yml",
      prepJobId: "resolve-config",
      prepFlag: "enabled",
      prepActiveVal: "true",
      apiKeyJobId: "triage-api-key",
      subscriptionJobId: "triage-subscription",
    },
    {
      workflowFile: "factory-pr-pipeline-unblock.yml",
      prepJobId: "resolve-unblock",
      prepFlag: "eligible",
      prepActiveVal: "true",
      apiKeyJobId: "unblock-api-key",
      subscriptionJobId: "unblock-subscription",
    },
    {
      workflowFile: "factory-sweep.yml",
      prepJobId: "select-sweep-window",
      prepFlag: "run-simplify",
      prepActiveVal: "true",
      apiKeyJobId: "simplify-batch",
      subscriptionJobId: "simplify-batch-subscription",
    },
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

  const evalExpr = (expr, { vars, needs }) => {
    const inner = String(expr)
      .replace(/^\$\{\{\s*/u, "")
      .replace(/\s*\}\}$/u, "")
      .replace(/\bneeds\.([a-z0-9-]+)\.outputs\.([a-z0-9-]+)/gu, (_, j, o) =>
        JSON.stringify(needs[j]?.outputs?.[o] ?? ""),
      )
      .replace(/\bvars\.([A-Z0-9_]+)/gu, (_, k) =>
        JSON.stringify(vars[k] ?? ""),
      );
    return new Function("always", "cancelled", `return (${inner});`)(
      () => true,
      () => false,
    );
  };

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

    if (workflowFile === "factory-intake.yml") {
      const dupCtx = {
        vars: { CLAUDE_API_KEYS_DISABLED: "false" },
        needs: {
          [prepJobId]: {
            outputs: {
              [prepFlag]: prepActiveVal,
              adapter: "claude",
              "already-triaged": "true",
            },
          },
          [apiKeyJobId]: { outputs: { handoff: "true", "handoff-reason": "" } },
        },
      };
      assert.equal(evalExpr(apiJob.if, dupCtx), false);
      assert.equal(evalExpr(subJob.if, dupCtx), false);
    }
  }
});

test("factory-work.yml publish-work opens ready PRs (draft: false) and enforces PR linkage contract", async () => {
  const { doc } = readWorkflow("factory-work.yml");
  const publishStep = doc.jobs["publish-work"].steps.find(
    (s) => s.id === "publish",
  );
  assert.ok(publishStep?.with?.script);
  assert.doesNotMatch(publishStep.with.script, /draft:\s*true/u);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "factory-work-publish-"));
  try {
    const runCase = async (data) => {
      const artifactName = "work-output.json";
      fs.writeFileSync(
        path.join(tmp, artifactName),
        JSON.stringify(data),
        "utf8",
      );
      let createdPayload = null;
      const outputs = {};
      const github = {
        rest: {
          pulls: {
            list: async () => ({ data: [] }),
            create: async (params) => {
              createdPayload = params;
              return { data: { number: 999 } };
            },
          },
        },
      };
      const core = {
        setOutput: (k, v) => {
          outputs[k] = v;
        },
      };
      await runGithubScript(publishStep.with.script, {
        github,
        context: { repo: { owner: "acme", repo: "demo" } },
        core,
        env: {
          SELECTED_ISSUE: "42",
          SLOT_ID: "slot-1",
          ARTIFACT_NAME: artifactName,
          OUTPUT_DIR: tmp,
          PUSHED: "true",
          BRANCH: "factory/issue-42",
          DEFAULT_BRANCH: "main",
          SUMMARY_PAYLOAD: path.join(tmp, "summary.json"),
        },
      });
      return { createdPayload, outputs };
    };

    const missingHeadingsCase = await runCase({
      status: "ready",
      summary: "Fixes null dereference in parser",
      pr_title: "fix: guard null parser input",
      pr_body: "Resolves issue #42 by checking for null input.",
      tdd_proof: {
        applicable: true,
        failed_before_fix: true,
        passed_after_fix: true,
        proof_command: "npm test",
      },
      tidy_diff_applied: true,
    });
    assert.equal(missingHeadingsCase.createdPayload.draft, false);
    assert.match(missingHeadingsCase.createdPayload.body, /^## Summary$/mu);
    assert.match(missingHeadingsCase.createdPayload.body, /^## Fix$/mu);
    assert.match(
      missingHeadingsCase.createdPayload.body,
      /^## Verification$/mu,
    );
    assert.match(missingHeadingsCase.createdPayload.body, /^## Related$/mu);
    assert.match(missingHeadingsCase.createdPayload.body, /^Closes #42$/mu);
    assert.match(
      missingHeadingsCase.createdPayload.body,
      /Resolves issue #42/u,
    );
    assert.match(missingHeadingsCase.createdPayload.body, /npm test/u);

    const emptyRelatedCase = await runCase({
      status: "ready",
      summary: "Adds retry jitter",
      pr_body:
        "## Summary\n\nAdds jitter (`Closes #42`).\n\n## Fix\n\nUpdated backoff.\n\n## Verification\n\nUnit tests pass.\n\n## Related\n",
    });
    assert.equal(emptyRelatedCase.createdPayload.draft, false);
    assert.match(
      emptyRelatedCase.createdPayload.body,
      /^## Related\n\nCloses #42$/mu,
    );

    const conforming =
      "## Summary\n\nFixes race.\n\n## Fix\n\nAdded lock.\n\n## Verification\n\n`node --test` green.\n\n## Related\n\nCloses #42";
    const conformingCase = await runCase({
      status: "ready",
      summary: "Fixes race",
      pr_body: conforming,
    });
    assert.equal(conformingCase.createdPayload.draft, false);
    assert.equal(conformingCase.createdPayload.body, `${conforming}\n`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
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
    publishStep?.env?.REQUIRED_SECTIONS,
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
    await runGithubScript(fetchTplStep.with.script, {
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
    await runGithubScript(stageStep.with.script, {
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
    let createdPayload = null;
    await runGithubScript(publishStep.with.script, {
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
        REQUIRED_SECTIONS: resolvedFallback.outputs["required-sections"],
        ARTIFACT_NAME: artifactName,
        OUTPUT_DIR: tmp,
        PUSHED: "true",
        BRANCH: "factory/issue-42",
        DEFAULT_BRANCH: "main",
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
              data: { number: issue_number, labels: [{ name: "agent-ready" }] },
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
      await runGithubScript(fetchStep.with.script, {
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
  assert.ok(fetchStep?.with?.script);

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

    await runGithubScript(fetchStep.with.script, {
      github,
      context: { repo: { owner: "acme", repo: "demo" } },
      core: {
        setOutput: (k, v) => {
          outputs[k] = v;
        },
        info: () => {},
      },
      env: {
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
  assert.ok(resolveStep?.with?.script);
  assert.equal(resolveStep?.env?.MINT_TOKEN, undefined);
  assert.doesNotMatch(resolveStep.with.script, /\bgetOctokit\b/u);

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
    await runGithubScript(resolveStep.with.script, {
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
