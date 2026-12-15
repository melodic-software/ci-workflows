"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const {
  fetchPrMetadataAndThreads: fetchLegacyPrMetadata,
} = require("./factory-pr-pipeline-ops.cjs");
const reconcile = require("../actions/reconcile-auto-merge/reconcile.mjs");

async function loadEsm(relPath) {
  return await import(pathToFileURL(path.join(__dirname, relPath)).href);
}

test("automation-pr-review-ops and factory-pr-pipeline-ops cursor-paginate reviewThreads past 100 entries", async () => {
  const autoPrOps = await loadEsm("automation-pr-review-ops.mjs");
  const firstPageNodes = Array.from({ length: 100 }, (_, i) => ({
    id: `PRRT_${i + 1}`,
    isResolved: true,
    isOutdated: false,
    path: `src/f${i}.ts`,
    comments: {
      nodes: [
        { body: "ok", author: { __typename: "Bot", login: "cursor-bugbot" } },
      ],
    },
  }));
  const secondPageNodes = [
    {
      id: "PRRT_101",
      isResolved: false,
      isOutdated: false,
      path: "src/last.ts",
      comments: {
        nodes: [
          {
            body: "Fix null deref",
            author: { __typename: "Bot", login: "cursor-bugbot" },
          },
        ],
      },
    },
  ];

  for (const [label, fn] of [
    ["automation-pr-review-ops", autoPrOps.fetchPrMetadataAndThreads],
    ["factory-pr-pipeline-ops", fetchLegacyPrMetadata],
  ]) {
    const tmpDir = makeTemporaryDirectory(`pr-cursor-${label}-`);
    const threadsFile = path.join(tmpDir, "threads.json");
    const calls = [];
    await fn({
      github: {
        graphql: async (query, vars) => {
          calls.push({ query, vars });
          if (query.includes("pullRequests(")) {
            return {
              repository: {
                pullRequests: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [],
                },
              },
            };
          }
          if (vars.cursor === null) {
            return {
              repository: {
                pullRequest: {
                  reviewThreads: {
                    pageInfo: { hasNextPage: true, endCursor: "cursor-page-2" },
                    nodes: firstPageNodes,
                  },
                },
              },
            };
          }
          return {
            repository: {
              pullRequest: {
                reviewThreads: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: secondPageNodes,
                },
              },
            },
          };
        },
        rest: {
          pulls: {
            get: async () => ({
              data: {
                user: { login: "octocat", id: 1 },
                title: "Large PR",
                body: "Body",
                commits: 2,
                base: {
                  sha: "a".repeat(40),
                  ref: "main",
                  repo: { full_name: "acme/demo", id: 10 },
                },
                head: {
                  ref: "feat/x",
                  repo: { full_name: "acme/demo", id: 10 },
                },
              },
            }),
          },
        },
      },
      context: { repo: { owner: "acme", repo: "demo" } },
      core: { setOutput: () => {} },
      env: {
        PR_NUMBER: "42",
        HEAD_SHA: "b".repeat(40),
        RUN_ATTEMPT: "1",
        GITHUB_REPOSITORY_ID: "10",
        EVENT_HAS_PR: "false",
        META_FILE: path.join(tmpDir, "meta.json"),
        THREADS_FILE: threadsFile,
      },
    });
    const parsed = JSON.parse(fs.readFileSync(threadsFile, "utf8"));
    assert.equal(
      parsed.threads.length,
      101,
      `${label}: expected 101 threads across 2 pages`,
    );
    assert.equal(
      parsed.threads[100].id,
      "PRRT_101",
      `${label}: missed page-2 thread`,
    );
    assert.equal(
      calls.filter((c) => c.query.includes("reviewThreads")).length,
      2,
    );
  }
});

test("reconcile.mjs fetchState paginates reviewThreads beyond 100", async () => {
  const tmpDir = makeTemporaryDirectory("reconcile-cursor-");
  const payloadFile = path.join(tmpDir, "payload.json");
  let callIndex = 0;
  await reconcile.fetchState({
    github: {
      graphql: async (query, vars) => {
        callIndex += 1;
        if (callIndex === 1) {
          return {
            repository: {
              pullRequest: {
                id: "PR_1",
                state: "OPEN",
                isDraft: false,
                headRefOid: "c".repeat(40),
                reviewThreads: {
                  totalCount: 101,
                  pageInfo: { hasNextPage: true, endCursor: "cur-2" },
                  nodes: Array.from({ length: 100 }, () => ({
                    isResolved: true,
                  })),
                },
              },
            },
          };
        }
        assert.equal(vars.cursor, "cur-2");
        assert.match(
          query,
          /reviewThreads\(first:\s*100,\s*after:\s*\$cursor\)/u,
        );
        return {
          repository: {
            pullRequest: {
              reviewThreads: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [{ isResolved: false }],
              },
            },
          },
        };
      },
    },
    context: { repo: { owner: "acme", repo: "demo" } },
    env: {
      PR_NUMBER: "99",
      MERGE_ENABLED: "true",
      PIPELINE_OUTCOME: "pass",
      VERIFY_HOLD: "false",
      HEAD_SHA: "c".repeat(40),
      PAYLOAD_FILE: payloadFile,
    },
  });
  const saved = JSON.parse(fs.readFileSync(payloadFile, "utf8"));
  assert.equal(saved.pullRequest.reviewThreads.nodes.length, 101);
  assert.equal(saved.pullRequest.reviewThreads.nodes[100].isResolved, false);
});

