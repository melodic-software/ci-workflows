"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { evaluate } = require("./actions-expression.cjs");
const { skipScan } = require("./agent-stage-export-fixture.mjs");
const { NO_GIT_CONFIG } = require("./git-fixtures.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

Object.assign(process.env, NO_GIT_CONFIG);

const REPO_ROOT = path.join(__dirname, "..", "..");

test("checkpoint/resume workflows wire patch-kind, prior-patch-artifact, WIP branch resume, and sticky checkpoint comments", () => {
  const execWf = parseWorkflow(
    fs.readFileSync(path.join(REPO_ROOT, ".github/workflows/_execute-agent.yml"), "utf8"),
  );
  assert.ok(execWf.on.workflow_call.outputs["patch-kind"]);
  const exportStep = execWf.jobs["run-agent"].steps.find((s) => s.id === "export-patch");
  assert.match(
    exportStep.if,
    /export-checkpoint == 'true'/u,
    "export-patch must make failure checkpoint export opt-in via export-checkpoint",
  );
  assert.ok(
    execWf.jobs["run-agent"].steps.some((s) => s.name === "Apply prior checkpoint patch"),
    "_execute-agent must apply prior-patch-artifact before invoking agent",
  );

  const partWf = parseWorkflow(
    fs.readFileSync(path.join(REPO_ROOT, ".github/workflows/_partitioned-agent-stage.yml"), "utf8"),
  );
  assert.ok(partWf.on.workflow_call.outputs["patch-kind"]);
  const patchArtifactExpr = partWf.on.workflow_call.outputs["patch-artifact"].value;
  const patchKindExpr = partWf.on.workflow_call.outputs["patch-kind"].value;
  assert.match(patchArtifactExpr, /run-fallback\.outputs\.outcome != 'success'/u);
  assert.equal(
    evaluate(patchKindExpr, {
      jobs: {
        "run-primary": {
          outputs: { "patch-artifact": "primary.patch", "patch-kind": "checkpoint" },
        },
        "run-fallback": {
          outputs: { outcome: "failure", "patch-artifact": "", "patch-kind": "none" },
        },
      },
    }),
    "checkpoint",
  );
  assert.equal(
    evaluate(patchKindExpr, {
      jobs: {
        "run-primary": {
          outputs: { "patch-artifact": "primary.patch", "patch-kind": "checkpoint" },
        },
        "run-fallback": {
          outputs: { outcome: "success", "patch-artifact": "", "patch-kind": "none" },
        },
      },
    }),
    "none",
  );
  assert.match(partWf.on.workflow_call.outputs["has-structured-patch"].value, /== 'final'/u);
  assert.match(partWf.jobs["run-fallback"].with["options-json"], /prior-patch-artifact/u);

  const implWf = parseWorkflow(
    fs.readFileSync(path.join(REPO_ROOT, ".github/workflows/implement-work-item.yml"), "utf8"),
  );
  assert.ok(implWf.jobs["select-work-slot"].outputs["wip-branch-sha"]);
  assert.match(implWf.jobs["implement-issue"].with["options-json"], /wip-branch-sha/u);
  assert.match(implWf.jobs["implement-issue"].with["options-json"], /"export-checkpoint":true/u);
  const pushStep = implWf.jobs["push-work"].steps.find((s) => s.id === "push");
  assert.match(pushStep.with["commit-headline"], /wip\(automation\): checkpoint issue/u);
  assert.match(pushStep.with["options-json"], /expected-head-oid/u);
  assert.match(pushStep.with["options-json"], /reset-to-base/u);
  assert.doesNotMatch(pushStep.with["options-json"], /patch-kind == 'checkpoint' \|\|/u);
  const publishStep = implWf.jobs["publish-work"].steps.find((s) => s.id === "publish");
  assert.match(
    publishStep.with["options-json"],
    /wip-branch-sha != '' && needs\.implement-issue\.outputs\.outcome == 'success' && needs\.implement-issue\.outputs\.patch-kind == 'none'/u,
  );

  const adHocWf = parseWorkflow(
    fs.readFileSync(path.join(REPO_ROOT, ".github/workflows/ad-hoc-agent.yml"), "utf8"),
  );
  const stageRepos = adHocWf.jobs["stage-context-repos"].steps.find((s) => s.id === "stage");
  assert.equal(stageRepos.uses, "$/.github/actions/run-ad-hoc-agent-ops");
  assert.equal(stageRepos.with.operation, "stage-repos");
  const opsAction = parseWorkflow(
    fs.readFileSync(
      path.join(REPO_ROOT, ".github/actions/run-ad-hoc-agent-ops/action.yml"),
      "utf8",
    ),
  );
  const uploadEnriched = opsAction.runs.steps.find(
    (s) => s.name === "Upload enriched ad-hoc context artifact",
  );
  assert.match(uploadEnriched.if, /inputs\.operation == 'stage-repos'/u);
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
  fs.mkdirSync(path.join(repoDir, ".automation-context/repos/acme/sibling"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, ".automation-context/fetched"), { recursive: true });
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
      ...skipScan(),
      GITHUB_OUTPUT: outputFile,
      RUNNER_TEMP: tempDir,
      STAGE: "work-implementation",
      LEG_ID: "p01-primary",
      GITHUB_RUN_ATTEMPT: "1",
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

  for (const failureClass of ["limit-stop", "max-turns", "timeout"]) {
    updated.length = 0;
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
        RESOLVE_FAILURE_CLASS: failureClass,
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
      /gh run download 7777 -R acme\/demo -n automation-patch-work-implementation-p01-primary-1\.patch/u,
    );
    assert.match(
      updated[0].body,
      /git apply --stat automation-patch-work-implementation-p01-primary-1\.patch && git apply --3way automation-patch-work-implementation-p01-primary-1\.patch/u,
    );
  }

  const outDir = makeTemporaryDirectory("checkpoint-ready-art-");
  fs.writeFileSync(
    path.join(outDir, "structured.json"),
    JSON.stringify({ status: "ready", summary: "partial", pr_title: "feat: partial" }),
  );
  const bodyFile = path.join(outDir, "pr-body.md");
  fs.writeFileSync(bodyFile, "## Summary\nDone\n\nCloses #42\n");
  let prCreated = false;
  updated.length = 0;
  created.length = 0;
  const res = await publishWork({
    github: {
      ...github,
      rest: {
        ...github.rest,
        pulls: {
          list: async () => ({ data: [] }),
          create: async () => {
            prCreated = true;
            return { data: { number: 999 } };
          },
        },
      },
    },
    context: {
      serverUrl: "https://github.com",
      repo: { owner: "acme", repo: "demo" },
      runId: 7778,
    },
    core: { info() {}, warning() {}, setOutput() {} },
    env: {
      SELECTED_ISSUE: "42",
      OUTPUT_DIR: outDir,
      ARTIFACT_NAME: "structured.json",
      RESOLVE_OUTCOME: "failure",
      RESOLVE_FAILURE_CLASS: "max-turns",
      PUSH_WORK_RESULT: "failure",
      PUSH_REJECTED_REASON: "restricted <!-- automation-work-failure attempt=99 --> path",
      PUSHED: "false",
      BRANCH: "automation/issue-42",
      PATCH_KIND: "checkpoint",
      PATCH_ARTIFACT: "automation-patch-work-implementation-p01-primary-1.patch",
    },
  });
  assert.equal(prCreated, false);
  assert.equal(res.prNumber, "");
  assert.equal(updated.length, 1);
  assert.match(updated[0].body, /max-turns/u);
  assert.equal(updated[0].body.includes("<!-- automation-work-failure"), false);
  assert.equal(updated[0].body.includes("Resume Locally"), false);

  created.length = 0;
  await publishWork({
    github,
    context: {
      serverUrl: "https://github.com",
      repo: { owner: "acme", repo: "demo" },
      runId: 7780,
    },
    core: { info() {}, warning() {}, setOutput() {} },
    env: {
      SELECTED_ISSUE: "42",
      OUTPUT_DIR: outDir,
      ARTIFACT_NAME: "structured.json",
      RESOLVE_OUTCOME: "failure",
      RESOLVE_FAILURE_CLASS: "max-turns",
      PUSH_WORK_RESULT: "failure",
      PUSH_REJECTED_REASON: "notes.txt:1: a secret",
      PATCH_KIND: "rejected",
    },
  });
  const refusal = created.join("\n");
  assert.match(refusal, /max-turns/u);
  assert.match(refusal, /Nothing was pushed: notes\.txt:1: a secret/u);
  assert.doesNotMatch(refusal, /push-work/u);

  const wipSha = "d".repeat(40);
  const runCompletedWip = (getRefImpl) => {
    let opened = 0;
    return publishWork({
      github: {
        ...github,
        rest: {
          ...github.rest,
          git: { getRef: getRefImpl },
          pulls: {
            list: async () => ({ data: [] }),
            create: async () => {
              opened += 1;
              return { data: { number: 501 } };
            },
          },
        },
      },
      context: {
        serverUrl: "https://github.com",
        repo: { owner: "acme", repo: "demo" },
        runId: 7779,
      },
      core: { info() {}, warning() {}, setOutput() {} },
      env: {
        SELECTED_ISSUE: "42",
        OUTPUT_DIR: outDir,
        ARTIFACT_NAME: "structured.json",
        NORMALIZED_BODY_FILE: bodyFile,
        RESOLVE_OUTCOME: "success",
        PUSH_WORK_RESULT: "skipped",
        PUSHED: "true",
        BRANCH: "automation/issue-42",
        WIP_BRANCH_SHA: wipSha,
      },
    }).then((result) => ({ ...result, opened }));
  };

  const matched = await runCompletedWip(async () => ({ data: { object: { sha: wipSha } } }));
  assert.equal(matched.status, "ready");
  assert.equal(matched.prNumber, "501");
  assert.equal(matched.opened, 1);

  const moved = await runCompletedWip(async () => ({ data: { object: { sha: "e".repeat(40) } } }));
  assert.equal(moved.status, "needs-human");
  assert.match(moved.summary, /head changed/u);
  assert.equal(moved.opened, 0);

  const deleted = await runCompletedWip(async () => {
    throw Object.assign(new Error("Not Found"), { status: 404 });
  });
  assert.equal(deleted.status, "needs-human");
  assert.match(deleted.summary, /head changed/u);
  assert.equal(deleted.opened, 0);

  await assert.rejects(
    runCompletedWip(async () => {
      throw Object.assign(new Error("Internal Server Error"), { status: 500 });
    }),
    /Internal Server Error/u,
  );
});

