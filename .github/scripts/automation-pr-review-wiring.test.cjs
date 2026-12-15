const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { parseWorkflow } = require("./workflow-yaml.cjs");

async function loadEsm(name) {
  return import(pathToFileURL(path.join(__dirname, name)).href);
}

test("review-pull-request.yml and _commit-investigation.yml wire required payload env vars for overlap, verdict, and event summary steps", async (t) => {
  const reviewWf = parseWorkflow(
    fs.readFileSync(
      path.join(__dirname, "../workflows/review-pull-request.yml"),
      "utf8",
    ),
  );
  const overlapStep = reviewWf.jobs["resolve-pr-context"].steps.find(
    (s) => s.name === "Stage open PR overlap payload",
  );
  assert.ok(overlapStep?.env, "expected overlap staging step env");
  assert.equal(overlapStep.env.META_FILE, `\${{ runner.temp }}/pr-meta.json`);
  assert.equal(overlapStep.env.RAW_FILE, `\${{ runner.temp }}/pr-raw.tsv`);
  assert.equal(
    overlapStep.env.OVERLAP_OPEN_PRS_FILE,
    `\${{ runner.temp }}/pr-open-files.json`,
  );
  assert.equal(
    overlapStep.env.OVERLAP_PAYLOAD,
    `\${{ runner.temp }}/pr-overlap-payload.json`,
  );

  const publishStep = reviewWf.jobs["publish-pipeline-verdict"].steps.find(
    (s) => s.id === "publish",
  );
  assert.ok(publishStep?.env, "expected publish step env");
  assert.equal(
    publishStep.env.CTX_RESULT,
    `\${{ needs.resolve-pr-context.result }}`,
  );
  assert.equal(
    publishStep.env.HEAD_SHA,
    `\${{ needs.resolve-pr-context.outputs.head-sha }}`,
  );
  assert.equal(
    publishStep.env.INVARIANT_COUNT,
    `\${{ needs.resolve-pr-context.outputs.triage-invariant-protected-count }}`,
  );
  assert.equal(
    publishStep.env.SUMMARY_PAYLOAD,
    `\${{ runner.temp }}/pr-review-summary-payload.json`,
  );

  const invWf = parseWorkflow(
    fs.readFileSync(
      path.join(__dirname, "../workflows/_commit-investigation.yml"),
      "utf8",
    ),
  );
  const emitStep = Object.values(invWf.jobs)
    .flatMap((j) => j.steps || [])
    .find((s) => s.id === "emit");
  assert.ok(emitStep?.env, "expected investigation emit step env");
  assert.equal(
    emitStep.env.SUMMARY_PAYLOAD,
    `\${{ runner.temp }}/investigation-summary-payload.json`,
  );

  const prOps = await loadEsm("automation-pr-review-ops.mjs");
  const outputs = {};
  const tmpDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "publish-verdict-summary-"),
  );
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const summaryFile = path.join(tmpDir, "summary.json");
  await prOps.publishPrVerdict({
    github: {},
    context: { repo: { owner: "acme", repo: "demo" } },
    core: {
      setOutput: (k, v) => {
        outputs[k] = v;
      },
      setFailed: () => {},
    },
    env: {
      PR_NUMBER: "42",
      HEAD_SHA: "a".repeat(40),
      CTX_RESULT: "success",
      REDUCED_JSON: JSON.stringify({
        pipelineOutcome: "pass",
        codeVerdict: "pass",
        securityVerdict: "pass",
        specStatus: "skip",
        verifyHold: false,
      }),
      INVARIANT_COUNT: "2",
      SUMMARY_PAYLOAD: summaryFile,
    },
  });
  assert.equal(outputs["pipeline-outcome"], "pass");
  const written = JSON.parse(fs.readFileSync(summaryFile, "utf8"));
  assert.equal(written.status, "pass");
  assert.match(written.metrics.botThreadsResolved, /invariant-protected: 2/u);
});

test("review-pull-request.yml always blocks reads outside the checkout on the code, security and spec legs", () => {
  const reviewWf = parseWorkflow(
    fs.readFileSync(
      path.join(__dirname, "../workflows/review-pull-request.yml"),
      "utf8",
    ),
  );
  for (const jobId of ["review-code", "review-security", "verify-spec"]) {
    assert.equal(
      reviewWf.jobs[jobId]?.with?.["block-outside-reads"],
      true,
      jobId,
    );
  }
});