test("stage-workflow-payload replaces inline node -e and sed standards YAML parsing cleanly", async () => {
  const { stageWorkflowPayload } = await loadEsm("stage-workflow-payload.mjs");
  const tmpDir = makeTemporaryDirectory("stage-payload-");
  const scYaml = path.join(tmpDir, "source-control.yaml");
  fs.writeFileSync(
    scYaml,
    'version: 1\nstandards_repository: "melodic-software/standards" # inline comment\n',
    "utf8",
  );
  const ghOut = path.join(tmpDir, "gh.out");
  fs.writeFileSync(ghOut, "", "utf8");
  stageWorkflowPayload("standards-opt-in", {
    SOURCE_CONTROL_FILE: scYaml,
    GITHUB_OUTPUT: ghOut,
  });
  assert.match(fs.readFileSync(ghOut, "utf8"), /^opted-in=true$/mu);

  const dagOut = path.join(tmpDir, "dag.json");
  const ghOut2 = path.join(tmpDir, "gh2.out");
  fs.writeFileSync(ghOut2, "", "utf8");
  stageWorkflowPayload("pr-plan-stages", {
    STAGE: "all",
    CODE_EN: "true",
    SEC_EN: "true",
    SPEC_EN: "true",
    MERGE_EN: "true",
    SEC_SKIP: "false",
    SPEC_SKIP: "false",
    DEPENDABOT_TIER: "review",
    DAG_PAYLOAD: dagOut,
    GITHUB_OUTPUT: ghOut2,
  });
  assert.match(fs.readFileSync(ghOut2, "utf8"), /^run-spec-verify=false$/mu);
  assert.deepEqual(JSON.parse(fs.readFileSync(dagOut, "utf8")).enabledStages, [
    "code-review",
    "security-review",
    "bugbot-triage",
  ]);
});

test("pr-plan-stages turns spec-verify off for every Dependabot review tier and leaves it on otherwise", async () => {
  const { stageWorkflowPayload } = await loadEsm("stage-workflow-payload.mjs");
  const tmpDir = makeTemporaryDirectory("plan-stages-tier-");
  const cases = [
    ["review", "false", "true"],
    ["review-required", "false", "true"],
    ["manual-review", "false", "true"],
    ["not-dependabot", "true", "false"],
  ];
  for (const [tier, expected, expectedSkip] of cases) {
    const ghOut = path.join(tmpDir, `${tier}.out`);
    fs.writeFileSync(ghOut, "", "utf8");
    stageWorkflowPayload("pr-plan-stages", {
      STAGE: "all",
      CODE_EN: "true",
      SEC_EN: "true",
      SPEC_EN: "true",
      MERGE_EN: "true",
      SEC_SKIP: "false",
      SPEC_SKIP: "false",
      DEPENDABOT_TIER: tier,
      DAG_PAYLOAD: path.join(tmpDir, `${tier}.json`),
      GITHUB_OUTPUT: ghOut,
    });
    const outputs = fs.readFileSync(ghOut, "utf8");
    for (const line of [
      `run-spec-verify=${expected}`,
      `spec-verify-skip=${expectedSkip}`,
    ]) {
      assert.match(outputs, new RegExp(`^${line}$`, "mu"), tier);
    }
  }
});

test("the unblock context holds the prompt and only shortened, redacted job logs", async () => {
  const { stageWorkflowPayload } = await loadEsm("stage-workflow-payload.mjs");
  const { executeCommandAsync } = await import(
    pathToFileURL(path.join(__dirname, "../actions/run-automation-core/cli.ts"))
      .href
  );
  const tmpDir = makeTemporaryDirectory("unblock-context-");
  const evalPayload = path.join(tmpDir, "eval.json");
  const contextDir = path.join(tmpDir, "context");
  const token = ["ghs", "Ab1".repeat(12)].join("_");
  fs.writeFileSync(
    evalPayload,
    JSON.stringify({
      unblockEnabled: true,
      prNumber: 7,
      headSha: "b".repeat(40),
      failingChecks: [
        {
          name: "lint",
          conclusion: "failure",
          annotations: [{ message: "Process completed with exit code 1." }],
          rawLog: `##[error]src/a.ts: unused import ${token}`,
        },
      ],
    }),
    "utf8",
  );
  const evalRes = await executeCommandAsync({
    command: "evaluate-unblock",
    workspaceDir: tmpDir,
    payloadFile: evalPayload,
  });
  stageWorkflowPayload("unblock-stage-context", {
    EVAL_PAYLOAD_FILE: evalPayload,
    UNBLOCK_PROMPT: evalRes.outputs["unblock-prompt"],
    CONTEXT_DIR: contextDir,
    PR_NUMBER: "7",
    RUN_ATTEMPT: "1",
    GITHUB_OUTPUT: path.join(tmpDir, "output"),
  });
  const context = fs.readFileSync(
    path.join(contextDir, "context.json"),
    "utf8",
  );
  const prompt = fs.readFileSync(
    path.join(contextDir, "unblock-context.md"),
    "utf8",
  );
  const [check] = JSON.parse(context).failingChecks;
  assert.match(check.elidedLog, /unused import[\s\S]*exit code 1/u);
  assert.equal("rawLog" in check || "annotations" in check, false);
  assert.match(prompt, /unused import/u);
  assert.equal(`${context}${prompt}`.includes(token), false);
});

