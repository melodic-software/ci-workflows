"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const {
  makeTemporaryDirectory,
} = require("../../scripts/temporary-directories.cjs");
const reconcile = require("./reconcile.mjs");

function createFakeCore() {
  const outputs = {};
  const infos = [];
  const summaries = [];
  let pending = {};
  const summary = {
    addHeading(text, level) {
      pending.heading = { text, level };
      return summary;
    },
    addTable(rows) {
      pending.table = rows;
      return summary;
    },
    async write() {
      summaries.push(pending);
      pending = {};
    },
  };
  return {
    outputs,
    infos,
    summaries,
    core: {
      setOutput: (key, value) => {
        outputs[key] = value;
      },
      info: (message) => {
        infos.push(message);
      },
      summary,
    },
  };
}

test("fetchState writes normalized payload JSON from GraphQL PR state", async () => {
  const dir = makeTemporaryDirectory("reconcile-fetch-");
  const payloadFile = path.join(dir, "payload.json");
  const calls = [];
  const github = {
    async graphql(query, variables) {
      calls.push({ query, variables });
      return {
        repository: {
          pullRequest: {
            id: "PR_kwDO123",
            state: "OPEN",
            isDraft: false,
            headRefOid: "abc123",
          },
        },
      };
    },
  };
  await reconcile.fetchState({
    github,
    context: { repo: { owner: "melodic-software", repo: "ci-workflows" } },
    env: {
      PR_NUMBER: "42",
      MERGE_ENABLED: "true",
      PIPELINE_OUTCOME: "pass",
      VERIFY_HOLD: "false",
      HEAD_SHA: "abc123",
      PAYLOAD_FILE: payloadFile,
    },
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].variables, {
    owner: "melodic-software",
    repo: "ci-workflows",
    number: 42,
  });
  assert.match(calls[0].query, /pullRequest\(number:\s*\$number\)/u);
  assert.match(calls[0].query, /\bmergeable\b/u);
  const written = JSON.parse(fs.readFileSync(payloadFile, "utf8"));
  assert.deepEqual(written, {
    mergeEnabled: true,
    pipelineOutcome: "pass",
    verifyHold: false,
    headSha: "abc123",
    pullRequest: {
      id: "PR_kwDO123",
      state: "OPEN",
      isDraft: false,
      headRefOid: "abc123",
    },
  });
});

test("fetchState keeps a verdict only for the base branch it was given", async () => {
  for (const [baseRef, liveBase, expected] of [
    ["feat/parent", "main", "fail"],
    ["main", "feat/parent", "fail"],
    ["main", undefined, "fail"],
    ["main", "main", "pass"],
    ["", "feat/parent", "pass"],
  ]) {
    const dir = makeTemporaryDirectory("reconcile-base-");
    const payloadFile = path.join(dir, "payload.json");
    const calls = [];
    await reconcile.fetchState({
      github: {
        async graphql(query) {
          calls.push(query);
          return {
            repository: {
              pullRequest: { id: "PR_1", state: "OPEN", baseRefName: liveBase },
            },
          };
        },
      },
      context: { repo: { owner: "melodic-software", repo: "ci-workflows" } },
      env: {
        PR_NUMBER: "42",
        MERGE_ENABLED: "true",
        PIPELINE_OUTCOME: "pass",
        HEAD_SHA: "abc123",
        BASE_REF: baseRef,
        PAYLOAD_FILE: payloadFile,
      },
    });
    assert.match(calls[0], /\bbaseRefName\b/u);
    const written = JSON.parse(fs.readFileSync(payloadFile, "utf8"));
    assert.equal(
      written.pipelineOutcome,
      expected,
      `${baseRef} -> ${liveBase}`,
    );
  }
});

test("the merge step passes the caller's checked base branch, else the event's", () => {
  const action = fs.readFileSync(path.join(__dirname, "action.yml"), "utf8");
  const fetchStep = action.slice(
    action.indexOf("- name: Fetch PR auto-merge state via GraphQL"),
    action.indexOf("- name: Evaluate auto-merge eligibility"),
  );
  assert.match(fetchStep, /^ {8}BASE_REF: ""$/mu);
  assert.match(
    fetchStep,
    /^ {8}OPTIONS_JSON: \$\{\{ inputs\.options-json \}\}$/mu,
  );
  const workflow = fs.readFileSync(
    path.join(__dirname, "../../workflows/merge-pull-request.yml"),
    "utf8",
  );
  const reconcileStep = workflow.slice(
    workflow.indexOf("- name: Reconcile auto-merge state"),
    workflow.indexOf("- name: Publish merge trace telemetry"),
  );
  assert.match(reconcileStep, /"base-ref":\{7\}/u);
  assert.match(
    reconcileStep,
    /toJSON\(steps\.opts\.outputs\.base-ref \|\| github\.event\.pull_request\.base\.ref\)/u,
  );
  assert.match(workflow, /resolve-workflow-options[\s\S]*?"base-ref":""/u);
});

