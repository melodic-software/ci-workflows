"use strict";

const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const {
  dispatchFactoryScript,
} = require("../actions/run-factory-script/dispatch.cjs");
const { fetchPrecheckContext } = require("./factory-precheck-fetch.cjs");
const {
  fetchPrMetadataAndThreads,
  publishPrVerdict,
} = require("./factory-pr-pipeline-ops.cjs");
const {
  collectBufferedFindings,
  openSweepPullRequest,
} = require("./factory-sweep-ops.cjs");
const { fetchCandidateQueue } = require("./factory-work-ops.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.resolve(__dirname, "..", "..");

function parseKeyValueFile(filePath) {
  const out = {};
  for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/u)) {
    if (!line) continue;
    const eq = line.indexOf("=");
    if (eq > 0) out[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return out;
}

test("agent-leg-normalize-outputs.sh normalizes Claude and non-Claude adapter outputs", () => {
  const script = path.join(
    REPO_ROOT,
    ".github",
    "scripts",
    "agent-leg-normalize-outputs.sh",
  );
  const tmpDir = makeTemporaryDirectory("agent-leg-norm-");

  const out1 = path.join(tmpDir, "out-claude");
  fs.writeFileSync(out1, "", "utf8");
  const res1 = spawnSync("bash", [script], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      GITHUB_OUTPUT: out1,
      CLAUDE_OUTCOME: "success",
      CLAUDE_TURNS: "7",
      CLAUDE_MODELS: "claude-sonnet",
      CLAUDE_EXEC_CLEAN: "true",
      CLAUDE_STRUCTURED: "/tmp/out.json",
      JSON_SCHEMA_FILE: "schema.json",
    },
  });
  assert.equal(res1.status, 0, res1.stderr);
  const parsed1 = parseKeyValueFile(out1);
  assert.equal(parsed1.outcome, "success");
  assert.equal(parsed1["lane-turns"], "7");
  assert.equal(parsed1["lane-models"], "claude-sonnet");
  assert.equal(parsed1["execution-file-clean"], "true");
  assert.equal(parsed1["structured-output-file"], "/tmp/out.json");

  const out2 = path.join(tmpDir, "out-adapter-ok");
  fs.writeFileSync(out2, "", "utf8");
  const res2 = spawnSync("bash", [script], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      GITHUB_OUTPUT: out2,
      CLAUDE_OUTCOME: "skipped",
      ADAPTER_STEP_OUTCOME: "success",
      ADAPTER_OUTCOME: "success",
      ADAPTER_TURNS: "4",
      ADAPTER_MODELS: "gpt-5",
      ADAPTER_HANDOFF: "true",
      ADAPTER_HANDOFF_REASON: "limit-stop",
    },
  });
  assert.equal(res2.status, 0, res2.stderr);
  const parsed2 = parseKeyValueFile(out2);
  assert.equal(parsed2.outcome, "success");
  assert.equal(parsed2.handoff, "true");
  assert.equal(parsed2["handoff-reason"], "limit-stop");
  assert.equal(parsed2["lane-turns"], "4");

  const out3 = path.join(tmpDir, "out-adapter-fail");
  fs.writeFileSync(out3, "", "utf8");
  const res3 = spawnSync("bash", [script], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      GITHUB_OUTPUT: out3,
      CLAUDE_OUTCOME: "skipped",
      ADAPTER_STEP_OUTCOME: "failure",
      ADAPTER_OUTCOME: "success",
    },
  });
  assert.equal(res3.status, 0, res3.stderr);
  assert.equal(parseKeyValueFile(out3).outcome, "failure");

  const runNormalize = (name, env) => {
    const outFile = path.join(tmpDir, name);
    fs.writeFileSync(outFile, "", "utf8");
    const res = spawnSync("bash", [script], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, GITHUB_OUTPUT: outFile, ...env },
    });
    assert.equal(res.status, 0, res.stderr);
    return parseKeyValueFile(outFile);
  };

  const claudeNoOutput = runNormalize("out-claude-no-structured", {
    CLAUDE_OUTCOME: "success",
    JSON_SCHEMA_FILE: "schema.json",
  });
  assert.equal(
    claudeNoOutput.outcome,
    "failure",
    "a schema leg that exits 0 without structured output has nothing to publish",
  );
  assert.equal(claudeNoOutput["lane-class"], "review-unposted");
  assert.equal(
    claudeNoOutput.handoff,
    "false",
    "the missing-output failure must not hand off to another credential leg",
  );

  const claudeNoSchema = runNormalize("out-claude-no-schema", {
    CLAUDE_OUTCOME: "success",
  });
  assert.equal(claudeNoSchema.outcome, "success");
  assert.equal(claudeNoSchema["lane-class"], "");

  const claudeCredentialStop = runNormalize("out-claude-credential-stop", {
    CLAUDE_OUTCOME: "failure",
    CLAUDE_CLASS: "credential-stop",
    JSON_SCHEMA_FILE: "schema.json",
  });
  assert.equal(claudeCredentialStop.outcome, "failure");
  assert.equal(claudeCredentialStop["lane-class"], "credential-stop");

  const adapterNoOutput = runNormalize("out-adapter-no-structured", {
    CLAUDE_OUTCOME: "skipped",
    ADAPTER_STEP_OUTCOME: "success",
    ADAPTER_OUTCOME: "success",
    JSON_SCHEMA_FILE: "schema.json",
  });
  assert.equal(adapterNoOutput.outcome, "failure");
  assert.equal(adapterNoOutput["lane-class"], "review-unposted");
  assert.equal(adapterNoOutput.handoff, "false");

  const adapterWithOutput = runNormalize("out-adapter-structured", {
    CLAUDE_OUTCOME: "skipped",
    ADAPTER_STEP_OUTCOME: "success",
    ADAPTER_OUTCOME: "success",
    ADAPTER_STRUCTURED: "/tmp/adapter-out.json",
    JSON_SCHEMA_FILE: "schema.json",
  });
  assert.equal(adapterWithOutput.outcome, "success");
  assert.equal(adapterWithOutput["lane-class"], "");
});

