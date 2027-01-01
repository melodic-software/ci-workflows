"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const {
  reviewStatus,
  withReviewStatuses,
} = require("../actions/_review-verdict/review-status-fixture.mjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const workflowPath = path.join(__dirname, "..", "workflows", "sync-standards.yml");
const workflow = fs.readFileSync(workflowPath, "utf8");
const armingStep = Object.values(parseWorkflow(workflow).jobs)
  .flatMap((job) => job.steps ?? [])
  .find((step) => step.name === "Arm auto-merge on the sync PR");
const armActionDir = path.join(__dirname, "..", "actions", "enable-sync-automerge");
const armingScript = fs.readFileSync(path.join(armActionDir, "arm-automerge.cjs"), "utf8");
const { enableSyncAutomerge } = require(path.join(armActionDir, "arm-automerge.cjs"));

test("the arming step runs for any existing sync PR, gated on matrix.automerge", () => {
  assert.match(armingStep.if, /pull-request-number != ''/u);
  assert.doesNotMatch(armingStep.if, /pull-request-operation/u);
  assert.match(armingStep.if, /matrix\.automerge/u);
});

test("the arming step uses the target-scoped App token, not the caller's default token", () => {
  assert.equal(armingStep.uses, "$/.github/actions/enable-sync-automerge");
  assert.equal(armingStep.with.token, `\${{ steps.token.outputs.token }}`);
  assert.equal(armingStep.with.operation, `\${{ steps.cpr.outputs.pull-request-operation }}`);
  assert.equal(armingStep.with["head-sha"], `\${{ steps.cpr.outputs.pull-request-head-sha }}`);
});

test("the arming history covers every merge method's enabled event", () => {
  for (const eventType of [
    "AUTO_MERGE_ENABLED_EVENT",
    "AUTO_SQUASH_ENABLED_EVENT",
    "AUTO_REBASE_ENABLED_EVENT",
  ]) {
    assert.ok(
      armingScript.includes(eventType),
      `${eventType} must be probed; the merge method decides which one GitHub records`,
    );
  }
});

function mutationCalls(graphqlCalls) {
  return graphqlCalls.filter((call) => /enablePullRequestAutoMerge/u.test(call.query));
}

function disarmCalls(graphqlCalls) {
  return graphqlCalls.filter((call) => /disablePullRequestAutoMerge/u.test(call.query));
}

const armed = { autoMergeRequest: { enabledAt: "2026-07-22T00:00:00Z" } };

async function runArming({
  owner = "melodic-software",
  repo = "dotfiles",
  prNumber = 42,
  nodeId = "PR_kwFoo",
  operation = "none",
  headSha = "1111111111111111111111111111111111111111",
  headRefOids = [headSha],
  pullRequest = {},
  missingPullRequest = false,
  graphqlError,
  statuses = [],
  statusErrors = [],
  readErrors = [],
  disarmErrors = [],
  armErrors = [],
  retryMs,
} = {}) {
  let reads = 0;
  let readAttempts = 0;
  let disarmAttempts = 0;
  let arms = 0;
  const graphqlCalls = [];
  const sleepCalls = [];
  const warnings = [];
  const infos = [];
  const failures = [];
  const outputs = {};
  const handleDisable = () => {
    const disarmError = disarmErrors[disarmAttempts];
    disarmAttempts += 1;
    if (disarmError) throw disarmError;
    return { disablePullRequestAutoMerge: { pullRequest: { id: nodeId } } };
  };
  const handleEnable = () => {
    const armError = armErrors[arms];
    arms += 1;
    if (armError) throw armError;
    if (graphqlError) throw graphqlError;
    return {
      enablePullRequestAutoMerge: {
        pullRequest: { autoMergeRequest: { enabledAt: "2026-07-22T00:00:00Z" } },
      },
    };
  };
  const handleRead = (variables) => {
    assert.equal(variables.owner, owner);
    assert.equal(variables.repo, repo);
    assert.equal(variables.number, prNumber);
    const readError = readErrors[readAttempts];
    readAttempts += 1;
    if (readError) throw readError;
    if (missingPullRequest) return { repository: { pullRequest: null } };
    const headRefOid = headRefOids[Math.min(reads, headRefOids.length - 1)];
    reads += 1;
    return {
      repository: {
        pullRequest: {
          id: nodeId,
          headRefOid,
          autoMergeRequest: pullRequest.autoMergeRequest ?? null,
          timelineItems: {
            totalCount: 4,
            nodes: pullRequest.wasEverArmed ? [{ __typename: "AutoSquashEnabledEvent" }] : [],
          },
        },
      },
    };
  };
  let statusReads = 0;
  const github = {
    request: withReviewStatuses((sha) => {
      const statusError = statusErrors[statusReads];
      statusReads += 1;
      if (statusError) throw statusError;
      return sha === headSha ? statuses : [];
    }),
    graphql: async (query, variables) => {
      graphqlCalls.push({ query, variables });
      if (/disablePullRequestAutoMerge/u.test(query)) return handleDisable();
      if (/enablePullRequestAutoMerge/u.test(query)) return handleEnable();
      return handleRead(variables);
    },
  };
  const core = {
    info: (message) => infos.push(message),
    warning: (message) => warnings.push(message),
    setFailed: (message) => failures.push(message),
    setOutput: (name, value) => {
      outputs[name] = value;
    },
  };
  await enableSyncAutomerge({
    github,
    core,
    env: {
      OWNER: owner,
      REPO: repo,
      PR_NUMBER: String(prNumber),
      OPERATION: operation,
      HEAD_SHA: headSha,
      HEAD_RETRY_SECONDS: "0",
      ...(retryMs === undefined ? {} : { GRAPHQL_RETRY_MS: retryMs }),
    },
    sleep: async (ms) => {
      sleepCalls.push(ms);
    },
  });
  return { graphqlCalls, sleepCalls, warnings, infos, failures, outputs };
}

test("leaves a commit alone whose review is down, and arms any other", async () => {
  const down = reviewStatus("NOT reviewed: AI review is down. Review locally before merging.");
  const passed = reviewStatus("Review outcome: pass");
  for (const [statuses, arms] of [
    [[down], 0],
    [[passed, down], 1],
    [[reviewStatus(down.description, { login: "someone" })], 1],
  ]) {
    const { graphqlCalls, outputs } = await runArming({ statuses });
    assert.equal(mutationCalls(graphqlCalls).length, arms);
    assert.equal(outputs.armed, String(arms === 1));
  }
});

test("without the right to read statuses, only a commit that the sync just pushed is armed", async () => {
  const forbidden = Object.assign(new Error("Resource not accessible"), { status: 403 });
  for (const [operation, arms] of [
    ["none", 0],
    ["created", 1],
    ["updated", 1],
  ]) {
    const { graphqlCalls } = await runArming({ operation, statusErrors: [forbidden] });
    assert.equal(mutationCalls(graphqlCalls).length, arms, operation);
  }
});

test("arms auto-merge with the target PR's node id and squash merge method", async () => {
  const { graphqlCalls, infos, warnings, outputs } = await runArming();
  const mutation = graphqlCalls.at(-1);
  assert.equal(mutation.variables.pullRequestId, "PR_kwFoo");
  assert.match(mutation.query, /mergeMethod: SQUASH/u);
  assert.equal(warnings.length, 0);
  assert.equal(outputs.armed, "true");
  assert.ok(infos.some((message) => message.includes("Armed auto-merge")));
});

const newHead = "2222222222222222222222222222222222222222";

const runReplacedHead = (options) =>
  runArming({ operation: "updated", headSha: newHead, ...options });

test("a newly created PR is armed at the head the sync pushed", async () => {
  const { graphqlCalls } = await runArming({ operation: "created", headSha: newHead });
  assert.equal(disarmCalls(graphqlCalls).length, 0);
  const [mutation] = mutationCalls(graphqlCalls);
  assert.equal(mutation.variables.expectedHeadOid, newHead);
});

test("a currently armed PR with an unchanged head is left alone", async () => {
  const { graphqlCalls, infos, warnings, outputs } = await runArming({ pullRequest: armed });
  assert.equal(mutationCalls(graphqlCalls).length, 0);
  assert.equal(disarmCalls(graphqlCalls).length, 0);
  assert.equal(warnings.length, 0);
  assert.equal(outputs.armed, "true");
  assert.ok(infos.some((message) => message.includes("already armed")));
});

test("a disarmed PR with an unchanged head is not re-armed", async () => {
  const { graphqlCalls, warnings, outputs } = await runArming({
    pullRequest: { wasEverArmed: true },
  });
  assert.equal(mutationCalls(graphqlCalls).length, 0);
  assert.equal(warnings.length, 0);
  assert.equal(outputs.armed, "false");
});

test("an armed PR whose head the sync replaced is disarmed, then re-armed at the new head", async () => {
  const { graphqlCalls, warnings } = await runReplacedHead({
    pullRequest: { ...armed, wasEverArmed: true },
  });
  assert.equal(warnings.length, 0);
  const disarmIndex = graphqlCalls.findIndex((call) =>
    /disablePullRequestAutoMerge/u.test(call.query),
  );
  const armIndex = graphqlCalls.findIndex((call) => /enablePullRequestAutoMerge/u.test(call.query));
  assert.notEqual(disarmIndex, -1, "the stale arm must be dropped");
  assert.ok(disarmIndex < armIndex, "disarm must precede the re-arm");
  assert.equal(graphqlCalls[armIndex].variables.expectedHeadOid, newHead);
});

test("a disarmed PR whose head the sync replaced is re-armed at the new head", async () => {
  const { graphqlCalls } = await runReplacedHead({ pullRequest: { wasEverArmed: true } });
  assert.equal(disarmCalls(graphqlCalls).length, 0);
  const [mutation] = mutationCalls(graphqlCalls);
  assert.equal(mutation.variables.expectedHeadOid, newHead);
});

test("a failed re-arm after this run disarmed the PR fails the step", async () => {
  const { graphqlCalls, warnings, failures } = await runReplacedHead({
    pullRequest: armed,
    graphqlError: new Error("Head sha did not match"),
  });
  assert.equal(disarmCalls(graphqlCalls).length, 1);
  assert.equal(warnings.length, 0);
  assert.equal(failures.length, 1);
  assert.match(failures[0], /melodic-software\/dotfiles#42/u);
  assert.match(failures[0], /arm auto-merge failed\.$/u);
  assert.doesNotMatch(failures[0], /Head sha did not match/u);
});

test("a failed first arm of a never-armed PR only warns", async () => {
  const { warnings, failures } = await runReplacedHead({
    graphqlError: new Error("Pull request is in clean status"),
  });
  assert.equal(failures.length, 0);
  assert.equal(warnings.length, 1);
});

test("a PR with no reported head oid warns and never arms or disarms", async () => {
  const { graphqlCalls, warnings } = await runReplacedHead({
    headRefOids: [null],
    pullRequest: armed,
  });
  assert.equal(mutationCalls(graphqlCalls).length, 0);
  assert.equal(disarmCalls(graphqlCalls).length, 0);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /No head oid/u);
});

const headMismatchError = () =>
  new Error(
    "Request failed due to following response errors:\n - Failed to add PR #2191: expected head oid does not match the current head oid",
  );
const foreignHead = "3333333333333333333333333333333333333333";
const laterHead = "4444444444444444444444444444444444444444";

test("a PR whose reported head is not the sync's commit fails closed without arming or disarming", async () => {
  const { graphqlCalls, failures, warnings, outputs } = await runReplacedHead({
    headRefOids: [foreignHead],
    pullRequest: armed,
  });
  assert.equal(failures.length, 1);
  assert.match(failures[0], /foreign commit|does not match|not the/u);
  assert.equal(warnings.length, 0);
  assert.equal(outputs.armed, "false");
  assert.equal(disarmCalls(graphqlCalls).length, 0);
  assert.equal(mutationCalls(graphqlCalls).length, 0);
});

test("a head-oid mismatch that moves to a foreign commit fails closed instead of arming the foreign commit", async () => {
  const { graphqlCalls, failures, warnings, outputs } = await runReplacedHead({
    headRefOids: [newHead, laterHead],
    pullRequest: armed,
    armErrors: [headMismatchError()],
  });
  assert.equal(failures.length, 1);
  assert.match(failures[0], /foreign commit|does not match|not the/u);
  assert.equal(warnings.length, 0);
  assert.equal(outputs.armed, "false");
  assert.equal(disarmCalls(graphqlCalls).length, 1);
  const mutations = mutationCalls(graphqlCalls);
  assert.deepEqual(
    mutations.map((call) => call.variables.expectedHeadOid),
    [newHead],
  );
});

test("a transient head-oid mismatch re-reads once and re-arms when the reported head still matches pushedHeadOid", async () => {
  const { graphqlCalls, failures, warnings, infos, outputs } = await runReplacedHead({
    headRefOids: [newHead, newHead],
    pullRequest: armed,
    armErrors: [headMismatchError()],
  });
  assert.equal(failures.length, 0);
  assert.equal(warnings.length, 0);
  assert.equal(outputs.armed, "true");
  assert.equal(disarmCalls(graphqlCalls).length, 1, "disarm happens once");
  const mutations = mutationCalls(graphqlCalls);
  assert.deepEqual(
    mutations.map((call) => call.variables.expectedHeadOid),
    [newHead, newHead],
  );
  assert.ok(infos.some((message) => message.includes(`at ${newHead}`)));
});

test("a second head-oid mismatch after this run disarmed the PR fails the step", async () => {
  const { graphqlCalls, failures } = await runReplacedHead({
    headRefOids: [newHead, newHead],
    pullRequest: armed,
    armErrors: [headMismatchError(), headMismatchError()],
  });
  assert.equal(mutationCalls(graphqlCalls).length, 2, "exactly one retry");
  assert.equal(failures.length, 1);
  assert.match(failures[0], /could not re-arm/u);
  assert.doesNotMatch(failures[0], /expected head oid|#2191/u);
});

test("a second head-oid mismatch on a never-armed PR only warns", async () => {
  const { graphqlCalls, failures, warnings } = await runArming({
    operation: "created",
    headSha: newHead,
    headRefOids: [newHead, newHead],
    armErrors: [headMismatchError(), headMismatchError()],
  });
  assert.equal(mutationCalls(graphqlCalls).length, 2);
  assert.equal(failures.length, 0);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /Could not arm auto-merge/u);
});

test("any other arm error is not retried", async () => {
  const { graphqlCalls, failures } = await runReplacedHead({
    pullRequest: armed,
    armErrors: [new Error("Head sha did not match")],
  });
  assert.equal(mutationCalls(graphqlCalls).length, 1);
  assert.equal(failures.length, 1);
});

test("dry runs and real syncs never share a concurrency slot", () => {
  const block = /^concurrency:\n {2}group: (?<group>.+)\n {2}cancel-in-progress: false$/mu.exec(
    workflow,
  );
  assert.ok(block, "top-level concurrency with cancel-in-progress: false must exist");
  assert.match(block.groups.group, /inputs\.dry-run/u);
});

test("an unreadable pull request warns and does not attempt the mutation", async () => {
  const { graphqlCalls, warnings } = await runArming({ missingPullRequest: true });
  assert.equal(mutationCalls(graphqlCalls).length, 0);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /Could not read/u);
});