test("the merge step fails when it has no base branch to check against", () => {
  const workflow = fs.readFileSync(
    path.join(__dirname, "../../workflows/merge-pull-request.yml"),
    "utf8",
  );
  const reconcileStep = workflow.slice(
    workflow.indexOf("- name: Reconcile auto-merge state"),
    workflow.indexOf("- name: Publish merge trace telemetry"),
  );
  assert.match(
    reconcileStep,
    /"pipeline-outcome":\{2\}[\s\S]*?toJSON\(\(steps\.opts\.outputs\.base-ref \|\| github\.event\.pull_request\.base\.ref\) && inputs\.pipeline-outcome \|\| 'fail'\)/u,
  );
  const reportStep = workflow.slice(
    workflow.indexOf("- name: Report a missing base branch"),
    workflow.indexOf("- name: Reconcile auto-merge state"),
  );
  assert.match(
    reportStep,
    /^ {8}if: \$\{\{ steps\.gate\.outputs\.enabled == 'true' && steps\.broker\.outputs\.skip-status == '' && steps\.mint\.outputs\.skip-status != 'skipped-kill-switch' && !\(steps\.opts\.outputs\.base-ref \|\| github\.event\.pull_request\.base\.ref\) \}\}$/mu,
  );
  assert.match(reportStep, /^ {8}shell: bash$/mu);
  assert.match(reportStep, /::notice::No base branch was given/u);
});

test("merge-pull-request.yml preflight skips cleanly with a notice when broker-url or broker-audience is empty", () => {
  const { parseWorkflow } = require("../../scripts/workflow-yaml.cjs");
  const workflow = fs.readFileSync(
    path.join(__dirname, "../../workflows/merge-pull-request.yml"),
    "utf8",
  );
  const doc = parseWorkflow(workflow);
  const job = doc.jobs["merge-pull-request"];
  assert.match(
    String(job.outputs?.["auto-merge-status"] ?? ""),
    /steps\.broker\.outputs\.skip-status/u,
  );
  assert.match(
    String(job.outputs?.["auto-merge-reason"] ?? ""),
    /steps\.broker\.outputs\.skip-reason/u,
  );
  const brokerStep = job.steps.find((s) => s.id === "broker");
  assert.ok(brokerStep?.run, "expected broker preflight step");
  assert.equal(
    brokerStep.if,
    `\${{ steps.gate.outputs.enabled == 'true' && (steps.opts.outputs.broker-url == '' || steps.opts.outputs.broker-audience == '') }}`,
  );
  const mintStep = job.steps.find((s) => s.id === "mint");
  assert.equal(
    mintStep.if,
    `\${{ steps.gate.outputs.enabled == 'true' && steps.broker.outputs.skip-status == '' }}`,
  );
  const reconcileStep = job.steps.find((s) => s.id === "reconcile");
  assert.equal(
    reconcileStep.if,
    `\${{ steps.gate.outputs.enabled == 'true' && steps.broker.outputs.skip-status == '' && steps.mint.outputs.skip-status != 'skipped-kill-switch' }}`,
  );

  for (const [brokerUrl, brokerAudience, expectedReason] of [
    ["", "https://broker.example", "missing-broker-url"],
    ["", "", "missing-broker-url"],
    ["https://broker.example", "", "missing-broker-audience"],
  ]) {
    const dir = makeTemporaryDirectory("merge-broker-preflight-");
    const output = path.join(dir, "output");
    const summary = path.join(dir, "summary");
    fs.writeFileSync(output, "");
    fs.writeFileSync(summary, "");
    const stdout = execFileSync(
      "bash",
      ["-e", "-u", "-o", "pipefail", "-c", brokerStep.run],
      {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          GITHUB_OUTPUT: output,
          GITHUB_STEP_SUMMARY: summary,
          PR_NUMBER: "42",
          BROKER_URL: brokerUrl,
          BROKER_AUDIENCE: brokerAudience,
        },
      },
    );
    assert.match(stdout, /::notice::/u);
    const outText = fs.readFileSync(output, "utf8");
    assert.match(outText, /^skip-status=skipped$/mu);
    assert.match(outText, new RegExp(`^skip-reason=${expectedReason}$`, "mu"));
    assert.match(
      fs.readFileSync(summary, "utf8"),
      new RegExp(expectedReason, "u"),
    );
  }
});