test("factory-dossier-plan-phases.sh plans disjoint phases and rejects invalid inputs", () => {
  const script = path.join(
    REPO_ROOT,
    ".github",
    "scripts",
    "factory-dossier-plan-phases.sh",
  );
  const tmpDir = makeTemporaryDirectory("dossier-plan-");

  const runPlan = (env) => {
    const outFile = path.join(
      tmpDir,
      `out-${Math.random().toString(36).slice(2)}`,
    );
    fs.writeFileSync(outFile, "", "utf8");
    const res = spawnSync("bash", [script], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, GITHUB_OUTPUT: outFile, ...env },
    });
    return {
      status: res.status,
      stderr: res.stderr,
      outputs: parseKeyValueFile(outFile),
    };
  };

  const badIssue = runPlan({
    ISSUE_NUMBER: "0",
    COMMAND_LABEL: "needs-exploration",
    STAGE_ENABLED: "true",
    BRANCH_PREFIX: "dossier/issue-",
  });
  assert.equal(badIssue.status, 1);

  const proto = runPlan({
    ISSUE_NUMBER: "42",
    COMMAND_LABEL: "needs-prototype",
    STAGE_ENABLED: "false",
    DOSSIER_ENABLED: "true",
    BRANCH_PREFIX: "dossier/issue-",
  });
  assert.equal(proto.status, 0, proto.stderr);
  assert.deepEqual(proto.outputs, {
    enabled: "true",
    "dossier-branch": "dossier/issue-42",
    "run-explore": "true",
    "run-research": "true",
    "run-prune": "false",
  });

  const prune = runPlan({
    ISSUE_NUMBER: "42",
    COMMAND_LABEL: "prune",
    STAGE_ENABLED: "true",
    DOSSIER_ENABLED: "false",
    BRANCH_PREFIX: "dossier/issue-",
  });
  assert.equal(prune.status, 0, prune.stderr);
  assert.equal(prune.outputs["run-prune"], "true");
  assert.equal(prune.outputs["run-explore"], "false");

  const badCmd = runPlan({
    ISSUE_NUMBER: "42",
    COMMAND_LABEL: "invalid-label",
    STAGE_ENABLED: "true",
    BRANCH_PREFIX: "dossier/issue-",
  });
  assert.equal(badCmd.status, 1);
  assert.match(badCmd.stderr, /Unsupported command-label/u);
});

