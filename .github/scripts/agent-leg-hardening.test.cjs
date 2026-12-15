"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { test } = require("node:test");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.join(__dirname, "..", "..");
const INSTALL_SCRIPT = path.join(
  REPO_ROOT,
  ".github",
  "actions",
  "run-factory-core",
  "install-check-tools.sh",
);

function readWorkflow(name) {
  return parseWorkflow(
    fs.readFileSync(path.join(REPO_ROOT, ".github", "workflows", name), "utf8"),
  );
}

test("_agent-leg.yml turns on the outside-read block for the run-claude-cli leg", () => {
  const step = readWorkflow("_agent-leg.yml").jobs["run-agent-leg"].steps.find(
    (s) => s.id === "agent-claude",
  );
  assert.equal(step?.with?.["block-outside-reads"], "true");
});

test("_execute-agent.yml probes bubblewrap on self-hosted Linux before a claude-code leg runs", () => {
  const steps = readWorkflow("_execute-agent.yml").jobs["run-agent"].steps;
  const probeAt = steps.findIndex(
    (s) => s.name === "Verify bubblewrap on self-hosted runners",
  );
  const adapterAt = steps.findIndex((s) => s.id === "adapter");
  assert.ok(probeAt !== -1, "the bubblewrap probe step exists");
  assert.ok(probeAt < adapterAt, "the probe runs before the agent");
  const probe = steps[probeAt];
  assert.match(probe.if, /runner\.environment == 'self-hosted'/u);
  assert.match(probe.if, /runner\.os == 'Linux'/u);
  assert.match(
    probe.if,
    /\(steps\.prepare\.outputs\.harness \|\| inputs\.harness \|\| 'claude-code'\) == 'claude-code'/u,
  );
  assert.match(probe.run, /bwrap --unshare-pid --dev-bind \/ \/ true/u);
  assert.match(probe.run, /exit 1/u);
});

test("review-pull-request.yml no longer declares the ignored block-outside-reads input", () => {
  const review = readWorkflow("review-pull-request.yml");
  assert.equal(
    Object.hasOwn(review.on.workflow_call.inputs, "block-outside-reads"),
    false,
  );
});

const TOOLS_REQUESTED =
  "inputs.tools-to-install != '' && inputs.tools-to-install != '[]'";

function legRunsCondition(steps) {
  const leg = steps.find((s) => s.id === "agent-claude");
  return String(leg.if)
    .replace(/^\$\{\{\s*/u, "")
    .replace(/\s*\}\}$/u, "");
}

function agentLegSteps() {
  return readWorkflow("_agent-leg.yml").jobs["run-agent-leg"].steps;
}

test("_agent-leg.yml installs requested check tools in the checkout for a run-claude-cli leg and opens that directory to the leg read-only, only when tools are requested", () => {
  const steps = agentLegSteps();
  const at = (pick) => steps.findIndex(pick);
  const choose = steps.find((s) => s.id === "check-tools-dir");
  assert.equal(
    choose.env.TOOLS_DIR,
    "$" +
      `{{ ${TOOLS_REQUESTED} && steps.prepare-leg.outputs.adapter == 'claude' && inputs.claude-runner == 'legacy' && format('{0}/.factory-check-tools', github.workspace) || '' }}`,
  );
  assert.match(choose.run, /^echo "dir=\$TOOLS_DIR" >>"\$GITHUB_OUTPUT"$/u);
  const legCondition = legRunsCondition(steps);
  assert.ok(
    choose.env.TOOLS_DIR.includes(`&& ${legCondition} &&`),
    "the tool directory is chosen under the same condition the legacy claude leg runs under",
  );
  const ensure = steps.find((s) => s.name === "Ensure requested check tools");
  const leg = steps.find((s) => s.id === "agent-claude");
  assert.ok(at((s) => s.id === "prepare-leg") < at((s) => s === choose));
  assert.ok(at((s) => s === choose) < at((s) => s === ensure));
  assert.ok(at((s) => s === ensure) < at((s) => s === leg));
  assert.equal(ensure.if, `\${{ ${TOOLS_REQUESTED} }}`);
  const dir = "$" + "{{ steps.check-tools-dir.outputs.dir }}";
  assert.equal(ensure.env.FACTORY_CHECK_TOOLS_DIR, dir);
  assert.equal(leg.with["add-dirs"], dir);
  assert.equal(leg.with["read-only-paths"], dir);
});