test("arm enables auto-merge and records enabledAt in summary", async () => {
  const { core, outputs, summaries } = createFakeCore();
  const seen = [];
  const github = {
    async graphql(query, variables) {
      seen.push({ query, variables });
      return {
        enablePullRequestAutoMerge: {
          pullRequest: {
            id: "PR_1",
            autoMergeRequest: { enabledAt: "2026-12-09T18:00:00Z" },
          },
        },
      };
    },
  };
  await reconcile.arm({
    github,
    core,
    env: {
      PR_NUMBER: "7",
      HEAD_SHA: "deadbeef",
      MUTATION_INPUT: JSON.stringify({
        pullRequestId: "PR_1",
        expectedHeadOid: "deadbeef",
      }),
    },
  });
  assert.equal(outputs["auto-merge-status"], "armed");
  assert.match(seen[0].query, /enablePullRequestAutoMerge/u);
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0].heading.text, "Auto-Merge: PR #7");
  assert.deepEqual(summaries[0].table.at(-1), [
    "Detail",
    "2026-12-09T18:00:00Z",
  ]);
});

test("arm downgrades clean/unstable status errors to skipped without throwing", async () => {
  const { core, outputs, infos, summaries } = createFakeCore();
  const github = {
    async graphql() {
      throw new Error("Pull request is in clean status\n|retry");
    },
  };
  await reconcile.arm({
    github,
    core,
    env: {
      PR_NUMBER: "9",
      HEAD_SHA: "cafebabe",
      MUTATION_INPUT: JSON.stringify({
        pullRequestId: "PR_9",
        expectedHeadOid: "cafebabe",
      }),
    },
  });
  assert.equal(outputs["auto-merge-status"], "skipped");
  assert.equal(infos.length, 1);
  assert.match(infos[0], /Pull request is in clean status retry/u);
  assert.equal(summaries.length, 1);
  assert.deepEqual(summaries[0].table[1], ["Status", "`skipped`"]);
});

test("disarm downgrades integration permission errors to skipped without throwing", async () => {
  const { core, outputs, infos, summaries } = createFakeCore();
  const github = {
    async graphql() {
      throw new Error("Resource not accessible by integration\n|human-armed");
    },
  };
  await reconcile.disarm({
    github,
    core,
    env: {
      PR_NUMBER: "10",
      HEAD_SHA: "cafebabe",
      AUTO_MERGE_REASON: "security review escalated",
      MUTATION_INPUT: JSON.stringify({ pullRequestId: "PR_10" }),
    },
  });
  assert.equal(outputs["auto-merge-status"], "skipped");
  assert.equal(infos.length, 1);
  assert.match(infos[0], /Resource not accessible by integration human-armed/u);
  assert.equal(summaries.length, 1);
  assert.deepEqual(summaries[0].table[1], ["Status", "`skipped`"]);
});

test("arm writes sanitized failure summary and rethrows unexpected GraphQL errors", async () => {
  const { core, outputs, summaries } = createFakeCore();
  const github = {
    async graphql() {
      throw new Error("Resource not accessible\n|by integration");
    },
  };
  await assert.rejects(
    reconcile.arm({
      github,
      core,
      env: {
        PR_NUMBER: "11",
        HEAD_SHA: "01234567",
        MUTATION_INPUT: JSON.stringify({
          pullRequestId: "PR_11",
          expectedHeadOid: "01234567",
        }),
      },
    }),
    /Resource not accessible/u,
  );
  assert.equal(outputs["auto-merge-status"], undefined);
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0].heading.text, "Auto-Merge Failed: PR #11");
  assert.deepEqual(summaries[0].table[1], [
    "`failed`",
    "Resource not accessible by integration",
  ]);
});