test("factory-pr-pipeline-git-diff.sh resolves merge-base and emits raw/numstat diff payloads", () => {
  const script = path.join(
    REPO_ROOT,
    ".github",
    "scripts",
    "factory-pr-pipeline-git-diff.sh",
  );
  const tmpDir = makeTemporaryDirectory("pr-git-diff-");
  const gitConfig = path.join(tmpDir, "gitconfig");
  fs.writeFileSync(gitConfig, "", "utf8");
  const gitEnv = {
    ...process.env,
    GIT_CONFIG_GLOBAL: gitConfig,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  const bareDir = path.join(tmpDir, "origin.git");
  const workDir = path.join(tmpDir, "repo");
  execFileSync("git", ["init", "--bare", "-q", bareDir], { env: gitEnv });
  execFileSync(
    "git",
    ["-C", bareDir, "config", "uploadpack.allowAnySHA1InWant", "true"],
    { env: gitEnv },
  );
  execFileSync(
    "git",
    ["-C", bareDir, "config", "uploadpack.allowFilter", "true"],
    { env: gitEnv },
  );
  execFileSync("git", ["clone", "-q", bareDir, workDir], { env: gitEnv });
  fs.writeFileSync(path.join(workDir, "a.txt"), "hello\n", "utf8");
  execFileSync("git", ["-C", workDir, "add", "a.txt"], { env: gitEnv });
  execFileSync("git", ["-C", workDir, "commit", "-q", "-m", "base"], {
    env: gitEnv,
  });
  const baseSha = execFileSync("git", ["-C", workDir, "rev-parse", "HEAD"], {
    env: gitEnv,
    encoding: "utf8",
  }).trim();
  execFileSync("git", ["-C", workDir, "push", "-q", "origin", "HEAD"], {
    env: gitEnv,
  });

  fs.writeFileSync(path.join(workDir, "a.txt"), "hello world\n", "utf8");
  execFileSync("git", ["-C", workDir, "add", "a.txt"], { env: gitEnv });
  execFileSync("git", ["-C", workDir, "commit", "-q", "-m", "change"], {
    env: gitEnv,
  });
  const headSha = execFileSync("git", ["-C", workDir, "rev-parse", "HEAD"], {
    env: gitEnv,
    encoding: "utf8",
  }).trim();
  execFileSync("git", ["-C", workDir, "push", "-q", "origin", "HEAD"], {
    env: gitEnv,
  });

  const metaFile = path.join(tmpDir, "meta.json");
  const rawFile = path.join(tmpDir, "raw.bin");
  const numstatFile = path.join(tmpDir, "numstat.bin");
  const pathsFile = path.join(tmpDir, "paths.bin");
  const selectPayload = path.join(tmpDir, "select.json");
  const ghOut = path.join(tmpDir, "gh-out");
  fs.writeFileSync(metaFile, JSON.stringify({ baseSha }), "utf8");
  fs.writeFileSync(ghOut, "", "utf8");

  const binDir = path.join(tmpDir, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const mockGh = path.join(binDir, "gh");
  fs.writeFileSync(mockGh, `#!/usr/bin/env bash\necho "${baseSha}"\n`, "utf8");
  fs.chmodSync(mockGh, 0o755);

  const res = spawnSync("bash", [script], {
    cwd: workDir,
    encoding: "utf8",
    env: {
      ...gitEnv,
      PATH: `${binDir}:${process.env.PATH}`,
      GH_TOKEN: "dummy-token",
      GITHUB_SERVER_URL: "https://github.com",
      REPO: "acme/demo",
      HEAD_SHA: headSha,
      CHECKED_OUT_SHA: baseSha,
      META_FILE: metaFile,
      RAW_FILE: rawFile,
      NUMSTAT_FILE: numstatFile,
      PATHS_FILE: pathsFile,
      SELECT_PAYLOAD: selectPayload,
      GITHUB_OUTPUT: ghOut,
    },
  });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /^::add-mask::/u);
  assert.equal(parseKeyValueFile(ghOut)["merge-base"], baseSha);
  assert.match(fs.readFileSync(rawFile, "utf8"), /a\.txt/u);
  assert.match(fs.readFileSync(numstatFile, "utf8"), /1\t1\ta\.txt/u);
  assert.deepEqual(JSON.parse(fs.readFileSync(selectPayload, "utf8")), {
    rawFile,
    numstatFile,
    pathsOutputFile: pathsFile,
  });
});

test("factory-work-ops fetchCandidateQueue paginates open PRs past 50 and 100 entries with bounded retry", async () => {
  const tmpDir = makeTemporaryDirectory("work-pr-paginate-");
  const payloadFile = path.join(tmpDir, "wip-candidates.json");
  const page1 = Array.from({ length: 100 }, (_, i) => ({
    number: 1000 + i,
    body: `PR ${i}`,
    head: { ref: `feat/pr-${i}` },
    user: { login: "alice", type: "User" },
    draft: false,
  }));
  const page2 = Array.from({ length: 25 }, (_, i) => ({
    number: 2000 + i,
    body: i === 24 ? "Closes #888" : `Older PR ${i}`,
    head: { ref: i === 24 ? "factory/issue-888" : `feat/old-${i}` },
    user: { login: "factory-app[bot]", type: "Bot" },
    draft: false,
  }));
  const pagesRequested = [];
  let page2Attempts = 0;

  await fetchCandidateQueue({
    github: {
      rest: {
        pulls: {
          list: async ({ per_page, page }) => {
            pagesRequested.push({ per_page, page });
            if (page === 1) return { data: page1 };
            if (page === 2) {
              page2Attempts += 1;
              if (page2Attempts === 1) {
                throw Object.assign(new Error("transient 502"), {
                  status: 502,
                  response: { headers: { "retry-after": "0" } },
                });
              }
              return { data: page2 };
            }
            return { data: [] };
          },
        },
        actions: {
          getWorkflowRun: async () => ({ data: { workflow_id: 9 } }),
          listWorkflowRuns: async () => ({ data: { workflow_runs: [] } }),
        },
      },
      graphql: async () => ({
        repository: {
          issues: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                number: 888,
                labels: { nodes: [] },
                issueFieldValues: {
                  nodes: [
                    { name: "agent-ready", field: { name: "Work status" } },
                  ],
                },
              },
            ],
          },
        },
      }),
    },
    context: { repo: { owner: "acme", repo: "demo" }, runId: 50 },
    core: { info: () => {} },
    env: {
      EXPLICIT_ISSUE: "",
      MAX_CONCURRENT: "4",
      CONWIP_ENABLED: "false",
      LOW_WATER: "10",
      HIGH_WATER: "25",
      BYPASS_LABELS: "[]",
      PAYLOAD_FILE: payloadFile,
    },
  });

  assert.deepEqual(pagesRequested, [
    { per_page: 100, page: 1 },
    { per_page: 100, page: 2 },
    { per_page: 100, page: 2 },
  ]);
  const payload = JSON.parse(fs.readFileSync(payloadFile, "utf8"));
  assert.equal(payload.openPullRequests.length, 125);
  assert.equal(payload.openPullRequests[124].headRef, "factory/issue-888");
});

