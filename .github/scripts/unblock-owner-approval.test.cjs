"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const {
  agentResult,
  HEAD_1,
  load,
  postWithDetails,
  round,
} = require("./automation-unblock-publish-harness.cjs");
const { runCollect } = require("./collect-unblock-context-fixtures.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const CONTRACT = "PR Check Contract";
const OWNER_FILE = "docs/review/policy.md";
const NEW_HEAD = "3".repeat(40);
const GH_STUB = `#!/usr/bin/env bash
set -euo pipefail
case "$*" in
  */contents/*) answer=config ;;
  *graphql*) answer=pull ;;
  */collaborators/*) answer=permission ;;
esac
[[ -f "$OWNER_FIXTURES/$answer.json" ]] || { echo "gh: Not Found (HTTP 404)" >&2; exit 1; }
[[ "$*" != *" -i"* ]] || printf 'HTTP/2.0 200 OK\\r\\n\\r\\n'
cat "$OWNER_FIXTURES/$answer.json"
`;

async function decide({
  files = [OWNER_FILE],
  failing = [CONTRACT],
  ownPaths,
  approved = false,
  readable = true,
  pullRequest,
}) {
  const folder = makeTemporaryDirectory("unblock-owner-");
  const write = (name, value) =>
    fs.writeFileSync(path.join(folder, `${name}.json`), JSON.stringify(value));
  fs.writeFileSync(path.join(folder, "gh"), GH_STUB, { mode: 0o755 });
  write("config", { checks: { prContract: { ownerApprovalPaths: ownPaths ?? [] } } });
  write("permission", { permission: "admin" });
  if (readable) {
    const review = {
      state: "APPROVED",
      body: "",
      lastEditedAt: null,
      author: { __typename: "User", login: "owner" },
      commit: { oid: HEAD_1 },
    };
    write("pull", {
      data: {
        repository: {
          pullRequest: {
            number: 7,
            headRefOid: HEAD_1,
            changedFiles: files.length,
            files: { nodes: files.map((file) => ({ path: file, changeType: "MODIFIED" })) },
            reviews: { nodes: approved ? [review] : [] },
          },
        },
      },
    });
  }
  const before = { ...process.env };
  Object.assign(process.env, {
    PATH: `${folder}:${process.env.PATH}`,
    OWNER_FIXTURES: folder,
    GH_API_RETRY_BASE_SECONDS: "0",
  });
  const outputs = {};
  try {
    const payload = await runCollect({
      pullRequest: { headRefOid: HEAD_1, ...pullRequest },
      rest: {
        checks: {
          listForRef: async () => ({
            data: {
              check_runs: failing.map((name) => ({
                name,
                conclusion: "failure",
                output: { summary: "failed" },
              })),
            },
          }),
        },
      },
      outputs,
      env: { PR_NUMBER: "7", UNBLOCK_ENABLED: "true", GH_TOKEN: "fixture" },
    });
    const { executeCommandAsync } = await load("../actions/run-automation-core/cli.ts");
    const decision = await executeCommandAsync({
      command: "evaluate-unblock",
      workspaceDir: folder,
      payload,
    });
    return {
      starts: decision.outputs["unblock-eligible"] === "true",
      reason: decision.outputs["unblock-reason"],
      checks: payload.failingChecks.map(({ name }) => name),
      ownerPaths: outputs["changes-owner-paths"],
    };
  } finally {
    process.env.PATH = before.PATH;
  }
}

const waits = { starts: false, reason: "Owner gate approval pending", checks: [] };
for (const [name, setup] of [
  ["only waits for the owner", {}],
  ["was approved, but its check has not run again", { approved: true }],
  ["waits under the name that a reusable workflow gives", { failing: [`Gate / ${CONTRACT}`] }],
  [
    "changes a path that its base branch lists",
    { files: ["infra/a.json"], ownPaths: ["infra/**"] },
  ],
  ["is behind its base branch", { pullRequest: { mergeStateStatus: "BEHIND" } }],
  [
    "comes from Dependabot",
    {
      pullRequest: {
        author: { __typename: "Bot", login: "dependabot" },
        mergeStateStatus: "BEHIND",
      },
    },
  ],
]) {
  test(`no unblock round starts on a pull request that ${name}`, async () => {
    assert.deepEqual(await decide(setup), { ...waits, ownerPaths: "true" });
  });
}

test("no unblock round starts when GitHub does not say whether the change waits", async () => {
  assert.deepEqual(await decide({ readable: false }), { ...waits, ownerPaths: "unknown" });
});

for (const [name, setup, checks] of [
  ["another check fails", { failing: ["Test Node", CONTRACT] }, ["Test Node"]],
  [
    "an approved commit fails another check",
    { failing: ["Test Node"], approved: true },
    ["Test Node"],
  ],
  ["it has merge conflicts", { pullRequest: { mergeable: "CONFLICTING" } }, []],
]) {
  test(`an unblock round starts on a change of the owner's paths when ${name}, without the owner's check`, async () => {
    const { starts, checks: seen, ownerPaths } = await decide(setup);
    assert.deepEqual([starts, seen, ownerPaths], [true, checks, "true"]);
  });
}

test("text of a pull request does not make its failed check look like a wait for the owner", async () => {
  const files = [
    "changes-owner-paths=true",
    "a\nchanges-owner-paths=true\n.md",
    "waits for the owner",
  ];
  const { starts, checks, ownerPaths } = await decide({ files });
  assert.deepEqual([starts, checks, ownerPaths], [true, [CONTRACT], "false"]);
});

for (const [name, env] of [
  [
    "the agent's commit",
    round(HEAD_1, 1, {
      PUSHED: "true",
      NEW_HEAD_SHA: NEW_HEAD,
      ...agentResult({ status: "fixed", summary: "repaired the test" }),
    }),
  ],
  [
    "a merge of the base branch",
    { ELIGIBLE: "false", STALE_BASE_VERDICT: "exit-synced", STALE_BASE_COMMIT_SHA: NEW_HEAD },
  ],
]) {
  test(`${name} on a change of the owner's paths is followed by a comment that asks for a new approval`, async () => {
    const comments = [];
    await postWithDetails(comments, { ...env, OLD_HEAD_SHA: HEAD_1, CHANGES_OWNER_PATHS: "true" });
    assert.equal(comments.length, 1);
    assert.match(
      comments[0].body,
      /this run pushed 333333333333, so an earlier approval has ended/u,
    );
  });

  test(`${name} on another change says nothing about the owner`, async () => {
    const comments = [];
    await postWithDetails(comments, { ...env, OLD_HEAD_SHA: HEAD_1, CHANGES_OWNER_PATHS: "false" });
    assert.ok(comments.every(({ body }) => !body.includes("owner")));
  });
}

test("a run without a new commit does not say that the approval ended", async () => {
  const comments = [];
  await postWithDetails(comments, round(HEAD_1, 1, { CHANGES_OWNER_PATHS: "true" }));
  assert.ok(comments.every(({ body }) => !body.includes("owner")));
});

for (const [name, resolution, postsComment] of [
  ["merged the base branch into a change of the owner's paths", ["exit-synced", "true"], "true"],
  ["merged the base branch into another change", ["exit-synced", "false"], "false"],
  ["found no work on a change of the owner's paths", ["exit-no-work", "true"], "false"],
  ["starts the agent on another change", ["proceed-to-agent", "false"], "true"],
]) {
  test(`a run that ${name} ${postsComment === "true" ? "gets a" : "needs no"} token to comment`, async () => {
    const { finalizeUnblockResolution } = await load("automation-unblock-ops.mjs");
    const [staleBaseVerdict, changesOwnerPaths] = resolution;
    const outputs = {};
    await finalizeUnblockResolution({
      core: {
        setOutput: (key, value) => {
          outputs[key] = value;
        },
      },
      env: {
        RESOLUTION_JSON: JSON.stringify({
          unblockEligible: "true",
          staleBaseVerdict,
          changesOwnerPaths,
        }),
      },
    });
    assert.equal(outputs["posts-comment"], postsComment);
  });
}

test("the workflow passes the owner's paths from the collector to the comment", () => {
  const read = (file) => parseWorkflow(fs.readFileSync(path.join(__dirname, "..", file), "utf8"));
  const { jobs } = read("workflows/unblock-pull-request.yml");
  const { outputs, steps } = jobs["resolve-unblock"];
  assert.match(outputs["changes-owner-paths"], /steps\.collect\.outputs\.changes-owner-paths/u);
  assert.match(outputs["posts-comment"], /steps\.finalize\.outputs\.posts-comment/u);
  assert.match(
    steps.find(({ id }) => id === "finalize").env.RESOLUTION_JSON,
    /"changesOwnerPaths":\{8\}.*toJSON\(steps\.collect\.outputs\.changes-owner-paths\)\)/u,
  );
  assert.match(
    jobs["publish-unblock"].steps.find(({ id }) => id === "mint").if,
    /needs\.resolve-unblock\.outputs\.posts-comment == 'true'/u,
  );
  const publishStep = read("actions/publish-unblock-result/action.yml").runs.steps.find(
    ({ id }) => id === "stage-publish",
  );
  assert.match(publishStep.env.CHANGES_OWNER_PATHS, /steps\.opts\.outputs\.changes-owner-paths/u);
});