test("a rejected mutation (e.g. clean-status) is logged and swallowed, not thrown", async () => {
  const { warnings, outputs } = await runArming({
    graphqlError: new Error("Pull request is in clean status"),
  });
  assert.equal(warnings.length, 1);
  assert.equal(outputs.armed, "false");
  assert.match(warnings[0], /Could not arm auto-merge/u);
  assert.doesNotMatch(warnings[0], /clean status/u);
});

test("an unrelated mutation failure is also swallowed rather than failing the run", async () => {
  const { warnings } = await runArming({
    graphqlError: new Error("some other transient GraphQL error"),
  });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /Could not arm auto-merge/u);
});

const httpError = (status, message = `HTTP ${status} internal failure`) =>
  Object.assign(new Error(message), { status, response: { status } });

test("transient GraphQL HTTP 500 on read, disarm, and arm is retried with bounded backoff without leaking error text", async () => {
  const { graphqlCalls, sleepCalls, infos, warnings, failures, outputs } = await runReplacedHead({
    pullRequest: armed,
    readErrors: [httpError(500, "secret-target-payload-read")],
    disarmErrors: [httpError(502, "secret-target-payload-disarm")],
    armErrors: [
      httpError(500, "secret-target-payload-arm-1"),
      httpError(503, "secret-target-payload-arm-2"),
    ],
  });
  assert.equal(failures.length, 0);
  assert.equal(warnings.length, 0);
  assert.equal(outputs.armed, "true");
  assert.equal(disarmCalls(graphqlCalls).length, 2);
  assert.equal(mutationCalls(graphqlCalls).length, 3);
  assert.deepEqual(sleepCalls, [2000, 2000, 2000, 4000]);
  assert.doesNotMatch(infos.join("\n"), /secret-target-payload/u);
});