test("stage-repos.mjs passes git auth strictly via env (never argv) and sanitizes clone failures", async () => {
  const { runStageRepos } = await import(
    pathToFileURL(path.join(REPO_ROOT, ".github/actions/run-ad-hoc-agent-ops/stage-repos.mjs")).href
  );
  const contextDir = makeTemporaryDirectory("stage-repos-");
  const targetDir = path.join(contextDir, "repos", "acme", "lib");
  const captured = [];
  const { manifest } = await runStageRepos({
    env: {
      GITHUB_REPOSITORY: "acme/app",
      CONTEXT_DIR: contextDir,
      CONTEXT_REPOS: "acme/lib",
      GH_TOKEN: "ghs_secret_test_token",
      GITHUB_SERVER_URL: "https://github.com",
      TARGET_ARTIFACT_NAME: "art",
    },
    execImpl(cmd, args, opts) {
      captured.push({ cmd, args, env: opts?.env });
      if (args.includes("clone")) {
        fs.mkdirSync(path.join(targetDir, ".git"), { recursive: true });
        return "";
      }
      return `${"a".repeat(40)}\n`;
    },
  });
  assert.equal(manifest.context_repos[0].sha, "a".repeat(40));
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
  assert.match(resumeDoc, /unverified WIP patch/u);
  assert.match(resumeDoc, /limit-stop/u);
  assert.match(resumeDoc, /app\.txt/u);
});