test("enqueue, merge, dequeue, and disarm set expected statuses and summaries", async () => {
  const cases = [
    {
      fn: "enqueue",
      mutation: /enqueuePullRequest/u,
      response: { enqueuePullRequest: { mergeQueueEntry: { id: "MQE_1" } } },
      expectedStatus: "enqueued",
      heading: "Merge Queue Enqueued: PR #12",
      lastRow: ["Entry", "MQE_1"],
    },
    {
      fn: "merge",
      mutation: /mergePullRequest/u,
      response: {
        mergePullRequest: { pullRequest: { id: "PR_12", merged: true } },
      },
      expectedStatus: "merged",
      heading: "Squash-Merged: PR #12",
      lastRow: ["Head SHA", "`abcd1234`"],
    },
    {
      fn: "dequeue",
      mutation: /dequeuePullRequest/u,
      response: { dequeuePullRequest: { mergeQueueEntry: { id: "MQE_1" } } },
      expectedStatus: "dequeued",
      heading: "Merge Queue Dequeued: PR #12",
      lastRow: ["Reason", "verify hold"],
    },
    {
      fn: "disarm",
      mutation: /disablePullRequestAutoMerge/u,
      response: {
        disablePullRequestAutoMerge: { pullRequest: { number: 12 } },
      },
      expectedStatus: "disarmed",
      heading: "Auto-Merge Disarmed: PR #12",
      lastRow: ["Reason", "verify hold"],
    },
  ];
  for (const item of cases) {
    const { core, outputs, summaries } = createFakeCore();
    let seenQuery = "";
    const github = {
      async graphql(query) {
        seenQuery = query;
        return item.response;
      },
    };
    await reconcile[item.fn]({
      github,
      core,
      env: {
        PR_NUMBER: "12",
        HEAD_SHA: "abcd1234",
        AUTO_MERGE_REASON: "verify\n|hold",
        MUTATION_INPUT: JSON.stringify({ pullRequestId: "PR_12" }),
      },
    });
    assert.match(seenQuery, item.mutation);
    assert.equal(outputs["auto-merge-status"], item.expectedStatus);
    assert.equal(summaries[0].heading.text, item.heading);
    assert.deepEqual(summaries[0].table.at(-1), item.lastRow);
  }
});

test("enqueue, merge, dequeue, and disarm write failure summary and rethrow on error", async () => {
  for (const [fn, expectedHeading] of [
    ["enqueue", "Merge Queue Enqueue Failed: PR #13"],
    ["merge", "Squash-Merge Failed: PR #13"],
    ["dequeue", "Merge Queue Dequeue Failed: PR #13"],
    ["disarm", "Auto-Merge Disarm Failed: PR #13"],
  ]) {
    const { core, summaries } = createFakeCore();
    const github = {
      async graphql() {
        throw new Error("boom\n|err");
      },
    };
    await assert.rejects(
      reconcile[fn]({
        github,
        core,
        env: {
          PR_NUMBER: "13",
          HEAD_SHA: "12345678",
          MUTATION_INPUT: JSON.stringify({ pullRequestId: "PR_13" }),
        },
      }),
      /boom/u,
    );
    assert.equal(summaries.length, 1);
    assert.equal(summaries[0].heading.text, expectedHeading);
    assert.deepEqual(summaries[0].table[1], ["`failed`", "boom err"]);
  }
});