test("transient GraphQL HTTP 500 stops after 3 attempts and fails closed on read", async () => {
  const { graphqlCalls, sleepCalls, failures, outputs } = await runArming({
    readErrors: [httpError(500), httpError(500), httpError(500)],
  });
  assert.equal(graphqlCalls.length, 3);
  assert.deepEqual(sleepCalls, [2000, 4000]);
  assert.equal(failures.length, 1);
  assert.equal(outputs.armed, "false");
  assert.match(failures[0], /HTTP 500/u);
});

test("non-transient HTTP 422 on arm is not retried", async () => {
  const { graphqlCalls, sleepCalls, warnings } = await runArming({
    armErrors: [httpError(422, "Unprocessable Entity")],
  });
  assert.equal(mutationCalls(graphqlCalls).length, 1);
  assert.deepEqual(sleepCalls, []);
  assert.equal(warnings.length, 1);
});

test("the retry delay comes from the environment when it is a number that is not negative", async () => {
  for (const [retryMs, expected] of [
    ["10", 10],
    ["0", 0],
    ["", 2000],
    ["-1", 2000],
    ["soon", 2000],
  ]) {
    const { sleepCalls } = await runArming({ readErrors: [httpError(500)], retryMs });
    assert.deepEqual(sleepCalls, [expected], retryMs);
  }
});

test("a head that is gone on the second read keeps the first error", async () => {
  const { warnings, outputs } = await runArming({
    headRefOids: ["1111111111111111111111111111111111111111", ""],
    armErrors: [new Error("Expected head OID does not match the current head OID")],
  });
  assert.equal(outputs.armed, "false");
  assert.equal(warnings.length, 1);
});
