"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.join(__dirname, "..", "..");

test("checkpoint/resume workflows wire patch-kind, prior-patch-artifact, WIP branch resume, and sticky checkpoint comments", () => {
  const execWf = parseWorkflow(
    fs.readFileSync(path.join(REPO_ROOT, ".github/workflows/_execute-agent.yml"), "utf8"),
  );
  assert.ok(execWf.on.workflow_call.outputs["patch-kind"]);
  const exportStep = execWf.jobs["run-agent"].steps.find((s) => s.id === "export-patch");
  assert.doesNotMatch(
    exportStep.if,
    /outcome == 'success'/u,
    "export-patch must run on non-success exits whenever execution-file-clean is true",
  );
  assert.ok(
    execWf.jobs["run-agent"].steps.some((s) => s.name === "Apply prior checkpoint patch"),
    "_execute-agent must apply prior-patch-artifact before invoking agent",
  );

  const partWf = parseWorkflow(
    fs.readFileSync(path.join(REPO_ROOT, ".github/workflows/_partitioned-agent-stage.yml"), "utf8"),
  );
  assert.ok(partWf.on.workflow_call.outputs["patch-kind"]);
  assert.match(
    partWf.on.workflow_call.outputs["patch-artifact"].value,
    /run-fallback\.outputs\.outcome != 'success'/u,
  );
  assert.match(partWf.jobs["run-fallback"].with["options-json"], /prior-patch-artifact/u);

  const implWf = parseWorkflow(
    fs.readFileSync(path.join(REPO_ROOT, ".github/workflows/implement-work-item.yml"), "utf8"),
  );
  assert.ok(implWf.jobs["select-work-slot"].outputs["wip-branch-sha"]);
  assert.match(implWf.jobs["implement-issue"].with["options-json"], /wip-branch-sha/u);
  const pushStep = implWf.jobs["push-work"].steps.find((s) => s.id === "push");
  assert.match(pushStep.with["commit-headline"], /wip\(automation\): checkpoint issue/u);
  assert.match(pushStep.with["options-json"], /reset-to-base/u);
  const publishStep = implWf.jobs["publish-work"].steps.find((s) => s.id === "publish");
  assert.match(
    publishStep.with["options-json"],
    /wip-branch-sha != '' && needs\.implement-issue\.outputs\.outcome == 'success'/u,
  );

  const adHocWf = parseWorkflow(
    fs.readFileSync(path.join(REPO_ROOT, ".github/workflows/ad-hoc-agent.yml"), "utf8"),
  );
  const uploadEnriched = adHocWf.jobs["stage-context-repos"].steps.find(
    (s) => s.name === "Upload enriched ad-hoc context artifact",
  );
  assert.equal(uploadEnriched.with["include-hidden-files"], true);
});

test("agent-stage-export-patch.sh emits patch-kind=checkpoint on failure and strips .automation-context repos/fetched", () => {
  const repoDir = makeTemporaryDirectory("checkpoint-export-");
  const tempDir = makeTemporaryDirectory("checkpoint-temp-");
  const outputFile = path.join(tempDir, "github-output.txt");
  fs.writeFileSync(outputFile, "");

  const git = (...args) =>
    execFileSync("git", args, {
      cwd: repoDir,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      },
    }).trim();

  git("init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repoDir, "app.txt"), "initial\n");
  git("add", "app.txt");
  git("commit", "-q", "-m", "init");
  const baseSha = git("rev-parse", "HEAD");

  fs.writeFileSync(path.join(repoDir, "app.txt"), "partial checkpoint edit\n");
  fs.mkdirSync(path.join(repoDir, ".automation-context/repos/acme/sibling"), {
    recursive: true,
  });
  fs.mkdirSync(path.join(repoDir, ".automation-context/fetched"), {
    recursive: true,
  });
  fs.writeFileSync(
    path.join(repoDir, ".automation-context/repos/acme/sibling/secret.txt"),
    "sibling-repo-data\n",
  );
  fs.writeFileSync(
    path.join(repoDir, ".automation-context/fetched/01-doc.md"),
    "prefetched-doc-data\n",
  );

  execFileSync("bash", [path.join(REPO_ROOT, ".github/scripts/agent-stage-export-patch.sh")], {
    cwd: repoDir,
    env: {
      ...process.env,
      GITHUB_OUTPUT: outputFile,
      RUNNER_TEMP: tempDir,
      STAGE: "work-implementation",
      LEG_ID: "p01-primary",
      RUN_ATTEMPT: "1",
      BASE_SHA: baseSha,
      STAGE_OUTCOME: "failure",
    },
  });

  const outputs = fs.readFileSync(outputFile, "utf8");
  assert.match(outputs, /patch-kind=checkpoint/u);
  const patchPath = outputs.match(/artifact-path=(.+)/u)?.[1]?.trim() ?? "";
  assert.ok(patchPath && fs.existsSync(patchPath));
  const patchText = fs.readFileSync(patchPath, "utf8");
  assert.ok(patchText.includes("partial checkpoint edit"));
  assert.equal(patchText.includes("sibling-repo-data"), false);
  assert.equal(patchText.includes("prefetched-doc-data"), false);
  assert.equal(fs.existsSync(path.join(repoDir, ".automation-context")), false);
});