test("fetchState output round-trips through evaluate-auto-merge to arm, enqueue, and merge mutations", async () => {
  const { executeCommand } = await import("../run-automation-core/cli.ts");
  const repoRoot = path.resolve(__dirname, "../../..");
  const headSha = "c".repeat(40);

  for (const scenario of [
    {
      name: "arm when BLOCKED",
      mergeStateStatus: "BLOCKED",
      mergeQueue: null,
      flag: "should-enable",
      fn: "arm",
      mutationPattern: /enablePullRequestAutoMerge/u,
      expectedStatus: "armed",
      graphqlReply: {
        enablePullRequestAutoMerge: {
          pullRequest: {
            id: "PR_rt",
            autoMergeRequest: { enabledAt: "2026-12-15T10:00:00Z" },
          },
        },
      },
    },
    {
      name: "enqueue when CLEAN with merge queue",
      mergeStateStatus: "CLEAN",
      mergeQueue: { id: "MQ_rt" },
      flag: "should-enqueue",
      fn: "enqueue",
      mutationPattern: /enqueuePullRequest/u,
      expectedStatus: "enqueued",
      graphqlReply: {
        enqueuePullRequest: { mergeQueueEntry: { id: "MQE_rt" } },
      },
    },
    {
      name: "merge when CLEAN without merge queue",
      mergeStateStatus: "CLEAN",
      mergeQueue: null,
      flag: "should-merge",
      fn: "merge",
      mutationPattern: /mergePullRequest/u,
      expectedStatus: "merged",
      graphqlReply: {
        mergePullRequest: { pullRequest: { id: "PR_rt", merged: true } },
      },
    },
  ]) {
    const dir = makeTemporaryDirectory("reconcile-roundtrip-");
    const payloadFile = path.join(dir, "payload.json");
    await reconcile.fetchState({
      github: {
        async graphql() {
          return {
            repository: {
              pullRequest: {
                id: "PR_rt",
                state: "OPEN",
                isDraft: false,
                isCrossRepository: false,
                headRefOid: headSha,
                mergeable: "MERGEABLE",
                mergeStateStatus: scenario.mergeStateStatus,
                isInMergeQueue: false,
                mergeQueue: scenario.mergeQueue,
                headRepository: {
                  nameWithOwner: "melodic-software/ci-workflows",
                },
                baseRepository: {
                  nameWithOwner: "melodic-software/ci-workflows",
                },
                autoMergeRequest: null,
                labels: { pageInfo: { hasNextPage: false }, nodes: [] },
                reviewThreads: {
                  totalCount: 0,
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [],
                },
              },
            },
          };
        },
      },
      context: { repo: { owner: "melodic-software", repo: "ci-workflows" } },
      env: {
        PR_NUMBER: "42",
        MERGE_ENABLED: "true",
        PIPELINE_OUTCOME: "pass",
        VERIFY_HOLD: "false",
        HEAD_SHA: headSha,
        PAYLOAD_FILE: payloadFile,
      },
    });

    const evalRes = executeCommand({
      command: "evaluate-auto-merge",
      workspaceDir: repoRoot,
      payloadFile,
    });
    assert.equal(evalRes.outputs[scenario.flag], "true", scenario.name);

    const seen = [];
    const { core, outputs } = createFakeCore();
    await reconcile[scenario.fn]({
      github: {
        async graphql(query, variables) {
          seen.push({ query, variables });
          return scenario.graphqlReply;
        },
      },
      core,
      env: {
        PR_NUMBER: "42",
        HEAD_SHA: headSha,
        MUTATION_INPUT: evalRes.outputs["mutation-input-json"],
      },
    });
    assert.equal(outputs["auto-merge-status"], scenario.expectedStatus);
    assert.match(seen[0].query, scenario.mutationPattern);
    assert.deepEqual(seen[0].variables, {
      pullRequestId: "PR_rt",
      expectedHeadOid: headSha,
    });
  }
});

test("preflight.sh skips missing token and fork PRs and proceeds otherwise", () => {
  const preflight = path.join(__dirname, "preflight.sh");
  const runPreflight = (env) => {
    const dir = makeTemporaryDirectory("reconcile-preflight-");
    const output = path.join(dir, "output");
    const summary = path.join(dir, "summary");
    fs.writeFileSync(output, "");
    fs.writeFileSync(summary, "");
    execFileSync("bash", [preflight], {
      env: {
        PATH: process.env.PATH,
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: summary,
        PR_NUMBER: "42",
        BASE_REF: "main",
        ...env,
      },
    });
    return {
      outputs: Object.fromEntries(
        fs
          .readFileSync(output, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => line.split(/=(.*)/su).slice(0, 2)),
      ),
      summary: fs.readFileSync(summary, "utf8"),
    };
  };

  const noToken = runPreflight({ GH_TOKEN: "", IS_FORK: "false" });
  assert.deepEqual(noToken.outputs, {
    proceed: "false",
    "auto-merge-status": "skipped",
    "auto-merge-reason": "no-auto-merge-token",
  });
  assert.match(noToken.summary, /no-auto-merge-token/u);

  const fork = runPreflight({ GH_TOKEN: "tok", IS_FORK: "true" });
  assert.deepEqual(fork.outputs, {
    proceed: "false",
    "auto-merge-status": "skipped",
    "auto-merge-reason": "fork-pr",
  });
  assert.match(fork.summary, /fork-pr/u);

  const ok = runPreflight({ GH_TOKEN: "tok", IS_FORK: "false" });
  assert.deepEqual(ok.outputs, { proceed: "true" });
});

