"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { test } = require("node:test");

const { evaluate } = require("./actions-expression.cjs");
const { skipScan } = require("./agent-stage-export-fixture.mjs");
const { commitFiles, git, writeFiles } = require("./git-fixtures.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.join(__dirname, "..", "..");
function readWorkflow(name) {
  return parseWorkflow(fs.readFileSync(path.join(REPO_ROOT, ".github", "workflows", name), "utf8"));
}

test("_execute-agent.yml probes bubblewrap on self-hosted Linux before a claude-code leg runs", () => {
  const steps = readWorkflow("_execute-agent.yml").jobs["run-agent"].steps;
  const probeAt = steps.findIndex((s) => s.name === "Verify bubblewrap on self-hosted runners");
  const adapterAt = steps.findIndex((s) => s.id === "adapter");
  assert.ok(probeAt !== -1, "the bubblewrap probe step exists");
  assert.ok(probeAt < adapterAt, "the probe runs before the agent");
  const probe = steps[probeAt];
  assert.match(probe.if, /runner\.environment == 'self-hosted'/u);
  assert.match(probe.if, /runner\.os == 'Linux'/u);
  assert.match(
    probe.if,
    /\(steps\.prepare\.outputs\.harness \|\| steps\.opts\.outputs\.harness \|\| 'claude-code'\) == 'claude-code'/u,
  );
  assert.match(probe.run, /bwrap --unshare-pid --dev-bind \/ \/ true/u);
  assert.match(probe.run, /exit 1/u);
});

test("review-pull-request.yml no longer declares the ignored block-outside-reads input", () => {
  const review = readWorkflow("review-pull-request.yml");
  assert.equal(Object.hasOwn(review.on.workflow_call.inputs, "block-outside-reads"), false);
});

function executeAgentSteps() {
  return readWorkflow("_execute-agent.yml").jobs["run-agent"].steps;
}

test("every agent and the live review eval get the owner's standing instructions from standards", () => {
  const evals = readWorkflow("maintenance-run-review-evals.yml").jobs["run-live-review-evals"];
  for (const steps of [executeAgentSteps(), evals.steps]) {
    const download = steps.findIndex(({ id }) => id === "standards");
    const start = steps.findIndex(({ env }) => env?.AUTOMATION_INVOKE_STANDING_INSTRUCTIONS_PATH);
    assert.ok(download !== -1 && download < start);
    assert.equal(steps[download].if, undefined);
    assert.equal(
      steps[start].env.AUTOMATION_INVOKE_STANDING_INSTRUCTIONS_PATH,
      `\${{ steps.standards.outputs.path }}/components/global-agent-instructions/instructions.md`,
    );
  }
});

test("every agent run is told where the standards checkout is", () => {
  const steps = executeAgentSteps();
  const { env } = steps.find(({ id }) => id === "adapter");
  assert.equal(env.AUTOMATION_INVOKE_STANDARDS_DIR, `\${{ steps.standards.outputs.path }}`);
});

function exportPatchWithLog(root, repo, baseSha) {
  const output = path.join(root, "github-output");
  const run = spawnSync("bash", [path.join(__dirname, "agent-stage-export-patch.sh")], {
    cwd: repo,
    encoding: "utf8",
    timeout: 30_000,
    env: {
      ...process.env,
      ...skipScan(),
      STAGE: "work",
      LEG_ID: "primary",
      GITHUB_RUN_ATTEMPT: "1",
      BASE_SHA: baseSha,
      RUNNER_TEMP: root,
      GITHUB_OUTPUT: output,
    },
  });
  assert.equal(run.status, 0, run.stderr);
  const patchPath = fs.readFileSync(output, "utf8").match(/^artifact-path=(.+)$/mu)[1];
  return { patch: fs.readFileSync(patchPath, "utf8"), stderr: run.stderr };
}

function exportPatch(root, repo, baseSha) {
  return exportPatchWithLog(root, repo, baseSha).patch;
}

test("the patch of an agent leaves the index as it was and holds its changes", () => {
  const root = makeTemporaryDirectory("execute-agent-patch-");
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "--quiet");
  fs.writeFileSync(path.join(repo, "tracked.txt"), "before\n");
  for (const name of ["submodule", "moved submodule", "removed"]) {
    const nested = path.join(repo, name);
    fs.mkdirSync(nested);
    git(nested, "init", "--quiet");
    git(nested, "commit", "--quiet", "--allow-empty", "-m", "nested");
  }
  const baseSha = commitFiles(repo, {});
  fs.mkdirSync(path.join(repo, ".automation-context"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".automation-context", "scratch.txt"), "ephemeral\n");
  fs.writeFileSync(path.join(repo, "tracked.txt"), "after\n");
  fs.writeFileSync(path.join(repo, "added.txt"), "new\n");
  fs.writeFileSync(path.join(repo, ".npmrc"), "");
  fs.mkdirSync(path.join(repo, ".git", "info"), { recursive: true });
  fs.writeFileSync(
    path.join(repo, ".git", "info", "exclude"),
    "# claude-code scrub-mode stubs\n/.npmrc\n",
  );

  const planted = path.join(root, "planted-ran");
  const plant = path.join(root, "plant.sh");
  fs.writeFileSync(plant, `#!/bin/sh\necho "$0" >>'${planted}'\ncat\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(repo, ".gitattributes"), "*.txt filter=planted diff=planted\n");
  for (const [key, value] of [
    ["filter.planted.clean", plant],
    ["diff.planted.command", plant],
    ["core.fsmonitor", plant],
  ]) {
    git(repo, "config", key, value);
  }
  fs.copyFileSync(plant, path.join(repo, ".git", "hooks", "post-index-change"));
  for (const name of ["submodule", "moved submodule"]) {
    git(path.join(repo, name), "config", "core.fsmonitor", plant);
  }
  git(path.join(repo, "moved submodule"), "commit", "--quiet", "--allow-empty", "-m", "moved");
  fs.rmSync(path.join(repo, "removed"), { recursive: true });
  fs.rmSync(planted, { force: true });

  const exportStep = executeAgentSteps().find((s) => s.id === "export-patch");
  assert.equal(exportStep.uses, "$/.github/actions/run-automation-script");
  assert.deepEqual(exportStep.with, { runner: "bash", script: "agent-stage-export-patch.sh" });
  const patch = exportPatch(root, repo, baseSha);
  assert.match(patch, /^diff --git a\/added\.txt b\/added\.txt$/mu);
  assert.match(patch, /^diff --git a\/tracked\.txt b\/tracked\.txt$/mu);
  assert.match(
    patch,
    /^diff --git a\/moved submodule b\/moved submodule\nindex .+ 160000\n(?:.+\n){3}-Subproject commit .+\n\+Subproject commit .+$/mu,
  );
  assert.match(patch, /^diff --git a\/removed b\/removed\ndeleted file mode 160000$/mu);
  assert.doesNotMatch(patch, /^diff --git a\/submodule/mu);
  assert.doesNotMatch(patch, /\.automation-context|\.npmrc/u);
  assert.equal(fs.existsSync(planted), false, "nothing planted in .git ran");
});

test("the exported patch is uploaded compressed under the name that the push downloads", () => {
  const call = executeAgentSteps().find(({ id }) => id === "publish-output");
  assert.equal(
    call.with["patch-artifact-name"],
    `\${{ steps.export-patch.outputs.artifact-name }}`,
  );
  const file = path.join(REPO_ROOT, ".github/actions/publish-agent-output/action.yml");
  const { steps } = parseWorkflow(fs.readFileSync(file, "utf8")).runs;
  const upload = steps.find((s) => s.with?.path === `\${{ inputs.patch-artifact-path }}`);
  assert.equal(upload.with.name, `\${{ inputs.patch-artifact-name }}`);
  assert.equal(upload.with.archive, undefined, "archive: false uploads without compression");
  assert.notEqual(upload.with["compression-level"], 0);
});

function makeRepository(root) {
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "--quiet");
  return { repo, baseSha: commitFiles(repo, {}) };
}

test("the patch export leaves out a file that .git/info/exclude lists only while it is empty", () => {
  const root = makeTemporaryDirectory("export-placeholders-");
  const { repo, baseSha } = makeRepository(root);
  writeFiles(repo, {
    ".npmrc": "",
    ".env": "",
    "a [b]* c ": "",
    "a b c ": "work\n",
    ".env.example": "NAME=\n",
    "package.json": "{}\n",
    "source.js": "work\n",
    "unlisted.txt": "",
  });
  fs.mkdirSync(path.join(repo, ".git", "info"), { recursive: true });
  fs.writeFileSync(
    path.join(repo, ".git", "info", "exclude"),
    "/.npmrc\n/.env*\n/a*\n/package.json\n",
  );

  const patch = exportPatch(root, repo, baseSha);
  assert.deepEqual(
    [...patch.matchAll(/^diff --git a\/.+ b\/(.+)$/gmu)].map(([, name]) => name),
    [".env.example", "a b c ", "package.json", "source.js", "unlisted.txt"],
  );
});

test("the patch export leaves out the 14 empty root sandbox placeholders without hiding real edits", () => {
  const sandboxPlaceholders = [
    ".env",
    ".env.development",
    ".env.development.local",
    ".env.local",
    ".env.production",
    ".env.production.local",
    ".env.test",
    ".env.test.local",
    ".gitmodules",
    ".yarnrc",
    ".yarnrc.yml",
    "bunfig.toml",
    "pnpm-lock.yaml",
    "yarn.lock",
  ];
  const root = makeTemporaryDirectory("export-sandbox-placeholders-");
  const { repo, baseSha } = makeRepository(root);
  const emptyMap = Object.fromEntries(sandboxPlaceholders.map((name) => [name, ""]));
  writeFiles(repo, { ...emptyMap, "src/fix.js": "export const ok = true;\n" });

  const first = exportPatchWithLog(root, repo, baseSha);
  assert.deepEqual(
    [...first.patch.matchAll(/^diff --git a\/.+ b\/(.+)$/gmu)].map(([, name]) => name),
    ["src/fix.js"],
  );
  for (const name of sandboxPlaceholders) {
    assert.ok(first.stderr.includes(name), `expected stderr to name ${name}: ${first.stderr}`);
  }

  writeFiles(repo, {
    ".gitmodules": '[submodule "x"]\n\tpath = x\n\turl = https://example.com/x.git\n',
    "__init__.py": "",
    "sub/.env": "",
  });
  const withRealEdits = exportPatchWithLog(root, repo, baseSha);
  assert.deepEqual(
    [...withRealEdits.patch.matchAll(/^diff --git a\/.+ b\/(.+)$/gmu)].map(([, name]) => name),
    [".gitmodules", "__init__.py", "src/fix.js", "sub/.env"],
  );

  const trackedRoot = makeTemporaryDirectory("export-sandbox-tracked-");
  const trackedRepo = path.join(trackedRoot, "repo");
  fs.mkdirSync(trackedRepo);
  git(trackedRepo, "init", "--quiet");
  const trackedBase = commitFiles(trackedRepo, { ".env": "KEEP=1\n", "yarn.lock": "v1\n" });
  writeFiles(trackedRepo, { ".env": "", "yarn.lock": "", ".gitmodules": "" });
  const emptied = exportPatchWithLog(trackedRoot, trackedRepo, trackedBase);
  assert.deepEqual(
    [...emptied.patch.matchAll(/^diff --git a\/.+ b\/(.+)$/gmu)].map(([, name]) => name),
    [".env", "yarn.lock"],
  );
  assert.ok(emptied.stderr.includes(".gitmodules"), emptied.stderr);
  assert.equal(emptied.stderr.includes(".env"), false, emptied.stderr);

  const dirRoot = makeTemporaryDirectory("export-sandbox-dir-");
  const { repo: dirRepo, baseSha: dirBase } = makeRepository(dirRoot);
  writeFiles(dirRepo, {
    ".env/__init__.py": "",
    "z##[set-output name=artifact-path;]leak": "",
    "real.txt": "ok\n",
  });
  fs.mkdirSync(path.join(dirRepo, ".git", "info"), { recursive: true });
  fs.writeFileSync(path.join(dirRepo, ".git", "info", "exclude"), "/z*\n");
  const dirExport = exportPatchWithLog(dirRoot, dirRepo, dirBase);
  assert.deepEqual(
    [...dirExport.patch.matchAll(/^diff --git a\/.+ b\/(.+)$/gmu)].map(([, name]) => name),
    [".env/__init__.py", "real.txt"],
  );
  assert.equal(dirExport.stderr.includes("##["), false, dirExport.stderr);
  assert.ok(dirExport.stderr.includes("##\\["), dirExport.stderr);
});

test("the patch export follows a folder with a submodule that became a link", () => {
  const root = makeTemporaryDirectory("export-linked-folder-");
  const { repo } = makeRepository(root);
  const nested = path.join(repo, "folder", "submodule");
  fs.mkdirSync(nested, { recursive: true });
  git(nested, "init", "--quiet");
  git(nested, "commit", "--quiet", "--allow-empty", "-m", "nested");
  const baseSha = commitFiles(repo, {});
  fs.renameSync(path.join(repo, "folder"), path.join(root, "outside"));
  fs.symlinkSync("../outside", path.join(repo, "folder"));

  const patch = exportPatch(root, repo, baseSha);
  assert.match(patch, /^diff --git a\/folder b\/folder\nnew file mode 120000$/mu);
  assert.match(patch, /^diff --git a\/folder\/submodule .+\ndeleted file mode 160000$/mu);
});

test("the patch export does not wait for a named pipe in place of .git/info/exclude", () => {
  const root = makeTemporaryDirectory("export-exclude-pipe-");
  const { repo, baseSha } = makeRepository(root);
  fs.writeFileSync(path.join(repo, "source.js"), "work\n");
  fs.mkdirSync(path.join(repo, ".git", "info"), { recursive: true });
  const exclude = path.join(repo, ".git", "info", "exclude");
  fs.rmSync(exclude, { force: true });
  assert.equal(spawnSync("mkfifo", [exclude]).status, 0);
  assert.match(exportPatch(root, repo, baseSha), /^diff --git a\/source\.js/mu);
});

test("_execute-agent.yml removes the agent's git data right after the export", () => {
  const steps = executeAgentSteps();
  const exportAt = steps.findIndex((s) => s.id === "export-patch");
  const { run: script, ...step } = steps[exportAt + 1];
  assert.deepEqual(step, {
    name: "Remove the agent's git data",
    if: "$" + "{{ always() }}",
    shell: "bash",
  });

  const root = makeTemporaryDirectory("execute-agent-git-data-");
  const outside = path.join(root, "outside");
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "config"), "kept\n");
  const layouts = {
    folder: (gitDir) => {
      fs.mkdirSync(path.join(gitDir, "hooks"), { recursive: true });
      fs.writeFileSync(path.join(gitDir, "config"), "");
    },
    "folder without write access": (gitDir) => {
      fs.mkdirSync(path.join(gitDir, "hooks"), { recursive: true });
      fs.writeFileSync(path.join(gitDir, "config"), "");
      fs.chmodSync(path.join(gitDir, "hooks"), 0o000);
      fs.chmodSync(gitDir, 0o500);
      fs.chmodSync(path.dirname(gitDir), 0o500);
    },
    link: (gitDir) => fs.symlinkSync(outside, gitDir),
    file: (gitDir) => fs.writeFileSync(gitDir, "gitdir: ../outside\n"),
    absent: () => {},
  };
  for (const [layout, create] of Object.entries(layouts)) {
    const cwd = path.join(root, layout);
    fs.mkdirSync(cwd);
    fs.writeFileSync(path.join(cwd, "tracked.txt"), "kept\n");
    create(path.join(cwd, ".git"));
    const run = spawnSync("bash", ["-eo", "pipefail", "-c", script], { cwd, encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(fs.readdirSync(cwd), ["tracked.txt"], layout);
  }
  assert.deepEqual(fs.readdirSync(outside), ["config"]);
});

test("_execute-agent.yml clears the context folder right before it stages the context", () => {
  const steps = executeAgentSteps();
  const clearAt = steps.findIndex((s) => s.name === "Clear context folder");
  assert.notEqual(clearAt, -1, "the clearing step exists");
  const checkoutAt = steps.findIndex((s) => s.uses?.startsWith("actions/checkout@"));
  assert.ok(checkoutAt !== -1 && checkoutAt < clearAt);
  const download = steps[clearAt + 1];
  assert.match(download.uses, /^actions\/download-artifact@/u);
  assert.equal(download.with.path, ".automation-context");
  const { run: script, ...step } = steps[clearAt];
  assert.deepEqual(step, { name: "Clear context folder", shell: "bash" });

  const root = makeTemporaryDirectory("execute-agent-context-");
  const outside = path.join(root, "outside");
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "kept.txt"), "kept\n");
  const layouts = {
    folder: (context) => {
      fs.mkdirSync(path.join(context, "nested"), { recursive: true });
      fs.writeFileSync(path.join(context, "nested", "note.md"), "note\n");
    },
    link: (context) => fs.symlinkSync(outside, context),
    file: (context) => fs.writeFileSync(context, "note\n"),
    absent: () => {},
  };
  for (const [layout, create] of Object.entries(layouts)) {
    const cwd = path.join(root, layout);
    fs.mkdirSync(cwd);
    fs.writeFileSync(path.join(cwd, "tracked.txt"), "kept\n");
    create(path.join(cwd, ".automation-context"));
    const run = spawnSync("bash", ["-c", script], { cwd, encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(fs.readdirSync(cwd), ["tracked.txt"], layout);
  }
  assert.deepEqual(fs.readdirSync(outside), ["kept.txt"]);
});

test("_execute-agent.yml gates install-agent-packages on install-packages input and excludes staged .automation-context from git status", () => {
  const wf = readWorkflow("_execute-agent.yml");
  assert.equal(wf.on.workflow_call.inputs["install-packages"]?.type, "boolean");
  assert.equal(wf.on.workflow_call.inputs["install-packages"]?.default, false);

  const steps = executeAgentSteps();
  const installStep = steps.find((s) => s.uses === "$/.github/actions/install-agent-packages");
  assert.ok(installStep, "install-agent-packages step must exist");
  assert.equal(
    evaluate(installStep.if, {
      steps: { opts: { outputs: { "export-patch": "false" } } },
      inputs: { stage: "ad-hoc", "install-packages": true },
    }),
    true,
  );
  assert.equal(
    evaluate(installStep.if, {
      steps: { opts: { outputs: { "export-patch": "false" } } },
      inputs: { stage: "ad-hoc", "install-packages": false },
    }),
    false,
  );

  const stageAt = steps.findIndex((s) => s.name === "Stage context artifact");
  assert.notEqual(stageAt, -1);
  const excludeStep = steps[stageAt + 1];
  assert.equal(excludeStep?.name, "Exclude staged context folder from git status");
  assert.equal(excludeStep?.uses, "$/.github/actions/run-automation-script");
  assert.equal(excludeStep?.with?.runner, "bash");
  assert.equal(excludeStep?.with?.script, "agent-stage-exclude-context.sh");

  const excludeScript = path.join(
    REPO_ROOT,
    ".github",
    "scripts",
    "agent-stage-exclude-context.sh",
  );
  const repo = makeTemporaryDirectory("execute-agent-exclude-context-");
  spawnSync("git", ["init", "-q"], { cwd: repo, encoding: "utf8" });
  fs.mkdirSync(path.join(repo, ".automation-context"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".automation-context", "context.json"), "{}\n");

  const before = spawnSync("git", ["ls-files", "--others", "--exclude-standard"], {
    cwd: repo,
    encoding: "utf8",
  });
  assert.match(before.stdout, /\.automation-context\/context\.json/u);

  for (let i = 0; i < 2; i++) {
    const run = spawnSync("bash", [excludeScript], { cwd: repo, encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
  }

  const after = spawnSync("git", ["ls-files", "--others", "--exclude-standard"], {
    cwd: repo,
    encoding: "utf8",
  });
  assert.equal(after.stdout.trim(), "");
  const excludeLines = fs
    .readFileSync(path.join(repo, ".git", "info", "exclude"), "utf8")
    .split(/\r?\n/u)
    .filter((line) => line === ".automation-context/");
  assert.equal(excludeLines.length, 1);
});

test("_execute-agent.yml stages privileged host runtimes via setup-agent-runner strictly before remove-sudo and checkout", () => {
  const steps = executeAgentSteps();
  const setupAt = steps.findIndex((s) => s.uses === "$/.github/actions/setup-agent-runner");
  const isoAt = steps.findIndex((s) => s.uses === "$/.github/actions/install-subprocess-isolation");
  const checkoutAt = steps.findIndex((s) => s.uses?.startsWith("actions/checkout@"));
  assert.ok(setupAt !== -1 && isoAt !== -1 && checkoutAt !== -1);
  assert.ok(setupAt < isoAt, "setup-agent-runner must run before remove-sudo");
  assert.ok(isoAt < checkoutAt, "remove-sudo must run before checkout");
  assert.equal(
    steps[setupAt].with?.["options-json"],
    "$" + "{{ steps.opts.outputs.resolved-json }}",
  );
});