function git(cwd, ...args) {
  const run = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "test",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
    },
  });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout.trim();
}

test("check tools installed in the checkout never reach the exported workspace patch", () => {
  const root = makeTemporaryDirectory("agent-leg-tools-");
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "--quiet");
  fs.writeFileSync(path.join(repo, "tracked.txt"), "before\n");
  git(repo, "add", "tracked.txt");
  git(repo, "commit", "--quiet", "-m", "base");
  const baseSha = git(repo, "rev-parse", "HEAD");

  const toolsDir = path.join(repo, ".factory-check-tools");
  const excludeFile = path.join(repo, ".git", "info", "exclude");
  fs.mkdirSync(path.dirname(excludeFile), { recursive: true });
  fs.writeFileSync(excludeFile, "*.swp");
  const installInto = () =>
    spawnSync("bash", [INSTALL_SCRIPT], {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        FACTORY_CHECK_TOOLS_DIR: toolsDir,
        FACTORY_CHECK_TOOLS: "[]",
      },
    });
  const install = installInto();
  assert.equal(install.status, 0, install.stderr);
  const again = installInto();
  assert.equal(again.status, 1, "an existing tool directory is refused");
  assert.match(
    again.stderr,
    /already exists; the check tool directory must be created fresh/u,
  );
  const exclude = fs.readFileSync(excludeFile, "utf8");
  assert.deepEqual(exclude.split("\n"), [
    "*.swp",
    "/.factory-check-tools/",
    "",
  ]);

  fs.mkdirSync(path.join(toolsDir, "bin"), { recursive: true });
  fs.writeFileSync(path.join(toolsDir, "bin", "shfmt"), "#!/bin/sh\n", {
    mode: 0o755,
  });
  fs.writeFileSync(excludeFile, "");
  git(repo, "check-ignore", "--quiet", ".factory-check-tools/bin/shfmt");
  git(repo, "add", "-f", ".factory-check-tools/bin/shfmt");
  fs.writeFileSync(path.join(repo, "tracked.txt"), "after\n");
  fs.writeFileSync(path.join(repo, "added.txt"), "new\n");

  const exportStep = agentLegSteps().find((s) => s.id === "export-patch");
  const output = path.join(root, "github-output");
  const run = spawnSync("bash", ["-c", exportStep.run], {
    cwd: repo,
    encoding: "utf8",
    env: {
      ...process.env,
      LANE: "work",
      LEG_ID: "primary",
      RUN_ATTEMPT: "1",
      BASE_SHA: baseSha,
      RUNNER_TEMP: root,
      GITHUB_OUTPUT: output,
    },
  });
  assert.equal(run.status, 0, run.stderr);
  const patchPath = fs
    .readFileSync(output, "utf8")
    .match(/^artifact-path=(.+)$/mu)[1];
  const patch = fs.readFileSync(patchPath, "utf8");
  assert.match(patch, /^diff --git a\/added\.txt b\/added\.txt$/mu);
  assert.match(patch, /^diff --git a\/tracked\.txt b\/tracked\.txt$/mu);
  assert.doesNotMatch(patch, /factory-check-tools/u);
});