test("factory-precheck-fetch normalizes open PRs and recent commits for both dossier and work env keys", async () => {
  const tmpDir = makeTemporaryDirectory("precheck-fetch-");
  const outFile = path.join(tmpDir, "precheck.json");
  await fetchPrecheckContext({
    github: {
      rest: {
        pulls: {
          list: async () => ({
            data: [
              {
                number: 99,
                user: { login: "alice" },
                title: "Fix #42",
                body: "Closes #42",
                head: { ref: "fix/42" },
                draft: true,
              },
            ],
          }),
        },
        repos: {
          listCommits: async () => ({
            data: [{ sha: "abc123", commit: { message: "fix: #42" } }],
          }),
        },
      },
    },
    context: { repo: { owner: "acme", repo: "demo" } },
    env: {
      SELECTED_ISSUE: "42",
      DEFAULT_BRANCH: "main",
      PRECHECK_INPUT: outFile,
    },
  });
  const parsed = JSON.parse(fs.readFileSync(outFile, "utf8"));
  assert.equal(parsed.issueNumber, 42);
  assert.equal(parsed.openPullRequests[0].isDraft, true);
  assert.equal(parsed.recentCommits[0].sha, "abc123");
});

test("factory-pr-pipeline-ops fetches metadata/threads and publishes verdicts with GraphQL resolution", async () => {
  const tmpDir = makeTemporaryDirectory("pr-pipeline-ops-");
  const metaFile = path.join(tmpDir, "meta.json");
  const threadsFile = path.join(tmpDir, "threads.json");
  const dependabotFile = path.join(tmpDir, "dependabot.json");
  const outputs = {};
  await fetchPrMetadataAndThreads({
    github: {
      paginate: async () => [
        {
          sha: "1".repeat(40),
          author: { id: 49699333, login: "dependabot[bot]" },
          committer: { id: 19864447 },
          commit: {
            message: "chore(deps): bump foo",
            verification: { verified: true, reason: "valid" },
          },
        },
      ],
      graphql: async () => ({
        repository: {
          pullRequest: {
            reviewThreads: {
              nodes: [
                {
                  id: "PRRT_1",
                  isResolved: false,
                  isOutdated: true,
                  path: "src/a.ts",
                  comments: {
                    nodes: [
                      {
                        body: "Nit",
                        author: { __typename: "Bot", login: "cursor-bugbot" },
                      },
                    ],
                  },
                },
              ],
            },
          },
        },
      }),
      rest: {
        pulls: {
          get: async () => ({
            data: {
              user: { login: "dependabot[bot]", id: 49699333 },
              title: "Bump foo",
              body: "Details",
              commits: 1,
              base: {
                sha: "2".repeat(40),
                ref: "main",
                repo: { full_name: "acme/demo", id: 10 },
              },
              head: {
                ref: "dependabot/foo",
                repo: { full_name: "acme/demo", id: 10 },
              },
            },
          }),
          listCommits: () => {},
        },
      },
    },
    context: { repo: { owner: "acme", repo: "demo" } },
    core: {
      setOutput: (k, v) => {
        outputs[k] = v;
      },
    },
    env: {
      PR_NUMBER: "15",
      HEAD_SHA: "1".repeat(40),
      RUN_ATTEMPT: "2",
      GITHUB_REPOSITORY_ID: "10",
      EVENT_HAS_PR: "true",
      EVENT_HEAD_REPO_FULL_NAME: "acme/demo",
      EVENT_HEAD_REPO_ID: "10",
      META_FILE: metaFile,
      THREADS_FILE: threadsFile,
      DEPENDABOT_FILE: dependabotFile,
    },
  });
  assert.equal(outputs["is-same-repo"], "true");
  assert.equal(outputs["is-dependabot"], "true");
  assert.equal(
    JSON.parse(fs.readFileSync(threadsFile, "utf8")).threads.length,
    1,
  );
  assert.equal(
    JSON.parse(fs.readFileSync(dependabotFile, "utf8")).commitsTruncated,
    false,
  );

  const summaryPayload = path.join(tmpDir, "summary.json");
  const commentOut = path.join(tmpDir, "comment.md");
  fs.writeFileSync(
    commentOut,
    "<!-- factory-pr-pipeline-verdict -->\nFailed",
    "utf8",
  );
  const verdictOut = {};
  const failedMessages = [];
  const createdComments = [];
  await publishPrVerdict({
    github: {
      graphql: async () => ({
        resolveReviewThread: { thread: { id: "PRRT_1", isResolved: true } },
      }),
      paginate: async () => [],
      rest: {
        issues: {
          listComments: () => {},
          createComment: async (req) => createdComments.push(req),
          updateComment: async () => {},
        },
      },
    },
    context: { repo: { owner: "acme", repo: "demo" } },
    core: {
      setOutput: (k, v) => {
        verdictOut[k] = v;
      },
      setFailed: (msg) => failedMessages.push(msg),
      info: () => {},
      warning: () => {},
    },
    env: {
      PR_NUMBER: "15",
      HEAD_SHA: "1".repeat(40),
      CTX_RESULT: "success",
      REDUCED_JSON: JSON.stringify({
        codeVerdict: "fail",
        securityVerdict: "pass",
        specStatus: "pass",
        verifyHold: false,
        pipelineOutcome: "fail",
        failureReasons: ["blocking code finding"],
        shouldSetFailed: true,
      }),
      AUTO_RESOLVE_IDS: JSON.stringify(["PRRT_1"]),
      COMMENT_OUT: commentOut,
      SUMMARY_PAYLOAD: summaryPayload,
    },
  });
  assert.equal(verdictOut["auto-resolved-threads"], "1");
  assert.equal(verdictOut["pipeline-outcome"], "fail");
  assert.equal(createdComments.length, 1);
  assert.equal(failedMessages.length, 1);

  const quietComments = [];
  await publishPrVerdict({
    github: {
      graphql: async () => ({}),
      paginate: async () => [],
      rest: {
        issues: {
          listComments: () => {},
          createComment: async (req) => quietComments.push(req),
          updateComment: async () => {},
        },
      },
    },
    context: {
      repo: { owner: "acme", repo: "demo" },
      payload: { pull_request: { head: { ref: "feat/regular" } } },
    },
    core: {
      setOutput: () => {},
      setFailed: () => {},
      info: () => {},
      warning: () => {},
    },
    env: {
      PR_NUMBER: "16",
      HEAD_SHA: "2".repeat(40),
      CTX_RESULT: "success",
      REDUCED_JSON: JSON.stringify({
        codeVerdict: "pass",
        securityVerdict: "pass",
        specStatus: "skip",
        verifyHold: false,
        pipelineOutcome: "pass",
        codeFindingsCount: 0,
        securityFindingsCount: 0,
        findingsSummary: [],
      }),
      AUTO_RESOLVE_IDS: "[]",
      COMMENT_OUT: commentOut,
      SUMMARY_PAYLOAD: summaryPayload,
    },
  });
  assert.equal(quietComments.length, 0);

  const bumpComments = [];
  await publishPrVerdict({
    github: {
      graphql: async () => ({}),
      paginate: async () => [],
      rest: {
        issues: {
          listComments: () => {},
          createComment: async (req) => bumpComments.push(req),
          updateComment: async () => {},
        },
      },
    },
    context: {
      repo: { owner: "acme", repo: "demo" },
      payload: {
        pull_request: { head: { ref: "version-bump/winget-machine" } },
      },
    },
    core: {
      setOutput: () => {},
      setFailed: () => {},
      info: () => {},
      warning: () => {},
    },
    env: {
      PR_NUMBER: "17",
      HEAD_SHA: "3".repeat(40),
      CTX_RESULT: "success",
      REDUCED_JSON: JSON.stringify({
        codeVerdict: "pass",
        securityVerdict: "pass",
        specStatus: "skip",
        verifyHold: false,
        pipelineOutcome: "pass",
        codeFindingsCount: 0,
        securityFindingsCount: 0,
        findingsSummary: [],
      }),
      AUTO_RESOLVE_IDS: "[]",
      COMMENT_OUT: commentOut,
      SUMMARY_PAYLOAD: summaryPayload,
    },
  });
  assert.equal(bumpComments.length, 1);
});