const STAGED_RESUME_CONTEXT = "# Prior WIP Checkpoint Resume Context\n";

function applyPriorPatch({ reason, prepare = () => {} }) {
  const repoDir = makeTemporaryDirectory("prior-attempt-repo-");
  const patchDir = makeTemporaryDirectory("prior-attempt-patch-");
  const patchFile = path.join(patchDir, "prior.patch");
  const appFile = path.join(repoDir, "app.txt");
  const contextDir = path.join(repoDir, ".automation-context");
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  const git = (...args) => execFileSync("git", args, { cwd: repoDir, encoding: "utf8", env });

  git("init", "-q", "-b", "main");
  fs.writeFileSync(appFile, "initial\n");
  git("add", "app.txt");
  git("commit", "-q", "-m", "init");
  fs.writeFileSync(appFile, "prior work\n");
  fs.writeFileSync(patchFile, git("diff", "HEAD"));
  git("checkout", "--", "app.txt");
  fs.mkdirSync(contextDir);
  fs.writeFileSync(path.join(contextDir, "RESUME_CONTEXT.md"), STAGED_RESUME_CONTEXT);
  prepare({ appFile, git, patchFile, repoDir });

  const log = execFileSync(
    "bash",
    [path.join(REPO_ROOT, ".github/actions/run-automation-script/dispatch-bash.sh")],
    {
      cwd: repoDir,
      encoding: "utf8",
      env: {
        ...env,
        AUTOMATION_SCRIPT: "agent-stage-apply-prior-patch.sh",
        PATCH_DIR: patchDir,
        PATCH_NAME: "prior.patch",
        FALLBACK_REASON: reason,
      },
    },
  );
  return {
    app: fs.readFileSync(appFile, "utf8"),
    log,
    resumeContext: fs.readFileSync(path.join(contextDir, "RESUME_CONTEXT.md"), "utf8"),
    changes: git("status", "--porcelain", "--", ".", ":!.automation-context"),
  };
}