test("resolve-status.sh selects the first non-empty status in precedence order", () => {
  const resolveStatus = path.join(__dirname, "resolve-status.sh");
  const runResolve = (env) => {
    const dir = makeTemporaryDirectory("reconcile-status-");
    const output = path.join(dir, "output");
    fs.writeFileSync(output, "");
    execFileSync("bash", [resolveStatus], {
      env: { PATH: process.env.PATH, GITHUB_OUTPUT: output, ...env },
    });
    return fs.readFileSync(output, "utf8").trim();
  };

  assert.equal(runResolve({}), "status=skipped");
  assert.equal(
    runResolve({ PREFLIGHT_STATUS: "skipped", EVAL_STATUS: "already-armed" }),
    "status=already-armed",
  );
  assert.equal(
    runResolve({ EVAL_STATUS: "already-armed", MERGE_STATUS: "merged" }),
    "status=merged",
  );
  assert.equal(
    runResolve({ ARM_STATUS: "armed", MERGE_STATUS: "merged" }),
    "status=armed",
  );
});

test("dequeue posts idempotent sticky diagnostic when needs-human unblock comment is on a superseded SHA and never removes the label", async () => {
  const dir = makeTemporaryDirectory("reconcile-stale-hold-");
  const payloadFile = path.join(dir, "payload.json");
  fs.writeFileSync(
    payloadFile,
    JSON.stringify({
      pullRequest: {
        labels: { nodes: [{ name: "needs-human" }] },
      },
    }),
    "utf8",
  );

  const headSha = "a6fad6fc8d5d2a44a3a4c8b0f399021a2e8299ba";
  const staleSha = "c1c26319b3e2";
  const unblockComment = {
    id: 101,
    user: { login: "melodic-automation-lanes[bot]", type: "Bot" },
    body: [
      "<!-- automation-unblock-pull-request -->",
      `<!-- automation-unblock-pull-request:v1 status=needs-human round=1 sha=${staleSha} -->`,
      `### PR Unblock: needs-human (round 1/3) (\`${staleSha.slice(0, 7)}\`)`,
    ].join("\n"),
  };

  const created = [];
  const updated = [];
  let removeLabelCalls = 0;
  const comments = [unblockComment];
  const github = {
    async graphql() {
      return { dequeuePullRequest: { mergeQueueEntry: { id: "MQE_stale" } } };
    },
    async paginate(fn) {
      return (await fn()).data;
    },
    rest: {
      issues: {
        async listComments() {
          return { data: [...comments] };
        },
        async createComment(args) {
          created.push(args);
          const next = {
            id: 202,
            user: { login: "melodic-automation-lanes[bot]", type: "Bot" },
            body: args.body,
          };
          comments.push(next);
          return { data: next };
        },
        async updateComment(args) {
          updated.push(args);
          return { data: { id: args.comment_id, body: args.body } };
        },
        async removeLabel() {
          removeLabelCalls += 1;
        },
      },
    },
  };

  const first = createFakeCore();
  await reconcile.dequeue({
    github,
    context: {
      repo: { owner: "melodic-software", repo: "claude-code-plugins" },
    },
    core: first.core,
    env: {
      PR_NUMBER: "22672",
      HEAD_SHA: headSha,
      AUTO_MERGE_REASON: "Human-hold label present on pull request",
      MUTATION_INPUT: JSON.stringify({ pullRequestId: "PR_22672" }),
      PAYLOAD_FILE: payloadFile,
    },
  });

  assert.equal(first.outputs["auto-merge-status"], "dequeued");
  assert.equal(removeLabelCalls, 0);
  assert.equal(created.length, 1);
  assert.equal(updated.length, 0);
  assert.match(created[0].body, /<!-- automation-merge-stale-hold -->/u);
  assert.match(
    created[0].body,
    /<!-- automation-merge-stale-hold:v1 label=needs-human stale_sha=c1c26319b3e2 head_sha=a6fad6fc8d5d -->/u,
  );
  assert.match(created[0].body, /needs-human/u);
  assert.match(created[0].body, /c1c2631/u);
  assert.match(created[0].body, /a6fad6f/u);

  const second = createFakeCore();
  await reconcile.dequeue({
    github,
    context: {
      repo: { owner: "melodic-software", repo: "claude-code-plugins" },
    },
    core: second.core,
    env: {
      PR_NUMBER: "22672",
      HEAD_SHA: headSha,
      AUTO_MERGE_REASON: "Human-hold label present on pull request",
      MUTATION_INPUT: JSON.stringify({ pullRequestId: "PR_22672" }),
      PAYLOAD_FILE: payloadFile,
    },
  });

  assert.equal(created.length, 1);
  assert.equal(updated.length, 1);
  assert.equal(updated[0].comment_id, 202);
  assert.equal(removeLabelCalls, 0);
});