test("factory-sweep-ops opens sweep PRs and collects buffered findings with symlink boundary protection", async () => {
  const tmpDir = makeTemporaryDirectory("sweep-ops-");
  const outDir = path.join(tmpDir, "out");
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(
    path.join(outDir, "sweep.json"),
    JSON.stringify({
      status: "changes-proposed",
      summary: "Trimmed dead helpers",
    }),
    "utf8",
  );
  const openOutputs = {};
  const createdPrs = [];
  await openSweepPullRequest({
    github: {
      rest: {
        pulls: {
          list: async () => ({ data: [] }),
          create: async (req) => {
            createdPrs.push(req);
            return { data: { number: 303 } };
          },
        },
      },
    },
    context: { repo: { owner: "acme", repo: "demo" } },
    core: {
      setOutput: (k, v) => {
        openOutputs[k] = v;
      },
    },
    env: {
      ARTIFACT_NAME: "sweep.json",
      OUTPUT_DIR: outDir,
      PUSHED: "true",
      BRANCH: "chore/sweep-simplify",
      BASE_BRANCH: "main",
    },
  });
  assert.equal(openOutputs["sweep-status"], "changes-proposed");
  assert.equal(openOutputs["pr-number"], "303");
  assert.equal(createdPrs.length, 1);

  const wsDir = path.join(tmpDir, "ws");
  const outsideFile = path.join(tmpDir, "secret.md");
  fs.mkdirSync(path.join(wsDir, ".out-of-scope"), { recursive: true });
  fs.writeFileSync(outsideFile, "SECRET", "utf8");
  fs.writeFileSync(
    path.join(wsDir, ".out-of-scope", "declined.md"),
    "Declined",
    "utf8",
  );
  fs.symlinkSync(outsideFile, path.join(wsDir, ".out-of-scope", "escape.md"));
  const payloadFile = path.join(tmpDir, "findings.json");
  const collectOutputs = {};
  const origCwd = process.cwd();
  try {
    process.chdir(wsDir);
    await collectBufferedFindings({
      github: {
        rest: {
          issues: {
            listForRepo: async () => ({
              data: [
                {
                  number: 7,
                  title: "Smell A",
                  labels: [{ name: "findings-buffer" }, { name: "rule:foo" }],
                },
                {
                  number: 8,
                  title: "PR",
                  pull_request: {},
                  labels: [{ name: "findings-buffer" }],
                },
              ],
            }),
          },
        },
      },
      context: { repo: { owner: "acme", repo: "demo" } },
      core: {
        setOutput: (k, v) => {
          collectOutputs[k] = v;
        },
      },
      env: {
        THRESHOLD: "3",
        SCOPE_MEMORY_PATHS: '[".out-of-scope"]',
        PAYLOAD_FILE: payloadFile,
      },
    });
  } finally {
    process.chdir(origCwd);
  }
  assert.equal(collectOutputs["buffered-count"], "1");
  const collected = JSON.parse(fs.readFileSync(payloadFile, "utf8"));
  assert.equal(collected.findings[0].ruleId, "foo");
  assert.deepEqual(Object.keys(collected.scopeFiles), [
    ".out-of-scope/declined.md",
  ]);
});

