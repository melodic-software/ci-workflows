"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

async function loadEsm(relPath) {
  return await import(pathToFileURL(path.join(__dirname, relPath)).href);
}

test("automation-pr-switch-matrix.sh fails closed when METERED_API_KEYS_ENABLED is unset and enables only when METERED_ON=true", () => {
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

  const meteredOut = path.join(tmpDir, "out-metered.txt");
  execFileSync(
    "bash",
    [path.join(__dirname, "automation-pr-switch-matrix.sh")],
    {
      env: {
        PATH: process.env.PATH,
        GITHUB_OUTPUT: meteredOut,
        ORG_ON: "true",
        REPO_ON: "true",
        METERED_ON: "true",
        HAS_CLAUDE_KEY: "true",
        CODE_PROV: "claude",
        SEC_PROV: "claude",
        SPEC_PROV: "claude",
      },
    },
  );
  const outMetered = fs.readFileSync(meteredOut, "utf8");
  assert.match(outMetered, /use-metered-api-keys=true/);
  assert.match(outMetered, /code-has-primary-key=true/);

  const repoUnsetOut = path.join(tmpDir, "out-repo-unset.txt");
  execFileSync(
    "bash",
    [path.join(__dirname, "automation-pr-switch-matrix.sh")],
    {
      env: {
        PATH: process.env.PATH,
        GITHUB_OUTPUT: repoUnsetOut,
        ORG_ON: "true",
        REPO_ON: "",
        CODE_PROV: "claude",
        SEC_PROV: "claude",
        SPEC_PROV: "claude",
      },
    },
  );
  const outRepoUnset = fs.readFileSync(repoUnsetOut, "utf8");
  assert.match(outRepoUnset, /all-ai-disabled=true/);
  assert.match(outRepoUnset, /"automationOff":true/);
});

test("implement-work-item queue fetch wires PAYLOAD_FILE and allocates field-ready and manual work cleanly", async () => {
  const { fetchCandidateQueue } = await loadEsm("automation-work-queue.mjs");
  const { executeCommandAsync } = await import(
    pathToFileURL(path.join(__dirname, "../actions/run-automation-core/cli.ts"))
      .href
  );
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
              head: { ref: "automation/issue-101", repo: null },
              body: "Automated PR for issue",
              user: { login: "github-actions[bot]", type: "Bot" },
              draft: false,
            },
            {
              number: 71,
              head: { ref: "feat/human-wip", repo: null },
              body: "Fixes #102",
              user: { login: "maintainer", type: "User" },
              author_association: "MEMBER",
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
              author: { __typename: "User", login: "member" },
              authorAssociation: "MEMBER",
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
              author: { __typename: "User", login: "member" },
              authorAssociation: "MEMBER",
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
              author: { __typename: "User", login: "member" },
              authorAssociation: "MEMBER",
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
  const workflowText = fs.readFileSync(
    path.join(__dirname, "../workflows/_resolve-pr-context.yml"),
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
  const wfDir = path.join(__dirname, "../workflows");
  const repoSelfTestHelpers = new Set(["_pr-test-contracts.yml"]);
  for (const entry of fs.readdirSync(wfDir)) {
    if (!entry.endsWith(".yml") || repoSelfTestHelpers.has(entry)) continue;
    const content = fs.readFileSync(path.join(wfDir, entry), "utf8");
    const doc = parseWorkflow(content);
    if (!doc.on?.workflow_call) continue;
    assert.doesNotMatch(
      content,
      /(?:^|\s)(?:node|bash)\s+\.github\/scripts\//mu,
      `${entry} must invoke bundled scripts through run-automation-script, never caller .github/scripts`,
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
    `\${{ steps.opts.outputs.sandbox }}`,
  );
  assert.equal(
    adapterStep.env.AUTOMATION_INVOKE_BLOCK_OUTSIDE_READS,
    `\${{ steps.opts.outputs.block-outside-reads }}`,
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
  assert.equal(
    cfgStep?.env?.AUTOMATION_PROVIDER,
    `\${{ steps.opts.outputs.provider }}`,
  );
  assert.equal(
    cfgStep?.env?.AUTOMATION_HARNESS,
    `\${{ steps.opts.outputs.harness }}`,
  );
  assert.equal(switchStep?.uses, "$/.github/actions/check-agent-switches");
  const switchSource = fs.readFileSync(
    path.join(__dirname, "../actions/check-agent-switches/evaluate.ts"),
    "utf8",
  );
  assert.match(switchSource, /case "codex":/u);
  assert.match(switchSource, /case "gemini":/u);
});