test("dequeue posts no stale-SHA diagnostic for current-SHA needs-human, untrusted comments, or non-needs-human holds", async () => {
  const headSha = "a6fad6fc8d5d2a44a3a4c8b0f399021a2e8299ba";
  const cases = [
    {
      name: "current-SHA needs-human",
      labels: ["needs-human"],
      comments: [
        {
          id: 1,
          user: { login: "melodic-automation-lanes[bot]", type: "Bot" },
          body: "<!-- automation-unblock-pull-request -->\n<!-- automation-unblock-pull-request:v1 status=needs-human round=1 sha=a6fad6fc8d5d -->",
        },
      ],
    },
    {
      name: "untrusted user forged marker",
      labels: ["needs-human"],
      comments: [
        {
          id: 2,
          user: { login: "outside-actor", type: "User" },
          body: "<!-- automation-unblock-pull-request -->\n<!-- automation-unblock-pull-request:v1 status=needs-human round=1 sha=c1c26319b3e2 -->",
        },
      ],
    },
    {
      name: "do-not-merge without needs-human",
      labels: ["do-not-merge"],
      comments: [
        {
          id: 3,
          user: { login: "melodic-automation-lanes[bot]", type: "Bot" },
          body: "<!-- automation-unblock-pull-request -->\n<!-- automation-unblock-pull-request:v1 status=needs-human round=1 sha=c1c26319b3e2 -->",
        },
      ],
    },
    {
      name: "human-applied needs-human with no unblock comment",
      labels: ["needs-human"],
      comments: [],
    },
  ];

  for (const item of cases) {
    const dir = makeTemporaryDirectory("reconcile-no-stale-");
    const payloadFile = path.join(dir, "payload.json");
    fs.writeFileSync(
      payloadFile,
      JSON.stringify({
        pullRequest: {
          labels: { nodes: item.labels.map((name) => ({ name })) },
        },
      }),
      "utf8",
    );
    let commentWrites = 0;
    const { core, outputs } = createFakeCore();
    await reconcile.dequeue({
      github: {
        async graphql() {
          return { dequeuePullRequest: { mergeQueueEntry: { id: "MQE_1" } } };
        },
        async paginate(fn) {
          return (await fn()).data;
        },
        rest: {
          issues: {
            async listComments() {
              return { data: item.comments };
            },
            async createComment() {
              commentWrites += 1;
            },
            async updateComment() {
              commentWrites += 1;
            },
          },
        },
      },
      context: { repo: { owner: "melodic-software", repo: "ci-workflows" } },
      core,
      env: {
        PR_NUMBER: "42",
        HEAD_SHA: headSha,
        AUTO_MERGE_REASON: "Human-hold label present on pull request",
        MUTATION_INPUT: JSON.stringify({ pullRequestId: "PR_42" }),
        PAYLOAD_FILE: payloadFile,
      },
    });
    assert.equal(outputs["auto-merge-status"], "dequeued", item.name);
    assert.equal(commentWrites, 0, item.name);
  }
});

test("dequeue keeps auto-merge-status dequeued when stale-hold comment upsert fails", async () => {
  const dir = makeTemporaryDirectory("reconcile-stale-warn-");
  const payloadFile = path.join(dir, "payload.json");
  fs.writeFileSync(
    payloadFile,
    JSON.stringify({
      pullRequest: { labels: { nodes: [{ name: "needs-human" }] } },
    }),
    "utf8",
  );
  const warnings = [];
  const { core, outputs } = createFakeCore();
  core.warning = (msg) => warnings.push(msg);

  await reconcile.dequeue({
    github: {
      async graphql() {
        return { dequeuePullRequest: { mergeQueueEntry: { id: "MQE_warn" } } };
      },
      async paginate() {
        throw new Error("API 500");
      },
      rest: {
        issues: {
          async listComments() {
            throw new Error("API 500");
          },
        },
      },
    },
    context: { repo: { owner: "melodic-software", repo: "ci-workflows" } },
    core,
    env: {
      PR_NUMBER: "55",
      HEAD_SHA: "a6fad6fc8d5d2a44a3a4c8b0f399021a2e8299ba",
      AUTO_MERGE_REASON: "Human-hold label present on pull request",
      MUTATION_INPUT: JSON.stringify({ pullRequestId: "PR_55" }),
      PAYLOAD_FILE: payloadFile,
    },
  });

  assert.equal(outputs["auto-merge-status"], "dequeued");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /API 500/u);
});