test("run-factory-script rejects unknown operations and factory/_ workflows have zero inline ratchet findings", async () => {
  await assert.rejects(
    () => dispatchFactoryScript("unknown:op", {}),
    /Unsupported factory github-script operation/u,
  );

  const actionDoc = parseWorkflow(
    fs.readFileSync(
      path.join(
        REPO_ROOT,
        ".github",
        "actions",
        "run-factory-script",
        "action.yml",
      ),
      "utf8",
    ),
  );
  const bashStep = actionDoc.runs.steps.find((s) => s.id === "bash");
  const rejected = spawnSync("bash", ["-c", bashStep.run], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      GITHUB_ACTION_PATH: path.join(
        REPO_ROOT,
        ".github",
        "actions",
        "run-factory-script",
      ),
      FACTORY_SCRIPT: "../evil.sh",
    },
  });
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /Unsupported factory shell script/u);

  const { runFactoryRatchets } = await import(
    pathToFileURL(
      path.join(
        REPO_ROOT,
        ".github",
        "actions",
        "check-factory-ratchets",
        "run.mjs",
      ),
    ).href
  );
  const result = runFactoryRatchets({ rootDir: REPO_ROOT, mode: "advisory" });
  const factoryInlineFindings = [
    ...result.blockingFindings,
    ...result.advisoryFindings,
  ].filter(
    (item) =>
      (item.rule === "max-inline-run-lines" ||
        item.rule === "max-inline-script-lines") &&
      (/^\.github\/workflows\/(?:factory-|_)/u.test(item.file) ||
        item.file === ".github/actions/run-factory-script/action.yml"),
  );
  assert.deepEqual(factoryInlineFindings, []);
});