test("partitioned-leg-ops selects only incomplete handoff partitions", async () => {
  const { selectPendingPartitionsPlan } = await loadEsm(
    "partitioned-leg-ops.mjs",
  );
  const tmpDir = makeTemporaryDirectory("part-ops-");
  const outDir = path.join(tmpDir, "out");
  const otelDir = path.join(tmpDir, "otel");
  fs.mkdirSync(outDir, { recursive: true });
  fs.mkdirSync(otelDir, { recursive: true });
  fs.writeFileSync(
    path.join(
      outDir,
      "automation-structured-output-code-review-p1-primary-1.json",
    ),
    "{}",
    "utf8",
  );
  fs.writeFileSync(
    path.join(otelDir, "automation-otel-code-review-p2-primary-1.jsonl"),
    `${JSON.stringify({
      kind: "lifecycle-event",
      stage: "code-review",
      legId: "p2-primary",
      handoff: true,
      handoffReason: "credit-stop",
      runAttempt: 1,
    })}\n`,
    "utf8",
  );
  const plan = selectPendingPartitionsPlan({
    stage: "code-review",
    priorLeg: "primary",
    priorResult: "failure",
    partitionMatrixJson: JSON.stringify({
      partition: [{ id: "1" }, { id: "2" }],
    }),
    outputsDir: outDir,
    otelDir,
    runAttempt: "1",
  });
  assert.equal(plan.run, true);
  assert.deepEqual(plan.pending, [{ id: "2" }]);
  assert.equal(plan.fallbackReason, "credit-stop");

  const noPrimaryPlan = selectPendingPartitionsPlan({
    stage: "code-review",
    priorLeg: "primary",
    priorResult: "skipped",
    hasPrimaryKey: "false",
    partitionMatrixJson: JSON.stringify({
      partition: [{ id: "1" }, { id: "2" }],
    }),
    outputsDir: outDir,
    otelDir,
    runAttempt: "1",
  });
  assert.equal(noPrimaryPlan.run, true);
  assert.deepEqual(noPrimaryPlan.pending, [{ id: "1" }, { id: "2" }]);
  assert.equal(noPrimaryPlan.fallbackReason, "no-key");

  const skippedWithPrimaryPlan = selectPendingPartitionsPlan({
    stage: "code-review",
    priorLeg: "primary",
    priorResult: "skipped",
    hasPrimaryKey: "true",
    partitionMatrixJson: JSON.stringify({
      partition: [{ id: "1" }, { id: "2" }],
    }),
    outputsDir: outDir,
    otelDir,
    runAttempt: "1",
  });
  assert.equal(skippedWithPrimaryPlan.run, false);
});