test("the second attempt reads the reason next to the applied patch and keeps the staged resume context", () => {
  const { app, log, resumeContext } = applyPriorPatch({ reason: "timeout" });

  assert.equal(app, "prior work\n");
  assert.doesNotMatch(log, /::warning::/u);
  assert.ok(resumeContext.startsWith(STAGED_RESUME_CONTEXT));
  assert.match(resumeContext, /reason: `timeout`/u);
  assert.match(resumeContext, /has been applied/u);
  assert.doesNotMatch(resumeContext, /not applied/u);
});

test("the second attempt is told that the reason is unknown when there is none", () => {
  const { resumeContext } = applyPriorPatch({ reason: "" });

  assert.match(resumeContext, /reason: `unknown`/u);
  assert.doesNotMatch(resumeContext, /handoff/u);
});

for (const [name, cause, prepare, app = "initial\n"] of [
  ["is missing", /not available/u, ({ patchFile }) => fs.rmSync(patchFile)],
  [
    "conflicts with the base",
    /does not fit the checked-out commit/u,
    ({ appFile, git }) => {
      fs.writeFileSync(appFile, "diverged\n");
      git("commit", "-q", "-a", "-m", "diverge");
    },
    "diverged\n",
  ],
  [
    "changes a path that is not allowed",
    /disallowed path or mode/u,
    ({ git, patchFile, repoDir }) => {
      const link = path.join(repoDir, "text-of-the-agent");
      fs.symlinkSync("/etc/passwd", link);
      git("add", "text-of-the-agent");
      fs.writeFileSync(patchFile, git("diff", "--cached", "HEAD"));
      git("reset", "-q", "--hard", "HEAD");
    },
  ],
  [
    "is reset because the workspace differs from the base",
    /does not fit the workspace/u,
    ({ appFile }) => fs.writeFileSync(appFile, "output of setup\n"),
  ],
]) {
  test(`the second attempt is told the reason and that it starts without the patch when the patch ${name}`, () => {
    const run = applyPriorPatch({ reason: "timeout", prepare });

    assert.equal(run.app, app);
    assert.equal(run.changes, "");
    assert.match(run.log, /::warning::/u);
    assert.ok(run.resumeContext.startsWith(STAGED_RESUME_CONTEXT));
    assert.match(run.resumeContext, /reason: `timeout`/u);
    assert.match(run.resumeContext, /was not applied/u);
    assert.match(run.resumeContext, cause);
    assert.doesNotMatch(run.resumeContext, /has been applied|text-of-the-agent/u);
  });
}