test("install-check-tools.sh refuses the checkout root, an existing directory or link, a link into another checkout, and a directory outside any checkout", () => {
  const root = makeTemporaryDirectory("agent-leg-tools-outside-");
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "--quiet");
  const install = spawnSync("bash", [INSTALL_SCRIPT], {
    cwd: repo,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      FACTORY_CHECK_TOOLS_DIR: repo,
      FACTORY_CHECK_TOOLS: "[]",
    },
  });
  assert.equal(install.status, 1);
  assert.match(install.stderr, /must be a subdirectory of the checkout/u);

  const elsewhere = path.join(root, "elsewhere");
  fs.mkdirSync(elsewhere);
  git(elsewhere, "init", "--quiet");
  fs.symlinkSync(elsewhere, path.join(repo, "tools-link"));
  const committed = path.join(repo, "committed-tools");
  fs.mkdirSync(committed);
  const committedInstall = spawnSync("bash", [INSTALL_SCRIPT], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      FACTORY_CHECK_TOOLS_DIR: committed,
      FACTORY_CHECK_TOOLS: "[]",
    },
  });
  assert.equal(committedInstall.status, 1);
  assert.match(committedInstall.stderr, /already exists/u);
  const linkedInstall = spawnSync("bash", [INSTALL_SCRIPT], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      FACTORY_CHECK_TOOLS_DIR: path.join(repo, "tools-link"),
      FACTORY_CHECK_TOOLS: "[]",
    },
  });
  assert.equal(linkedInstall.status, 1);
  assert.match(linkedInstall.stderr, /already exists/u);
  const linkInstall = spawnSync("bash", [INSTALL_SCRIPT], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      GITHUB_WORKSPACE: repo,
      FACTORY_CHECK_TOOLS_DIR: path.join(repo, "tools-link", "tools"),
      FACTORY_CHECK_TOOLS: "[]",
    },
  });
  assert.equal(linkInstall.status, 1);
  assert.match(linkInstall.stderr, /must be a subdirectory of the checkout/u);

  const outside = path.join(root, "outside", "tools");
  fs.mkdirSync(path.dirname(outside));
  const outsideInstall = spawnSync("bash", [INSTALL_SCRIPT], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      GIT_CEILING_DIRECTORIES: root,
      FACTORY_CHECK_TOOLS_DIR: outside,
      FACTORY_CHECK_TOOLS: "[]",
    },
  });
  assert.equal(outsideInstall.status, 1);
  assert.match(
    outsideInstall.stderr,
    /^::error::FACTORY_CHECK_TOOLS_DIR must be a subdirectory of the checkout/mu,
  );
  assert.equal(fs.existsSync(outside), false);
});

test("install-check-tools.sh keeps uv tool environments and Python inside the checkout's tool directory", () => {
  const root = makeTemporaryDirectory("agent-leg-tools-uv-");
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "--quiet");
  const fakeBin = path.join(root, "bin");
  fs.mkdirSync(fakeBin);
  for (const tool of [
    "bash",
    "awk",
    "grep",
    "dirname",
    "git",
    "install",
    "mktemp",
    "rm",
    "mkdir",
  ]) {
    const resolved = spawnSync("bash", ["-c", `command -v ${tool}`], {
      encoding: "utf8",
    }).stdout.trim();
    fs.symlinkSync(resolved, path.join(fakeBin, tool));
  }
  const record = path.join(root, "uv-env");
  fs.writeFileSync(
    path.join(fakeBin, "uv"),
    `#!/bin/sh\nprintf '%s\\n' "$UV_TOOL_DIR" "$UV_PYTHON_INSTALL_DIR" "$UV_TOOL_BIN_DIR" >"${record}"\n`,
    { mode: 0o755 },
  );
  const toolsDir = path.join(repo, ".factory-check-tools");
  const install = spawnSync(path.join(fakeBin, "bash"), [INSTALL_SCRIPT], {
    encoding: "utf8",
    env: {
      PATH: fakeBin,
      RUNNER_TEMP: root,
      FACTORY_CHECK_TOOLS_DIR: toolsDir,
      FACTORY_CHECK_TOOLS: '["ruff"]',
    },
  });
  assert.equal(install.status, 0, install.stderr);
  const realTools = fs.realpathSync(toolsDir);
  assert.deepEqual(fs.readFileSync(record, "utf8").trim().split("\n"), [
    path.join(realTools, "uv-tools"),
    path.join(realTools, "uv-python"),
    path.join(realTools, "bin"),
  ]);
});

test("install-check-tools.sh adds the exclude line only once when a reused checkout already has it", () => {
  const root = makeTemporaryDirectory("agent-leg-tools-reused-");
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "--quiet");
  const excludeFile = path.join(repo, ".git", "info", "exclude");
  fs.mkdirSync(path.dirname(excludeFile), { recursive: true });
  fs.writeFileSync(excludeFile, "/.factory-check-tools/\n");
  const install = spawnSync("bash", [INSTALL_SCRIPT], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      FACTORY_CHECK_TOOLS_DIR: path.join(repo, ".factory-check-tools"),
      FACTORY_CHECK_TOOLS: "[]",
    },
  });
  assert.equal(install.status, 0, install.stderr);
  assert.equal(
    fs.readFileSync(excludeFile, "utf8"),
    "/.factory-check-tools/\n",
  );
});
