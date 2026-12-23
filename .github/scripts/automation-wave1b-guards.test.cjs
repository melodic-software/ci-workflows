"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { STANDARDS_DIR } = require("./trusted-list-fixture.cjs");

async function loadEsm(relPath) {
  return await import(pathToFileURL(path.join(__dirname, relPath)).href);
}

test("admission honors size:large, max-turns, exhausted attempts, cooldown, and explicit dep states", async () => {
  const admissionOps = await loadEsm("automation-admission-ops.mjs");
  const tmpDir = makeTemporaryDirectory("wave1b-admit-filters-");

  const queuePayloadFile = path.join(tmpDir, "queue-filters.json");
  const infos = [];
  await admissionOps.fetchAdmissionState({
    github: {
      rest: { pulls: { list: async () => ({ data: [] }) } },
      graphql: async () => ({
        repository: {
          issues: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                number: 10,
                author: { __typename: "User", login: "member" },
                authorAssociation: "MEMBER",
                body: "",
                labels: { nodes: [{ name: "size:large" }] },
                issueFieldValues: {
                  nodes: [
                    { name: "agent-ready", field: { name: "Work status" } },
                  ],
                },
                comments: { nodes: [] },
              },
              {
                number: 11,
                author: { __typename: "User", login: "member" },
                authorAssociation: "MEMBER",
                body: "",
                labels: { nodes: [] },
                issueFieldValues: {
                  nodes: [
                    { name: "agent-ready", field: { name: "Work status" } },
                  ],
                },
                comments: {
                  nodes: [
                    {
                      body: "<!-- automation-work-failure class=max-turns attempt=1 -->",
                      author: { __typename: "Bot", login: "github-actions" },
                    },
                  ],
                },
              },
              {
                number: 12,
                author: { __typename: "User", login: "member" },
                authorAssociation: "MEMBER",
                body: "",
                labels: { nodes: [] },
                issueFieldValues: {
                  nodes: [
                    { name: "agent-ready", field: { name: "Work status" } },
                  ],
                },
                comments: {
                  nodes: [
                    {
                      body: "<!-- automation-work-failure class=rate-limit attempt=1 next-after=2026-12-14T10:00:00Z -->",
                      author: { __typename: "Bot", login: "github-actions" },
                    },
                  ],
                },
              },
              {
                number: 13,
                author: { __typename: "User", login: "member" },
                authorAssociation: "MEMBER",
                body: "Depends on #10",
                labels: { nodes: [] },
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
    },
    context: {
      repo: { owner: "melodic-software", repo: "ci-workflows" },
      runId: 30,
    },
    core: { setOutput: () => {}, info: (m) => infos.push(m) },
    env: { PAYLOAD_FILE: queuePayloadFile, RUN_ATTEMPT: "1", STANDARDS_DIR },
    now: () => Date.parse("2026-12-13T18:00:00Z"),
  });

  const queueParsed = JSON.parse(fs.readFileSync(queuePayloadFile, "utf8"));
  assert.deepEqual(
    queueParsed.candidates.map((c) => c.number),
    [12, 13],
  );
  assert.equal(
    queueParsed.candidates[0].cooldownUntilIso,
    "2026-12-14T10:00:00Z",
  );
  assert.equal(queueParsed.candidates[1].blockedByCount, 1);
  assert.ok(infos.some((m) => /#10.*large/i.test(m)));
  assert.ok(infos.some((m) => /#11.*max-turns/i.test(m)));

  const explicitClosedDepFile = path.join(tmpDir, "explicit-closed.json");
  await admissionOps.fetchAdmissionState({
    github: {
      rest: {
        pulls: { list: async () => ({ data: [] }) },
        issues: {
          get: async ({ issue_number }) => ({
            data:
              issue_number === 20
                ? {
                    number: 20,
                    user: { type: "User", login: "member" },
                    author_association: "MEMBER",
                    state: "open",
                    body: "Depends on #1",
                    labels: [],
                  }
                : { number: 1, state: "closed", body: "", labels: [] },
          }),
          listComments: async () => ({ data: [] }),
        },
      },
      graphql: async () => ({
        repository: {
          issue: {
            number: 20,
            issueFieldValues: {
              nodes: [{ name: "agent-ready", field: { name: "Work status" } }],
            },
            comments: { nodes: [] },
          },
        },
      }),
    },
    context: {
      repo: { owner: "melodic-software", repo: "ci-workflows" },
      runId: 31,
    },
    core: { setOutput: () => {}, info: () => {} },
    env: {
      EXPLICIT_ISSUE: "20",
      IS_MANUAL_DISPATCH: "false",
      STANDARDS_DIR,
      PAYLOAD_FILE: explicitClosedDepFile,
      RUN_ATTEMPT: "1",
    },
    now: () => Date.parse("2026-12-13T18:00:00Z"),
  });
  const explicitParsed = JSON.parse(
    fs.readFileSync(explicitClosedDepFile, "utf8"),
  );
  assert.equal(explicitParsed.candidates[0].blockedByCount, 0);
});

test("publishSimplifyResult and publishTidyResult skip write APIs cleanly when OIDC broker write token is absent", async () => {
  const simplifyRun = await loadEsm("automation-simplify-run.mjs");
  const tidyOps = await loadEsm("automation-tidy-ops.mjs");
  const tmpDir = makeTemporaryDirectory("wave1b-brokerless-");
  const checkpointFile = path.join(tmpDir, "checkpoint.json");
  const wmFile = path.join(tmpDir, "wm.json");
  let writeApiCalled = false;

  const mockGithub = {
    rest: {
      pulls: {
        list: async () => {
          writeApiCalled = true;
          return { data: [] };
        },
        create: async () => {
          writeApiCalled = true;
          return { data: { number: 1 } };
        },
      },
      issues: {
        createComment: async () => {
          writeApiCalled = true;
          return { data: { id: 1 } };
        },
      },
    },
  };

  await simplifyRun.publishSimplifyResult({
    github: mockGithub,
    context: { repo: { owner: "melodic-software", repo: "ci-workflows" } },
    core: { setOutput: () => {}, info: () => {} },
    env: {
      PR_NUMBER: "42",
      PUSHED: "false",
      HAS_WRITE_TOKEN: "false",
      HEAD_SHA: "a".repeat(40),
      SIMPLIFY_OUTCOME: "clean",
      CHECKPOINT_FILE: checkpointFile,
    },
  });
  await tidyOps.publishTidyResult({
    github: mockGithub,
    context: { repo: { owner: "melodic-software", repo: "ci-workflows" } },
    core: { setOutput: () => {}, info: () => {} },
    env: {
      BASE_BRANCH: "main",
      PUSHED: "false",
      HAS_WRITE_TOKEN: "false",
      SELECTED_TARGETS: '["packages/a"]',
      TIDY_MODE: "periodic-area",
      TIDY_OUTCOME: "clean",
      TIDY_SHOULD_PUBLISH: "false",
      WATERMARKS_FILE: wmFile,
    },
    now: () => Date.parse("2026-12-13T18:00:00Z"),
  });

  assert.equal(writeApiCalled, false);
  assert.ok(fs.existsSync(wmFile));
});

test("private brokerless runs avoid forbidden pulls.list calls safely across all Wave 1B workflows", async () => {
  const admissionOps = await loadEsm("automation-admission-ops.mjs");
  const telemetryOps = await loadEsm("automation-telemetry-ops.mjs");
  const simplifyRun = await loadEsm("automation-simplify-run.mjs");
  const tidyOps = await loadEsm("automation-tidy-ops.mjs");
  const tmpDir = makeTemporaryDirectory("wave1b-private-brokerless-");

  let pullsCalled = false;
  const privateGithub = {
    rest: {
      repos: {
        get: async () => ({ data: { private: true } }),
        listCommits: async () => ({ data: [] }),
        getBranch: async () => ({ data: { commit: { sha: "a".repeat(40) } } }),
      },
      actions: {
        listWorkflowRunsForRepo: async () => ({ data: { workflow_runs: [] } }),
      },
      pulls: {
        list: async () => {
          pullsCalled = true;
          throw new Error("should not call pulls.list without PR read token");
        },
        get: async () => {
          pullsCalled = true;
          throw new Error("should not call pulls.get without PR read token");
        },
      },
    },
  };

  await assert.rejects(
    admissionOps.fetchAdmissionState({
      github: privateGithub,
      context: {
        repo: { owner: "melodic-software", repo: "private-repo" },
        runId: 1,
      },
      core: { setOutput: () => {}, info: () => {} },
      env: {
        HAS_READ_TOKEN: "false",
        STANDARDS_DIR,
        PAYLOAD_FILE: path.join(tmpDir, "admit.json"),
      },
    }),
    /Private repositories require broker-url and broker-audience/u,
  );

  await telemetryOps.collectTelemetryRuns({
    github: privateGithub,
    context: {
      repo: { owner: "melodic-software", repo: "private-repo" },
      runId: 2,
    },
    core: { setOutput: () => {}, info: () => {} },
    env: {
      HAS_READ_TOKEN: "false",
      STANDARDS_DIR,
      PAYLOAD_FILE: path.join(tmpDir, "telemetry.json"),
    },
  });

  await simplifyRun.prepareSimplifyContext({
    github: privateGithub,
    context: { repo: { owner: "melodic-software", repo: "private-repo" } },
    core: { setOutput: () => {}, info: () => {} },
    env: {
      HAS_READ_TOKEN: "false",
      RUN_ID: "3",
      RUN_ATTEMPT: "1",
      PLAN_PAYLOAD_FILE: path.join(tmpDir, "simplify-plan.json"),
    },
  });

  await tidyOps.prepareTidyContext({
    github: privateGithub,
    context: { repo: { owner: "melodic-software", repo: "private-repo" } },
    core: { setOutput: () => {}, info: () => {} },
    env: {
      HAS_READ_TOKEN: "false",
      RUN_ID: "4",
      RUN_ATTEMPT: "1",
      PLAN_PAYLOAD_FILE: path.join(tmpDir, "tidy-plan.json"),
    },
  });

  assert.equal(pullsCalled, false);
});

test("prepareBatchSimplifyContext paginates commits beyond 50 for commit-count cadence while bounding file lookups", async () => {
  const simplifyRun = await loadEsm("automation-simplify-run.mjs");
  const tmpDir = makeTemporaryDirectory("wave1b-simplify-paginated-");
  const contextFile = path.join(tmpDir, "simplify-context.json");
  const planFile = path.join(tmpDir, "simplify-plan.json");

  const page1 = Array.from({ length: 100 }, (_, i) => ({
    sha: String(i + 1).padStart(40, "0"),
    commit: {
      message: `feat: commit ${i + 1}`,
      committer: { date: "2026-12-13T12:00:00Z" },
    },
  }));
  const page2 = [
    ...Array.from({ length: 20 }, (_, i) => ({
      sha: String(101 + i).padStart(40, "0"),
      commit: {
        message: `feat: commit ${101 + i}`,
        committer: { date: "2026-12-12T10:00:00Z" },
      },
    })),
    {
      sha: "f".repeat(40),
      commit: {
        message: "chore(simplify): previous run",
        committer: { date: "2026-12-11T10:00:00Z" },
      },
    },
  ];
  let getCommitCalls = 0;

  await simplifyRun.prepareSimplifyContext({
    github: {
      rest: {
        repos: {
          listCommits: async ({ page = 1 }) => ({
            data: page === 1 ? page1 : page2,
          }),
          getCommit: async () => {
            getCommitCalls += 1;
            return {
              data: {
                files: [{ filename: "packages/automation-core/src/a.ts" }],
              },
            };
          },
        },
        pulls: { list: async () => ({ data: [] }) },
      },
    },
    context: { repo: { owner: "melodic-software", repo: "ci-workflows" } },
    core: { setOutput: () => {}, info: () => {} },
    env: {
      RUN_ID: "5",
      RUN_ATTEMPT: "1",
      CONTEXT_FILE: contextFile,
      PLAN_PAYLOAD_FILE: planFile,
    },
    now: () => Date.parse("2026-12-13T18:00:00Z"),
  });

  const plan = JSON.parse(fs.readFileSync(planFile, "utf8"));
  const ctx = JSON.parse(fs.readFileSync(contextFile, "utf8"));
  assert.equal(plan.commitsSinceLastRun, 120);
  assert.equal(plan.mergesSinceLastRun, 120);
  assert.equal(ctx.commits.length, 50);
  assert.equal(ctx.changed_files_truncated, true);
  assert.equal(getCommitCalls, 50);
});