test("stage-pr-payloads parses -z NUL git diff raw output and builds valid render-verdict-comment payload", async () => {
  const { runPrPayloadAction } = await loadEsm("stage-pr-payloads.mjs");
  const { executeCommandAsync } = await import(
    pathToFileURL(path.join(__dirname, "../actions/run-automation-core/cli.ts"))
      .href
  );
  const tmpDir = makeTemporaryDirectory("stage-pr-nul-");
  const metaFile = path.join(tmpDir, "meta.json");
  const rawFile = path.join(tmpDir, "raw.bin");
  const openPrsFile = path.join(tmpDir, "open.json");
  const overlapPayloadFile = path.join(tmpDir, "overlap.json");
  const commentPayloadFile = path.join(tmpDir, "comment-payload.json");
  const commentOutFile = path.join(tmpDir, "comment.md");

  fs.writeFileSync(metaFile, JSON.stringify({ pullNumber: 99 }), "utf8");
  fs.writeFileSync(
    rawFile,
    `:100644 100644 ${"a".repeat(40)} ${"b".repeat(40)} M\0src/alpha.ts\0` +
      `:100644 100644 ${"a".repeat(40)} ${"b".repeat(40)} R100\0src/old.ts\0src/new[id].ts\0`,
    "utf8",
  );
  fs.writeFileSync(
    openPrsFile,
    JSON.stringify({
      openPullRequests: [{ prNumber: 100, changedFiles: ["src/new[id].ts"] }],
    }),
    "utf8",
  );

  runPrPayloadAction("pr-overlap-payload", {
    META_FILE: metaFile,
    RAW_FILE: rawFile,
    OVERLAP_OPEN_PRS_FILE: openPrsFile,
    OVERLAP_PAYLOAD: overlapPayloadFile,
  });
  const overlapInput = JSON.parse(fs.readFileSync(overlapPayloadFile, "utf8"));
  assert.deepEqual(overlapInput.changedFiles, [
    "src/alpha.ts",
    "src/new[id].ts",
  ]);

  const overlapRes = await executeCommandAsync({
    command: "detect-open-pr-overlap",
    workspaceDir: tmpDir,
    payload: overlapInput,
  });
  assert.equal(overlapRes.outputs["overlap-detected"], "true");

  runPrPayloadAction("pr-verdict-comment-payload", {
    REDUCED_JSON: JSON.stringify({
      pipelineOutcome: "pass",
      codeVerdict: "pass",
      securityVerdict: "pass",
      specStatus: "skipped",
      codeFindingsCount: 3,
      securityFindingsCount: 0,
      failureReasons: ["[f](u) *a_b* \\"],
      holdReasons: ["[h](u)", ...Array.from({ length: 20 }, () => "h")],
      degradedReasons: ["[d](u)"],
      findingsSummary: [
        {
          severity: "info",
          path: "src/a.ts",
          line: 4,
          message:
            "n\n\n</details>\n![x](https://example.com/p) ![y]\u200B(https://example.com/q)",
          action: `check g\u200Bhp_${"Ab1".repeat(12)}`,
        },
      ],
    }),
    HEAD_SHA: "abcdef123456",
    HIGH_RISK_FILES: JSON.stringify(["[r](u).ts"]),
    OVERLAP_FINDINGS_JSON: overlapRes.outputs["result-json"],
    COMMENT_PAYLOAD: commentPayloadFile,
    COMMENT_OUT: commentOutFile,
  });
  const commentRes = await executeCommandAsync({
    command: "render-verdict-comment",
    workspaceDir: tmpDir,
    payloadFile: commentPayloadFile,
  });
  assert.match(
    commentRes.outputs["comment-body"] ?? "",
    /Pull Request Review Passed/,
  );
  for (const line of [
    "- Failure: &#91;f&#93;(u) \\*a\\_b\\* \\\\",
    "- Hold: &#91;h&#93;(u)",
    "- (cut) 1 more not shown.",
    "- Degraded: &#91;d&#93;(u)",
    "- High-risk file: &#91;r&#93;(u).ts",
    "- Overlap with PR #100: src/new&#91;id&#93;.ts",
  ]) {
    assert.ok(commentRes.outputs["comment-body"]?.includes(line), line);
  }
  assert.equal(
    (commentRes.outputs["comment-body"] ?? "")
      .split("\n")
      .filter((l) => l === "- Hold: h").length,
    19,
  );
  assert.match(
    commentRes.outputs["comment-body"] ?? "",
    /^- \(cut\) 2 more finding\(s\) not shown\.$/mu,
  );
  assert.ok(
    commentRes.outputs["comment-body"]?.includes(
      "- [info] src/a.ts:4 n &lt;/details> !&#91;x&#93;(https://example.com/p) !&#91;y&#93;(https://example.com/q); *Fix:* check &#91;REDACTED&#93;\n",
    ),
  );
});

test("partitioned-leg-ops reads canonical LifecycleEvent v1 NDJSON from emit-telemetry", async () => {
  const { selectPendingPartitionsPlan } = await loadEsm(
    "partitioned-leg-ops.mjs",
  );
  const { executeCommandAsync } = await import(
    pathToFileURL(path.join(__dirname, "../actions/run-automation-core/cli.ts"))
      .href
  );
  const tmpDir = makeTemporaryDirectory("part-v1-");
  const outDir = path.join(tmpDir, "out");
  const otelDir = path.join(tmpDir, "otel");
  fs.mkdirSync(outDir, { recursive: true });
  fs.mkdirSync(otelDir, { recursive: true });

  await executeCommandAsync({
    command: "emit-telemetry",
    workspaceDir: tmpDir,
    stage: "code-review",
    payload: {
      stage: "code-review",
      capability: "pull-request-review",
      partitionId: "1",
      legId: "p1-primary",
      taskResult: "failure",
      failureClass: "credit-stop",
      handoff: true,
      handoffReason: "credit-stop",
      runAttempt: 1,
      lifecycleOutputFile: path.join(
        otelDir,
        "automation-otel-code-review-p1-primary-1.jsonl",
      ),
    },
  });

  const plan = selectPendingPartitionsPlan({
    stage: "code-review",
    priorLeg: "primary",
    priorResult: "failure",
    partitionMatrixJson: JSON.stringify({ partition: [{ id: "1" }] }),
    outputsDir: outDir,
    otelDir,
    runAttempt: "1",
  });
  assert.equal(plan.run, true);
  assert.deepEqual(plan.pending, [{ id: "1" }]);
  assert.equal(plan.fallbackReason, "credit-stop");
});

