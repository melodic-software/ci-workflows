"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const reconcile = require("../actions/reconcile-auto-merge/reconcile.mjs");

async function loadEsm(relPath) {
  return await import(pathToFileURL(path.join(__dirname, relPath)).href);
}

test("automation-pr-review-ops cursor-paginates reviewThreads past 100 entries", async () => {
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

test("stage-workflow-payload stages the base owner threat model into every review context dir", async () => {
  const { stageWorkflowPayload } = await loadEsm("stage-workflow-payload.mjs");
  const tmpDir = makeTemporaryDirectory("owner-threat-model-");
  const contextDir = path.join(tmpDir, "pr-context");
  const partitionsDir = path.join(tmpDir, "pr-partitions");
  const fallback = "No owner threat model is defined on the base branch.\n";
  const stage = (source) => {
    fs.rmSync(contextDir, { recursive: true, force: true });
    fs.rmSync(partitionsDir, { recursive: true, force: true });
    fs.mkdirSync(contextDir);
    fs.mkdirSync(partitionsDir);
    stageWorkflowPayload("owner-threat-model", {
      OWNER_THREAT_MODEL_FILE: source,
      CONTEXT_DIR: contextDir,
      PARTITIONS_OUT_DIR: partitionsDir,
    });
    return [contextDir, partitionsDir].map((dir) =>
      fs.readFileSync(path.join(dir, "owner-threat-model.md"), "utf8"),
    );
  };

  const model = path.join(tmpDir, "owner-threat-model.md");
  fs.writeFileSync(model, "# Owner threat model\nPin holds are friction.\n");
  assert.deepEqual(stage(model), [
    "# Owner threat model\nPin holds are friction.\n",
    "# Owner threat model\nPin holds are friction.\n",
  ]);

  assert.deepEqual(stage(path.join(tmpDir, "absent.md")), [fallback, fallback]);

  const link = path.join(tmpDir, "linked.md");
  fs.symlinkSync(model, link);
  assert.deepEqual(stage(link), [fallback, fallback]);

  fs.rmSync(partitionsDir, { recursive: true, force: true });
  stageWorkflowPayload("owner-threat-model", {
    OWNER_THREAT_MODEL_FILE: model,
    CONTEXT_DIR: contextDir,
    PARTITIONS_OUT_DIR: partitionsDir,
  });
  assert.equal(fs.existsSync(partitionsDir), false);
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