test("publishWork upserts sticky automation-checkpoint:v1 comment with local repro command on checkpoint failure", async () => {
  const { publishWork } = await import(
    pathToFileURL(path.join(REPO_ROOT, ".github/actions/publish-work-result/publish.mjs")).href
  );
  const created = [];
  const updated = [];
  const comments = [
    {
      id: 901,
      body: "<!-- automation-checkpoint:v1 -->\nold checkpoint",
      user: { login: "github-actions[bot]", type: "Bot" },
    },
  ];
  const github = {
    graphql: async () => ({
      repository: {
        issue: { id: "I_1", issueFieldValues: { nodes: [] } },
        issueFields: { nodes: [] },
      },
    }),
    paginate: async () => comments,
    rest: {
      issues: {
        listComments() {},
        createComment: async ({ body }) => {
          created.push(body);
          return { data: {} };
        },
        updateComment: async ({ comment_id, body }) => {
          updated.push({ comment_id, body });
          return { data: {} };
        },
      },
    },
  };

  await publishWork({
    github,
    context: {
      serverUrl: "https://github.com",
      repo: { owner: "acme", repo: "demo" },
      runId: 7777,
    },
    core: { info() {}, warning() {}, setOutput() {} },
    env: {
      SELECTED_ISSUE: "42",
      RESOLVE_OUTCOME: "failure",
      RESOLVE_FAILURE_CLASS: "limit-stop",
      PUSHED: "true",
      BRANCH: "automation/issue-42",
      PATCH_KIND: "checkpoint",
      PATCH_ARTIFACT: "automation-patch-work-implementation-p01-primary-1.patch",
    },
  });

  assert.equal(updated.length, 1);
  assert.equal(updated[0].comment_id, 901);
  assert.match(updated[0].body, /<!-- automation-checkpoint:v1 -->/u);
  assert.match(
    updated[0].body,
    /gh run download 7777 -n automation-patch-work-implementation-p01-primary-1\.patch && git apply automation-patch-work-implementation-p01-primary-1\.patch/u,
  );
});

test("stage-repos.mjs passes git auth strictly via env (never argv) and sanitizes clone failures", async () => {
  const { cloneContextRepo } = await import(
    pathToFileURL(path.join(REPO_ROOT, ".github/actions/run-ad-hoc-agent-ops/stage-repos.mjs")).href
  );
  const targetDir = path.join(makeTemporaryDirectory("stage-repos-"), "acme", "lib");
  const captured = [];
  const sha = cloneContextRepo({
    repo: "acme/lib",
    targetDir,
    token: "ghs_secret_test_token",
    serverUrl: "https://github.com",
    execImpl(cmd, args, opts) {
      captured.push({ cmd, args, env: opts?.env });
      if (args.includes("clone")) {
        fs.mkdirSync(path.join(targetDir, ".git"), { recursive: true });
        return "";
      }
      return `${"a".repeat(40)}\n`;
    },
  });
  assert.equal(sha, "a".repeat(40));
  assert.equal(fs.existsSync(path.join(targetDir, ".git")), false);
  const cloneCall = captured[0];
  assert.equal(cloneCall.args.join(" ").includes("AUTHORIZATION"), false);
  assert.equal(cloneCall.args.join(" ").includes("ghs_secret_test_token"), false);
  assert.equal(cloneCall.env.GIT_CONFIG_COUNT, "1");
  assert.equal(cloneCall.env.GIT_CONFIG_KEY_0, "http.https://github.com/.extraheader");
  assert.match(cloneCall.env.GIT_CONFIG_VALUE_0, /^AUTHORIZATION: basic /u);
  assert.equal(cloneCall.env.GIT_TERMINAL_PROMPT, "0");
});

test("dispatch-bash.sh allows agent-stage-apply-prior-patch.sh, applies patch, and writes RESUME_CONTEXT.md", () => {
  const repoDir = makeTemporaryDirectory("checkpoint-apply-");
  const patchDir = makeTemporaryDirectory("checkpoint-patch-");
  const patchName = "automation-patch-work-implementation-p01-primary-1.patch";

  const git = (...args) =>
    execFileSync("git", args, {
      cwd: repoDir,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      },
    }).trim();

  git("init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repoDir, "app.txt"), "initial\n");
  git("add", "app.txt");
  git("commit", "-q", "-m", "init");

  fs.writeFileSync(path.join(repoDir, "app.txt"), "resumed checkpoint content\n");
  const diffText = git("diff", "HEAD");
  fs.writeFileSync(path.join(patchDir, patchName), `${diffText}\n`);
  git("checkout", "--", "app.txt");
  assert.equal(fs.readFileSync(path.join(repoDir, "app.txt"), "utf8"), "initial\n");

  execFileSync(
    "bash",
    [path.join(REPO_ROOT, ".github/actions/run-automation-script/dispatch-bash.sh")],
    {
      cwd: repoDir,
      env: {
        ...process.env,
        AUTOMATION_SCRIPT: "agent-stage-apply-prior-patch.sh",
        PATCH_DIR: patchDir,
        PATCH_NAME: patchName,
        FALLBACK_REASON: "limit-stop",
      },
    },
  );

  assert.equal(
    fs.readFileSync(path.join(repoDir, "app.txt"), "utf8"),
    "resumed checkpoint content\n",
  );
  const resumeDoc = fs.readFileSync(
    path.join(repoDir, ".automation-context", "RESUME_CONTEXT.md"),
    "utf8",
  );
  assert.match(resumeDoc, /Prior Checkpoint Resume Context/u);
  assert.match(resumeDoc, /limit-stop/u);
  assert.match(resumeDoc, /app\.txt/u);
});