test("automation-unblock-ops omits roundMarker on first agent-failed retry (#1457) and renders sticky comment", async () => {
  const { stageUnblockPublish } = await loadEsm("automation-unblock-ops.mjs");
  const { executeCommandAsync } = await import(
    pathToFileURL(path.join(__dirname, "../actions/run-automation-core/cli.ts"))
      .href
  );
  const tmpDir = makeTemporaryDirectory("unblock-agent-fail-");
  const commentPayload = path.join(tmpDir, "comment-payload.json");
  const commentOut = path.join(tmpDir, "comment.md");
  const summaryPayload = path.join(tmpDir, "summary.json");
  const headSha = "c".repeat(40);
  const outputs = {};

  await stageUnblockPublish({
    github: {
      paginate: async () => [],
      rest: { issues: { listComments: async () => ({ data: [] }) } },
    },
    context: { repo: { owner: "o", repo: "r" } },
    core: {
      setOutput(k, v) {
        outputs[k] = String(v);
      },
      info() {},
    },
    env: {
      PR_NUMBER: "55",
      ELIGIBLE: "true",
      EVAL_STATUS: "eligible",
      SHOULD_ESCALATE: "false",
      ROUND: "1",
      MAX_ROUNDS: "3",
      REASON: "Failing check",
      MARKER: `<!-- automation-unblock-pull-request:v1 sha=${headSha} attempt=1 -->`,
      AGENT_OUTCOME: "failure",
      FAILURE_CLASS: "tool-error",
      OLD_HEAD_SHA: headSha,
      COMMENT_PAYLOAD: commentPayload,
      COMMENT_OUT: commentOut,
      SUMMARY_PAYLOAD: summaryPayload,
    },
  });

  assert.equal(outputs["unblock-status"], "agent-failed");
  const commentInput = JSON.parse(fs.readFileSync(commentPayload, "utf8"));
  assert.equal(commentInput.marker, "");
  assert.match(
    commentInput.pushFailureMarker,
    /automation-unblock-push-failures: 1/,
  );

  const commentRes = await executeCommandAsync({
    command: "render-unblock-comment",
    workspaceDir: tmpDir,
    payloadFile: commentPayload,
  });
  assert.match(commentRes.outputs["comment-body"] ?? "", /agent-failed/);
});

test("automation-pr-switch-matrix.sh fails closed when METERED_API_KEYS_ENABLED and CLAUDE_API_KEYS_DISABLED are unset (B2)", () => {
  const { execFileSync } = require("node:child_process");
  const tmpDir = makeTemporaryDirectory("switch-matrix-");
  const ghOut = path.join(tmpDir, "out.txt");
  execFileSync(
    "bash",
    [path.join(__dirname, "automation-pr-switch-matrix.sh")],
    {
      env: {
        PATH: process.env.PATH,
        GITHUB_OUTPUT: ghOut,
        ORG_ON: "true",
        REPO_ON: "true",
        HAS_CLAUDE_KEY: "true",
        CODE_PROV: "claude",
        SEC_PROV: "claude",
        SPEC_PROV: "claude",
      },
    },
  );
  const out = fs.readFileSync(ghOut, "utf8");
  assert.match(out, /use-metered-api-keys=false/);
  assert.match(out, /code-has-primary-key=false/);
});