test("reconcile-auto-merge action dequeue step passes context and PAYLOAD_FILE", () => {
  const action = fs.readFileSync(path.join(__dirname, "action.yml"), "utf8");
  const dequeueStep = action.slice(
    action.indexOf("- name: Dequeue PR from merge queue"),
    action.indexOf("- name: Disarm native squash auto-merge"),
  );
  assert.match(
    dequeueStep,
    /PAYLOAD_FILE:\s*\$\{\{\s*runner\.temp\s*\}\}\/auto-merge-payload\.json/u,
  );
  assert.match(
    dequeueStep,
    /\.dequeue\(\{\s*github,\s*context,\s*core,\s*env:\s*process\.env\s*\}\)/u,
  );
});

test("fetchState + evaluate-auto-merge round-trip keeps clean queued PRs in merge queue on UNKNOWN mergeability or disabled merge", async () => {
  const { executeCommand } = await import("../run-automation-core/cli.ts");
  const repoRoot = path.resolve(__dirname, "../../..");
  const headSha = "d".repeat(40);

  for (const scenario of [
    {
      name: "queued clean PR with UNKNOWN mergeability",
      mergeEnabled: "true",
      pipelineOutcome: "pass",
      mergeable: "UNKNOWN",
      mergeStateStatus: "UNKNOWN",
      labels: [],
      expectedDequeue: "false",
      expectedDisable: "false",
      expectedStatus: "already-queued",
    },
    {
      name: "queued clean PR when mergeEnabled is false",
      mergeEnabled: "false",
      pipelineOutcome: "pass",
      mergeable: "MERGEABLE",
      mergeStateStatus: "CLEAN",
      labels: [],
      expectedDequeue: "false",
      expectedDisable: "false",
      expectedStatus: "already-queued",
    },
    {
      name: "queued PR with active do-not-merge hold label on current head SHA",
      mergeEnabled: "true",
      pipelineOutcome: "pass",
      mergeable: "MERGEABLE",
      mergeStateStatus: "CLEAN",
      labels: [{ name: "do-not-merge" }],
      expectedDequeue: "true",
      expectedDisable: "true",
      expectedStatus: "dequeue",
    },
  ]) {
    const dir = makeTemporaryDirectory("reconcile-single-owner-");
    const payloadFile = path.join(dir, "payload.json");
    await reconcile.fetchState({
      github: {
        async graphql() {
          return {
            repository: {
              pullRequest: {
                id: "PR_so",
                state: "OPEN",
                isDraft: false,
                isCrossRepository: false,
                headRefOid: headSha,
                baseRefName: "main",
                mergeable: scenario.mergeable,
                mergeStateStatus: scenario.mergeStateStatus,
                isInMergeQueue: true,
                mergeQueue: { id: "MQ_so" },
                headRepository: {
                  nameWithOwner: "melodic-software/ci-workflows",
                },
                baseRepository: {
                  nameWithOwner: "melodic-software/ci-workflows",
                },
                autoMergeRequest: { enabledAt: "2026-12-21T00:00:00Z" },
                labels: {
                  pageInfo: { hasNextPage: false },
                  nodes: scenario.labels,
                },
                reviewThreads: {
                  totalCount: 0,
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [],
                },
              },
            },
          };
        },
      },
      context: { repo: { owner: "melodic-software", repo: "ci-workflows" } },
      env: {
        PR_NUMBER: "77",
        MERGE_ENABLED: scenario.mergeEnabled,
        PIPELINE_OUTCOME: scenario.pipelineOutcome,
        VERIFY_HOLD: "false",
        HEAD_SHA: headSha,
        BASE_REF: "main",
        PAYLOAD_FILE: payloadFile,
      },
    });

    const evalRes = executeCommand({
      command: "evaluate-auto-merge",
      workspaceDir: repoRoot,
      payloadFile,
    });
    assert.equal(
      evalRes.outputs["should-dequeue"],
      scenario.expectedDequeue,
      scenario.name,
    );
    assert.equal(
      evalRes.outputs["should-disable"],
      scenario.expectedDisable,
      scenario.name,
    );
    assert.equal(
      evalRes.outputs["auto-merge-status"],
      scenario.expectedStatus,
      scenario.name,
    );
  }
});