async function fetchMetaWithClosingIssues(t, graphql) {
  const prOps = await loadEsm("automation-pr-review-ops.mjs");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "closing-issues-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const warnings = [];
  const env = {
    PR_NUMBER: "7",
    HEAD_SHA: "a".repeat(40),
    RUN_ATTEMPT: "1",
    META_FILE: path.join(tmpDir, "meta.json"),
    THREADS_FILE: path.join(tmpDir, "threads.json"),
  };
  await prOps.fetchPrMetadataAndThreads({
    github: {
      rest: {
        pulls: {
          get: async () => ({
            data: { user: { login: "octo" }, body: "PR body", commits: 1 },
          }),
        },
      },
      graphql: async (query, vars) => {
        if (query.includes("closingIssuesReferences")) return graphql(vars);
        return {
          repository: { pullRequest: { reviewThreads: { nodes: [] } } },
        };
      },
    },
    context: { repo: { owner: "acme", repo: "demo" } },
    core: {
      setOutput: () => {},
      info: () => {},
      warning: (msg) => warnings.push(msg),
    },
    env,
  });
  return {
    meta: JSON.parse(fs.readFileSync(env.META_FILE, "utf8")),
    warnings,
    metaFile: env.META_FILE,
    tmpDir,
  };
}

test("fetchPrMetadataAndThreads keeps trusted same-repo closing issues and ignores cross-repo, outside-author, ghost-author, and other-editor ones", async (t) => {
  const { meta, warnings, metaFile, tmpDir } = await fetchMetaWithClosingIssues(
    t,
    async () => ({
      repository: {
        pullRequest: {
          closingIssuesReferences: {
            nodes: [
              {
                number: 3,
                body: "## Acceptance criteria\n- [ ] works",
                authorAssociation: "MEMBER",
                author: { __typename: "User", login: "Maintainer" },
                editor: { __typename: "User", login: "maintainer" },
                lastEditedAt: "2026-12-01T00:00:00Z",
                userContentEdits: {
                  totalCount: 1,
                  nodes: [
                    { editor: { __typename: "User", login: "maintainer" } },
                  ],
                },
                repository: { nameWithOwner: "Acme/Demo" },
              },
              {
                number: 21,
                body: "## Acceptance criteria\n- [ ] never edited",
                authorAssociation: "OWNER",
                author: { __typename: "User", login: "maintainer" },
                editor: null,
                lastEditedAt: null,
                userContentEdits: { totalCount: 0, nodes: [] },
                repository: { nameWithOwner: "acme/demo" },
              },
              {
                number: 22,
                body: "## Acceptance criteria\n- [ ] never edited, no history connection",
                authorAssociation: "COLLABORATOR",
                author: { __typename: "User", login: "maintainer" },
                editor: null,
                userContentEdits: null,
                repository: { nameWithOwner: "acme/demo" },
              },
              {
                number: 23,
                body: "## Acceptance criteria\n- [ ] account types missing",
                authorAssociation: "OWNER",
                author: { login: "maintainer" },
                editor: { login: "maintainer" },
                lastEditedAt: "2026-12-01T00:00:00Z",
                userContentEdits: {
                  totalCount: 1,
                  nodes: [{ editor: { login: "maintainer" } }],
                },
                repository: { nameWithOwner: "acme/demo" },
              },
              {
                number: 19,
                body: "## Acceptance criteria\n- [ ] edited before history was kept",
                authorAssociation: "OWNER",
                author: { __typename: "User", login: "maintainer" },
                editor: { __typename: "User", login: "maintainer" },
                lastEditedAt: "2026-12-01T00:00:00Z",
                userContentEdits: { totalCount: 0, nodes: [] },
                repository: { nameWithOwner: "acme/demo" },
              },
              {
                number: 20,
                body: "## Acceptance criteria\n- [ ] last editor missing from history",
                authorAssociation: "OWNER",
                author: { __typename: "User", login: "maintainer" },
                editor: { __typename: "User", login: "visitor" },
                lastEditedAt: "2026-12-01T00:00:00Z",
                userContentEdits: {
                  totalCount: 1,
                  nodes: [
                    { editor: { __typename: "User", login: "maintainer" } },
                  ],
                },
                repository: { nameWithOwner: "acme/demo" },
              },
              {
                number: 16,
                body: "## Acceptance criteria\n- [ ] edit history missing",
                authorAssociation: "OWNER",
                author: { __typename: "User", login: "maintainer" },
                editor: { __typename: "User", login: "maintainer" },
                lastEditedAt: "2026-12-01T00:00:00Z",
                userContentEdits: null,
                repository: { nameWithOwner: "acme/demo" },
              },
              {
                number: 17,
                body: "## Acceptance criteria\n- [ ] edit history cut short",
                authorAssociation: "OWNER",
                author: { __typename: "User", login: "maintainer" },
                editor: { __typename: "User", login: "maintainer" },
                lastEditedAt: "2026-12-01T00:00:00Z",
                userContentEdits: {
                  totalCount: 2,
                  nodes: [
                    { editor: { __typename: "User", login: "maintainer" } },
                  ],
                },
                repository: { nameWithOwner: "acme/demo" },
              },
              {
                number: 18,
                body: "## Acceptance criteria\n- [ ] edited by a same-named app",
                authorAssociation: "OWNER",
                author: { __typename: "User", login: "maintainer" },
                editor: { __typename: "Bot", login: "maintainer" },
                lastEditedAt: "2026-12-01T00:00:00Z",
                userContentEdits: {
                  totalCount: 1,
                  nodes: [
                    { editor: { __typename: "Bot", login: "maintainer" } },
                  ],
                },
                repository: { nameWithOwner: "acme/demo" },
              },
              {
                number: 9,
                body: "## Acceptance criteria\n- [ ] elsewhere",
                authorAssociation: "OWNER",
                author: { __typename: "User", login: "maintainer" },
                editor: null,
                repository: { nameWithOwner: "other/repo" },
              },
              {
                number: 10,
                body: "## Acceptance criteria\n- [ ] outside author",
                authorAssociation: "NONE",
                author: { __typename: "User", login: "visitor" },
                editor: null,
                repository: { nameWithOwner: "acme/demo" },
              },
              {
                number: 12,
                body: "## Acceptance criteria\n- [ ] ghost author",
                authorAssociation: "MEMBER",
                author: null,
                editor: null,
                repository: { nameWithOwner: "acme/demo" },
              },
              {
                number: 13,
                body: "## Acceptance criteria\n- [ ] edited earlier by another account",
                authorAssociation: "OWNER",
                author: { __typename: "User", login: "maintainer" },
                editor: { __typename: "User", login: "maintainer" },
                lastEditedAt: "2026-12-01T00:00:00Z",
                userContentEdits: {
                  totalCount: 2,
                  nodes: [
                    { editor: { __typename: "User", login: "maintainer" } },
                    { editor: { __typename: "User", login: "visitor" } },
                  ],
                },
                repository: { nameWithOwner: "acme/demo" },
              },
              {
                number: 14,
                body: "## Acceptance criteria\n- [ ] edited by a deleted account",
                authorAssociation: "OWNER",
                author: { __typename: "User", login: "maintainer" },
                editor: null,
                lastEditedAt: "2026-12-01T00:00:00Z",
                repository: { nameWithOwner: "acme/demo" },
              },
              {
                number: 15,
                body: "## Acceptance criteria\n- [ ] too many edits to read",
                authorAssociation: "OWNER",
                author: { __typename: "User", login: "maintainer" },
                editor: { __typename: "User", login: "maintainer" },
                lastEditedAt: "2026-12-01T00:00:00Z",
                userContentEdits: { totalCount: 21, nodes: [] },
                repository: { nameWithOwner: "acme/demo" },
              },
              {
                number: 11,
                body: "## Acceptance criteria\n- [ ] edited by another account",
                authorAssociation: "COLLABORATOR",
                author: { __typename: "User", login: "maintainer" },
                editor: { __typename: "User", login: "visitor" },
                repository: { nameWithOwner: "acme/demo" },
              },
            ],
          },
        },
      },
    }),
  );
  assert.deepEqual(meta.linkedIssues, [
    { number: 3, body: "## Acceptance criteria\n- [ ] works" },
    { number: 21, body: "## Acceptance criteria\n- [ ] never edited" },
    {
      number: 22,
      body: "## Acceptance criteria\n- [ ] never edited, no history connection",
    },
  ]);
  assert.deepEqual(warnings, []);

  const { stageWorkflowPayload } = await loadEsm("stage-workflow-payload.mjs");
  const partitionPayload = path.join(tmpDir, "partition.json");
  stageWorkflowPayload("pr-partition-payload", {
    META_FILE: metaFile,
    PARTITION_PAYLOAD: partitionPayload,
  });
  assert.deepEqual(
    JSON.parse(fs.readFileSync(partitionPayload, "utf8")).linkedIssues,
    meta.linkedIssues,
  );
});

test("fetchPrMetadataAndThreads warns and records no linked issues when the closing-issue read fails", async (t) => {
  const { meta, warnings } = await fetchMetaWithClosingIssues(t, async () => {
    throw new Error("HTTP 502");
  });
  assert.deepEqual(meta.linkedIssues, []);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /closing issues for #7: HTTP 502/u);
});