test("implement-work-item queue fetch wires PAYLOAD_FILE and allocates field-ready and manual work cleanly", async () => {
  const { fetchCandidateQueue } = await loadEsm("automation-work-queue.mjs");
  const { executeCommandAsync } = await import(
    pathToFileURL(path.join(__dirname, "../actions/run-automation-core/cli.ts"))
      .href
  );
  const { parseWorkflow } = require("./workflow-yaml.cjs");
  const workflowText = fs.readFileSync(
    path.join(__dirname, "../workflows/implement-work-item.yml"),
    "utf8",
  );
  const workflowDoc = parseWorkflow(workflowText);
  const fetchStep = workflowDoc.jobs["select-work-slot"].steps.find(
    (step) => step.name === "Fetch candidate queue and WIP counts",
  );
  assert.ok(fetchStep);
  assert.equal(
    fetchStep.env?.PAYLOAD_FILE,
    `${"$"}{{ runner.temp }}/work-alloc-input.json`,
  );
  assert.equal(fetchStep.env?.ALLOCATION_PAYLOAD, undefined);

  const tmpDir = makeTemporaryDirectory("work-queue-alloc-");
  const payloadFile = path.join(tmpDir, "work-alloc-input.json");
  const github = {
    rest: {
      pulls: {
        list: async () => ({
          data: [
            {
              number: 70,
              head: { ref: "automation/issue-101" },
              body: "Automated PR for issue",
              user: { login: "github-actions[bot]", type: "Bot" },
              draft: false,
            },
            {
              number: 71,
              head: { ref: "feat/human-wip" },
              body: "Fixes #102",
              user: { login: "maintainer", type: "User" },
              draft: true,
            },
          ],
        }),
      },
      issues: {
        get: async ({ issue_number }) => ({
          data: { number: issue_number, state: "open", labels: [] },
        }),
      },
      actions: {
        getWorkflowRun: async () => ({ data: { workflow_id: 1 } }),
        listWorkflowRuns: async () => ({ data: { workflow_runs: [] } }),
      },
    },
    graphql: async () => ({
      repository: {
        issues: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [
            {
              number: 101,
              labels: { nodes: [] },
              issueFieldValues: {
                nodes: [
                  { name: "agent-ready", field: { name: "Work status" } },
                ],
              },
              comments: { nodes: [] },
            },
            {
              number: 102,
              labels: { nodes: [] },
              issueFieldValues: {
                nodes: [
                  { name: "agent-ready", field: { name: "Work status" } },
                ],
              },
              comments: { nodes: [] },
            },
            {
              number: 103,
              labels: { nodes: [{ name: "priority: high" }] },
              issueFieldValues: {
                nodes: [
                  { name: "agent-ready", field: { name: "Work status" } },
                ],
              },
              comments: { nodes: [] },
            },
          ],
        },
      },
    }),
  };

  await fetchCandidateQueue({
    github,
    context: { repo: { owner: "acme", repo: "demo" }, runId: 500 },
    core: { info() {} },
    env: {
      EXPLICIT_ISSUE: "",
      IS_MANUAL_DISPATCH: "false",
      MAX_CONCURRENT: "2",
      PAYLOAD_FILE: payloadFile,
    },
  });
  const allocRes = await executeCommandAsync({
    command: "allocate-wip-slots",
    workspaceDir: tmpDir,
    payloadFile,
  });
  assert.equal(allocRes.outputs["selected-issue"], "103");
  assert.equal(allocRes.outputs["slot-id"], "slot-2");

  const manualPayloadFile = path.join(tmpDir, "work-manual-input.json");
  await fetchCandidateQueue({
    github,
    context: { repo: { owner: "acme", repo: "demo" }, runId: 501 },
    core: { info() {} },
    env: {
      EXPLICIT_ISSUE: "205",
      IS_MANUAL_DISPATCH: "true",
      MAX_CONCURRENT: "2",
      PAYLOAD_FILE: manualPayloadFile,
    },
  });
  const manualRes = await executeCommandAsync({
    command: "allocate-wip-slots",
    workspaceDir: tmpDir,
    payloadFile: manualPayloadFile,
  });
  assert.equal(manualRes.outputs["selected-issue"], "205");
  assert.equal(manualRes.outputs["slot-id"], "slot-2");
});

test("agent-stage-normalize-outputs.sh emits failure-class and stage telemetry keys matching _execute-agent.yml", () => {
  const { execFileSync } = require("node:child_process");
  const tmpDir = makeTemporaryDirectory("normalize-outputs-");
  const scriptPath = path.join(__dirname, "agent-stage-normalize-outputs.sh");

  const adapterOut = path.join(tmpDir, "adapter-out.txt");
  execFileSync("bash", [scriptPath], {
    env: {
      PATH: process.env.PATH,
      GITHUB_OUTPUT: adapterOut,
      ADAPTER_STEP_OUTCOME: "success",
      ADAPTER_OUTCOME: "failure",
      ADAPTER_CLASS: "max-turns",
      ADAPTER_HANDOFF: "true",
      ADAPTER_HANDOFF_REASON: "quota",
      ADAPTER_RESETS: "2026-12-14T00:00:00Z",
      ADAPTER_TURNS: "12",
      ADAPTER_MODELS: "claude-sonnet-4-6",
      ADAPTER_CRED: "CLAUDE_CODE_OAUTH_TOKEN",
    },
  });
  const adapterText = fs.readFileSync(adapterOut, "utf8");
  assert.match(adapterText, /^outcome=failure$/mu);
  assert.match(adapterText, /^failure-class=max-turns$/mu);
  assert.match(adapterText, /^credential-resets=2026-12-14T00:00:00Z$/mu);
  assert.match(adapterText, /^turns-used=12$/mu);
  assert.match(adapterText, /^models-used=claude-sonnet-4-6$/mu);

  const claudeMissingSchemaOut = path.join(tmpDir, "claude-out.txt");
  execFileSync("bash", [scriptPath], {
    env: {
      PATH: process.env.PATH,
      GITHUB_OUTPUT: claudeMissingSchemaOut,
      CLAUDE_OUTCOME: "success",
      JSON_SCHEMA_FILE: "schema.json",
    },
  });
  const claudeText = fs.readFileSync(claudeMissingSchemaOut, "utf8");
  assert.match(claudeText, /^outcome=failure$/mu);
  assert.match(claudeText, /^failure-class=review-unposted$/mu);
});

