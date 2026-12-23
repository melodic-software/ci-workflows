"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { pathToFileURL } = require("node:url");

const { parseWorkflow } = require("./workflow-yaml.cjs");
const { STANDARDS_DIR } = require("./trusted-list-fixture.cjs");

async function loadPrOps() {
  return import(
    pathToFileURL(path.join(__dirname, "automation-pr-review-ops.mjs")).href
  );
}

const MAINTAINER = { __typename: "User", login: "maintainer" };

function issueNode(number, overrides = {}) {
  return {
    number,
    state: "OPEN",
    body: `## Acceptance criteria\n- [ ] issue ${number}`,
    authorAssociation: "OWNER",
    author: MAINTAINER,
    editor: null,
    lastEditedAt: null,
    userContentEdits: { totalCount: 0, nodes: [] },
    repository: { nameWithOwner: "acme/demo" },
    ...overrides,
  };
}

test("fetchPrMetadataAndThreads ignores CLOSED closing issues without warning and keeps OPEN ones", async (t) => {
  const prOps = await loadPrOps();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-closed-issues-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const runCase = async (nodes, body) => {
    const warnings = [];
    const infos = [];
    const metaFile = path.join(tmpDir, `meta-${Math.random()}.json`);
    const threadsFile = path.join(tmpDir, `threads-${Math.random()}.json`);
    let seenQuery = "";
    await prOps.fetchPrMetadataAndThreads({
      github: {
        rest: {
          pulls: {
            get: async () => ({
              data: {
                user: { login: "octo" },
                body,
                commits: 1,
                base: { ref: "main", repo: { default_branch: "main" } },
              },
            }),
          },
        },
        graphql: async (query) => {
          if (query.includes("closingIssuesReferences")) {
            seenQuery = query;
            return {
              repository: {
                pullRequest: {
                  closingIssuesReferences: { totalCount: nodes.length, nodes },
                },
              },
            };
          }
          return {
            repository: { pullRequest: { reviewThreads: { nodes: [] } } },
          };
        },
      },
      context: { repo: { owner: "acme", repo: "demo" }, payload: {} },
      core: {
        setOutput: () => {},
        info: (msg) => infos.push(msg),
        warning: (msg) => warnings.push(msg),
      },
      env: {
        PR_NUMBER: "7",
        HEAD_SHA: "a".repeat(40),
        STANDARDS_DIR,
        META_FILE: metaFile,
        THREADS_FILE: threadsFile,
      },
    });
    return {
      seenQuery,
      meta: JSON.parse(fs.readFileSync(metaFile, "utf8")),
      warnings,
      infos,
    };
  };

  const onlyClosed = await runCase(
    [issueNode(21381, { state: "CLOSED" })],
    "Follow-up after closed #21381",
  );
  assert.match(onlyClosed.seenQuery, /\bstate\b/u);
  assert.deepEqual(onlyClosed.meta.linkedIssues, []);
  assert.deepEqual(onlyClosed.warnings, []);
  assert.ok(
    onlyClosed.infos.some((m) =>
      m.includes("Ignored 1 closed closing issue(s)"),
    ),
  );

  const mixed = await runCase(
    [
      issueNode(21381, { state: "CLOSED" }),
      issueNode(21382, { state: "OPEN" }),
    ],
    "Closes #21382 (supersedes closed #21381)",
  );
  assert.deepEqual(
    mixed.meta.linkedIssues.map((i) => i.number),
    [21382],
  );
  assert.deepEqual(mixed.warnings, []);
});

test("review-pull-request.yml and _resolve-pr-context.yml grant issues: read for closingIssuesReferences", () => {
  const workflowsDir = path.join(__dirname, "..", "workflows");
  const review = parseWorkflow(
    fs.readFileSync(path.join(workflowsDir, "review-pull-request.yml"), "utf8"),
  );
  const resolve = parseWorkflow(
    fs.readFileSync(path.join(workflowsDir, "_resolve-pr-context.yml"), "utf8"),
  );
  assert.equal(
    review.jobs?.["resolve-pr-context"]?.permissions?.issues,
    "read",
  );
  assert.equal(resolve.permissions?.issues, "read");
  assert.equal(
    resolve.jobs?.["resolve-pr-context"]?.permissions?.issues,
    "read",
  );
});

test("publishPrVerdict falls back to createComment on HTTP 403 when updating another bot's sticky verdict", async (t) => {
  const prOps = await loadPrOps();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-sticky-403-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const commentFile = path.join(tmpDir, "comment.md");
  fs.writeFileSync(
    commentFile,
    "<!-- automation-review-pull-request -->\nfresh verdict\n",
    "utf8",
  );

  const actions = [];
  const warnings = [];
  await prOps.publishPrVerdict({
    github: {
      paginate: async () => [
        {
          id: 501,
          user: { login: "github-actions[bot]", type: "Bot" },
          body: "<!-- automation-review-pull-request -->\nstale verdict\n",
        },
      ],
      rest: {
        issues: {
          listComments: async () => ({ data: [] }),
          updateComment: async ({ comment_id }) => {
            actions.push(`update:${comment_id}`);
            const err = new Error("Resource not accessible by integration");
            err.status = 403;
            throw err;
          },
          createComment: async ({ body }) => {
            actions.push(`create:${body.includes("fresh verdict")}`);
            return { data: { id: 502 } };
          },
        },
        pulls: {
          get: async () => ({ data: { labels: [] } }),
        },
      },
    },
    context: { repo: { owner: "acme", repo: "demo" }, payload: {} },
    core: {
      setOutput: () => {},
      exportVariable: () => {},
      info: () => {},
      warning: (msg) => warnings.push(msg),
      setFailed: (msg) => {
        throw new Error(`unexpected setFailed: ${msg}`);
      },
      summary: { addRaw: () => ({ write: async () => {} }) },
    },
    env: {
      PR_NUMBER: "7",
      HEAD_SHA: "a".repeat(40),
      HEAD_REF: "version-bump/jq",
      REDUCED_JSON: JSON.stringify({
        pipelineOutcome: "pass",
        shouldSetFailed: false,
        codeVerdict: "pass",
        securityVerdict: "pass",
        specStatus: "skip",
        summaryFindings: [],
        failureReasons: [],
        holdReasons: [],
      }),
      COMMENT_OUT: commentFile,
    },
  });
  assert.deepEqual(actions, ["update:501", "create:true"]);
  assert.deepEqual(warnings, []);
});