test("review-pull-request.yml extracts selected path diffs with xargs -0 git diff instead of unsupported --pathspec-from-file", () => {
  const { execFileSync } = require("node:child_process");
  const { parseWorkflow } = require("./workflow-yaml.cjs");
  const workflowText = fs.readFileSync(
    path.join(__dirname, "../workflows/review-pull-request.yml"),
    "utf8",
  );
  const workflowDoc = parseWorkflow(workflowText);
  const extractStep = workflowDoc.jobs["resolve-pr-context"].steps.find(
    (step) => step.name === "Extract diff patches for selected paths",
  );
  assert.ok(extractStep?.run);
  assert.doesNotMatch(extractStep.run, /--pathspec-from-file/u);
  assert.match(extractStep.run, /xargs -0 -r -a "\$PATHS_FILE"/u);

  const tmpDir = makeTemporaryDirectory("pr-diff-xargs-");
  const emptyGitConfig = path.join(tmpDir, "empty.gitconfig");
  fs.writeFileSync(emptyGitConfig, "", "utf8");
  const gitEnv = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: emptyGitConfig,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  const repoDir = path.join(tmpDir, "repo");
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main"], {
    cwd: repoDir,
    env: gitEnv,
  });
  fs.writeFileSync(
    path.join(repoDir, "src/keep file.ts"),
    "export const a = 1;\n",
  );
  fs.writeFileSync(path.join(repoDir, "src/skip.ts"), "export const b = 1;\n");
  execFileSync("git", ["add", "."], { cwd: repoDir, env: gitEnv });
  execFileSync("git", ["commit", "-q", "-m", "base"], {
    cwd: repoDir,
    env: gitEnv,
  });
  const mergeBase = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: repoDir,
    env: gitEnv,
    encoding: "utf8",
  }).trim();
  fs.writeFileSync(
    path.join(repoDir, "src/keep file.ts"),
    "export const a = 2;\n",
  );
  fs.writeFileSync(path.join(repoDir, "src/skip.ts"), "export const b = 2;\n");
  execFileSync("git", ["add", "."], { cwd: repoDir, env: gitEnv });
  execFileSync("git", ["commit", "-q", "-m", "head"], {
    cwd: repoDir,
    env: gitEnv,
  });
  const headSha = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: repoDir,
    env: gitEnv,
    encoding: "utf8",
  }).trim();

  const pathsFile = path.join(tmpDir, "paths.nul");
  const patchFile = path.join(tmpDir, "selected.patch");
  fs.writeFileSync(pathsFile, Buffer.from("src/keep file.ts\0", "utf8"));
  execFileSync("bash", ["-e", "-u", "-o", "pipefail", "-c", extractStep.run], {
    cwd: repoDir,
    env: {
      ...gitEnv,
      MERGE_BASE: mergeBase,
      HEAD_SHA: headSha,
      PATHS_FILE: pathsFile,
      PATCH_FILE: patchFile,
    },
  });
  const patch = fs.readFileSync(patchFile, "utf8");
  assert.match(patch, /src\/keep file\.ts/u);
  assert.doesNotMatch(patch, /src\/skip\.ts/u);
});

test("reusable workflows never invoke .github/scripts directly from caller workspace and resolve via GITHUB_ACTION_PATH", () => {
  const { execFileSync } = require("node:child_process");
  const { parseWorkflow } = require("./workflow-yaml.cjs");
  const wfDir = path.join(__dirname, "../workflows");
  for (const entry of fs.readdirSync(wfDir)) {
    if (!entry.endsWith(".yml")) continue;
    const content = fs.readFileSync(path.join(wfDir, entry), "utf8");
    const doc = parseWorkflow(content);
    if (!doc.on?.workflow_call) continue;
    assert.doesNotMatch(
      content,
      /(?:^|\s)(?:node|bash)\s+\.github\/scripts\//mu,
      `${entry} must invoke bundled scripts through run-automation-script or run-factory-script, never caller .github/scripts`,
    );
  }

  const tmpDir = makeTemporaryDirectory("action-path-payload-");
  const outFile = path.join(tmpDir, "out.txt");
  const payloadFile = path.join(tmpDir, "work-body-input.json");
  const automationAction = parseWorkflow(
    fs.readFileSync(
      path.join(__dirname, "../actions/run-automation-script/action.yml"),
      "utf8",
    ),
  );
  const bashStep = automationAction.runs.steps.find((s) => s.id === "bash");
  assert.ok(bashStep?.run);
  execFileSync("bash", ["-c", bashStep.run], {
    cwd: tmpDir,
    env: {
      PATH: process.env.PATH,
      GITHUB_ACTION_PATH: path.join(
        __dirname,
        "../actions/run-automation-script",
      ),
      GITHUB_OUTPUT: outFile,
      AUTOMATION_SCRIPT: "stage-workflow-payload:work-push-payload",
      NORMALIZE_INPUT: payloadFile,
      NORMALIZED_BODY_FILE: path.join(tmpDir, "body.md"),
      OUTPUT_DIR: tmpDir,
      PUSHED: "false",
    },
  });
  assert.match(fs.readFileSync(outFile, "utf8"), /^should-normalize=false$/mu);
});

test("_execute-agent.yml forwards sandbox and block-outside-reads inputs into invoke-agent-adapter", () => {
  const { parseWorkflow } = require("./workflow-yaml.cjs");
  const wf = parseWorkflow(
    fs.readFileSync(
      path.join(__dirname, "../workflows/_execute-agent.yml"),
      "utf8",
    ),
  );
  const adapterStep = Object.values(wf.jobs)
    .flatMap((j) => j.steps || [])
    .find((s) => s.id === "adapter");
  assert.ok(adapterStep?.env, "expected adapter step env");
  assert.equal(
    adapterStep.env.AUTOMATION_INVOKE_SANDBOX,
    `\${{ inputs.sandbox }}`,
  );
  assert.equal(
    adapterStep.env.AUTOMATION_INVOKE_BLOCK_OUTSIDE_READS,
    `\${{ inputs.block-outside-reads }}`,
  );

  const stageWf = parseWorkflow(
    fs.readFileSync(
      path.join(__dirname, "../workflows/run-agent-stage.yml"),
      "utf8",
    ),
  );
  const cfgStep = stageWf.jobs["resolve-stage"].steps.find(
    (s) => s.id === "config",
  );
  const switchStep = stageWf.jobs["resolve-stage"].steps.find(
    (s) => s.id === "switches",
  );
  assert.equal(cfgStep?.env?.AUTOMATION_PROVIDER, `\${{ inputs.provider }}`);
  assert.equal(cfgStep?.env?.AUTOMATION_HARNESS, `\${{ inputs.harness }}`);
  assert.match(String(switchStep?.run), /codex\|codex-cli\|openai/u);
  assert.match(String(switchStep?.run), /gemini\|gemini-cli\|google/u);
});

test("publishPrVerdict posts an advisory spec failure without failing the check, and still fails a blocking one", async () => {
  const { publishPrVerdict } = await loadEsm("automation-pr-review-ops.mjs");
  const dir = makeTemporaryDirectory("publish-verdict-advisory-");
  const commentOut = path.join(dir, "comment.md");
  fs.writeFileSync(commentOut, "verdict body", "utf8");
  const run = async (reduced) => {
    const created = [];
    const failed = [];
    await publishPrVerdict({
      github: {
        paginate: async () => [],
        rest: {
          issues: {
            listComments: () => {},
            createComment: async (args) => created.push(args),
            updateComment: async () => {},
          },
        },
      },
      context: { repo: { owner: "o", repo: "r" }, payload: {} },
      core: {
        setOutput: () => {},
        info: () => {},
        warning: () => {},
        setFailed: (message) => failed.push(message),
      },
      env: {
        REDUCED_JSON: JSON.stringify(reduced),
        CTX_RESULT: "success",
        PR_NUMBER: "7",
        COMMENT_OUT: commentOut,
        COMMENTS_FILE: "",
        HEAD_SHA: "a".repeat(40),
      },
    });
    return { created, failed };
  };
  try {
    const advisory = await run({
      codeVerdict: "skip",
      securityVerdict: "skip",
      specStatus: "fail",
      pipelineOutcome: "pass",
      shouldSetFailed: false,
      failureReasons: [],
      holdReasons: [],
      advisoryReasons: [
        "spec-verify failed criteria check (advisory: does not block)",
      ],
    });
    assert.equal(advisory.created.length, 1);
    assert.deepEqual(advisory.failed, []);

    const blocking = await run({
      codeVerdict: "skip",
      securityVerdict: "skip",
      specStatus: "fail",
      pipelineOutcome: "fail",
      shouldSetFailed: true,
      failureReasons: ["spec-verify failed criteria check"],
      holdReasons: [],
      advisoryReasons: [],
    });
    assert.equal(blocking.created.length, 1);
    assert.equal(blocking.failed.length, 1);
    assert.match(blocking.failed[0], /spec-verify failed criteria check/u);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("pr-verdict-comment-payload lists advisory spec reasons in the comment details", async () => {
  const { runPrPayloadAction } = await loadEsm("stage-pr-payloads.mjs");
  const dir = makeTemporaryDirectory("comment-advisory-");
  const payloadFile = path.join(dir, "comment-payload.json");
  try {
    runPrPayloadAction("pr-verdict-comment-payload", {
      REDUCED_JSON: JSON.stringify({
        pipelineOutcome: "pass",
        codeVerdict: "pass",
        securityVerdict: "pass",
        specStatus: "fail",
        failureReasons: [],
        holdReasons: [],
        degradedReasons: [],
        advisoryReasons: [
          "spec-verify failed criteria check (advisory: does not block)",
        ],
        findingsSummary: [],
      }),
      HEAD_SHA: "abcdef123456",
      COMMENT_PAYLOAD: payloadFile,
    });
    const payload = JSON.parse(fs.readFileSync(payloadFile, "utf8"));
    assert.equal(payload.outcome, "pass");
    assert.match(payload.summary, /spec=fail/u);
    assert.deepEqual(payload.advisoryReasons, [
      "spec-verify failed criteria check (advisory: does not block)",
    ]);
    assert.match(
      payload.detailsBody,
      /Advisory.*spec-verify failed criteria check \(advisory: does not block\)/u,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
