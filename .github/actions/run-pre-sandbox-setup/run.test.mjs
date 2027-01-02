import assert from "node:assert/strict";
import { hash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import temporaryDirectories from "#scripts/temporary-directories.cjs";
import workflowYaml from "#scripts/workflow-yaml";

import gitFixtures from "../../scripts/git-fixtures.cjs";
import { runPreSandboxSetup } from "./run.mjs";

const { commitFiles, git, writeFiles } = gitFixtures;
const { makeTemporaryDirectory } = temporaryDirectories;
const { parseWorkflow } = workflowYaml;

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const COMMAND = "bash scripts/setup.sh";
const NOOP_SCRIPT = "exit 0\n";

const makeSetupDir = () => makeTemporaryDirectory("pre-sandbox-setup-dir-");

function makeCheckout(files) {
  const cwd = makeTemporaryDirectory("pre-sandbox-setup-");
  git(cwd, "init", "--quiet");
  return { cwd, trustedRef: commitFiles(cwd, files) };
}

function setupWith(script, files = {}) {
  const { cwd, trustedRef } = makeCheckout({ "scripts/setup.sh": script, ...files });
  const setupDir = makeSetupDir();
  const setup = (overrides = {}) =>
    runPreSandboxSetup({
      cwd,
      command: COMMAND,
      expectedSha256: hash("sha256", script),
      trustedRef,
      stage: "work-implementation",
      setupDir,
      ...overrides,
    });
  return { cwd, trustedRef, setup, setupDir };
}

test("setup runs the pinned script with its arguments and an environment without tokens", async () => {
  const envDump = path.join(makeTemporaryDirectory("pre-sandbox-env-"), "env-dump.json");
  const script = [
    "set -euo pipefail",
    `node -e 'require("node:fs").writeFileSync(${JSON.stringify(envDump)}, JSON.stringify({ argv: process.argv.slice(1), env: process.env }));' -- "$@"`,
    "",
  ].join("\n");
  const { setup, setupDir } = setupWith(script);
  const secrets = Object.fromEntries(
    [
      "GITHUB_TOKEN",
      "GH_TOKEN",
      "AGENT_CREDENTIAL",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "ANTHROPIC_API_KEY",
      "OPENAI_API_KEY",
      "GEMINI_API_KEY",
      "CODEX_AUTH_JSON",
      "GITHUB_ENV",
      "GITHUB_OUTPUT",
    ].map((name) => [name, "secret"]),
  );

  const outcome = await setup({
    command: `${COMMAND} --ci`,
    stage: "ad-hoc-draft",
    baseEnv: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      PLAYWRIGHT_BROWSERS_PATH: "/opt/playwright-browsers",
      GITHUB_PATH: "/the/path/file/of/the/job",
      ...secrets,
    },
  });

  assert.deepEqual(
    { executed: outcome.executed, launcher: outcome.launcher, args: outcome.args },
    { executed: true, launcher: "bash", args: ["--ci"] },
  );
  const captured = JSON.parse(fs.readFileSync(envDump, "utf8"));
  assert.deepEqual(captured.argv, ["--ci"]);
  assert.equal(captured.env.PLAYWRIGHT_BROWSERS_PATH, "/opt/playwright-browsers");
  assert.equal(captured.env.GIT_TERMINAL_PROMPT, "0");
  assert.equal(captured.env.GIT_NO_REPLACE_OBJECTS, "1");
  for (const name of Object.keys(secrets)) {
    assert.equal(captured.env[name], undefined, `must scrub ${name}`);
  }
  assert.ok(captured.env.GITHUB_PATH.startsWith(`${setupDir}/`), "the PATH of the job stays");
  assert.equal(captured.env.RUNNER_TEMP, captured.env.HOME, "programs stay after the setup");
});

test("setup keeps its HOME and puts the folders in it on the PATH of the agent's shell", async () => {
  const { setup, setupDir } = setupWith(
    [
      "set -e",
      'mkdir -p "$HOME/first" "$HOME/second"',
      'echo tool >"$HOME/second/tool"',
      'printf "%s\\n" "$HOME/first" "$HOME/second" >>"$GITHUB_PATH"',
      "",
    ].join("\n"),
  );
  const { shellPath } = await setup();
  const home = path.join(fs.realpathSync(setupDir), "home");
  assert.equal(shellPath, `${home}/second:${home}/first`);
  assert.equal(fs.readFileSync(path.join(home, "second/tool"), "utf8"), "tool\n");
});

test("setup that adds no folder leaves the PATH of the agent's shell alone", async () => {
  const { setup } = setupWith(NOOP_SCRIPT);
  assert.equal((await setup()).shellPath, "");
});

for (const [name, entry] of [
  ["a folder that the agent can write to", "$PWD/tools"],
  ["a link to a folder outside its HOME", "$HOME/link"],
  ["a link to a folder whose name splits the PATH", "$HOME/colon"],
  ["a link to a folder whose name runs a command", "$HOME/command"],
  ["its HOME itself", "$HOME"],
  ["a relative folder", "tools"],
  ["a folder that does not exist", "$HOME/missing"],
  ["two folders in one line", "$HOME/a:$HOME/b"],
]) {
  test(`setup refuses to put ${name} on the PATH of the agent's shell`, async () => {
    const { setup } = setupWith(
      `set -e
mkdir -p tools "$HOME/a" "$HOME/b" "$HOME/c:d" "$HOME/"'$(id)'
ln -s "$PWD/tools" "$HOME/link"
ln -s "$HOME/c:d" "$HOME/colon"
ln -s "$HOME/"'$(id)' "$HOME/command"
echo "${entry}" >>"$GITHUB_PATH"
`,
      { ".gitignore": "tools/\n" },
    );
    await assert.rejects(setup(), /to GITHUB_PATH, but .* Fix: install the tools in \$HOME/u);
  });
}

test("setup runs a node script and a directly executed script", async () => {
  const nodeScript =
    'import fs from "node:fs"; fs.writeFileSync("ran.log", process.argv.slice(2).join(","));\n';
  const directScript = "#!/usr/bin/env sh\nprintf '%s' \"$1\" >ran.log\n";
  const { cwd, trustedRef } = makeCheckout({
    ".gitignore": "ran.log\n",
    "scripts/setup.mjs": nodeScript,
    "scripts/direct.sh": (file) => fs.writeFileSync(file, directScript, { mode: 0o755 }),
  });
  for (const [command, script, expected] of [
    ["node scripts/setup.mjs --mode=fast", nodeScript, "--mode=fast"],
    ["./scripts/direct.sh ok", directScript, "ok"],
  ]) {
    await runPreSandboxSetup({
      cwd,
      command,
      expectedSha256: hash("sha256", script),
      trustedRef,
      stage: "ad-hoc",
      setupDir: makeSetupDir(),
    });
    assert.equal(fs.readFileSync(path.join(cwd, "ran.log"), "utf8"), expected);
    fs.unlinkSync(path.join(cwd, "ran.log"));
  }
});

test("setup refuses an unsupported stage, workspace overrides, a bad digest, a link, a missing script and an invalid command", async () => {
  const { setup } = setupWith(NOOP_SCRIPT, {
    "linked.sh": (file) => fs.symlinkSync("scripts/setup.sh", file),
  });
  const refusals = [
    ...[
      "code-review",
      "security-review",
      "spec-verify",
      "pull-request-unblocking",
      "exploration",
      "research",
      "code-simplification",
      "code-tidying",
      "architecture-scanning",
    ].map((stage) => [{ stage }, /not permitted on stage/u]),
    [{ trustedPromptsOnly: "false" }, /trusted-prompts-only=true/u],
    ...["", "not-a-sha", "0".repeat(63)].map((expectedSha256) => [
      { expectedSha256 },
      /64-hex trusted default-branch expectedSha256/u,
    ]),
    [{ expectedSha256: "0".repeat(64) }, /script digest mismatch for scripts\/setup\.sh/u],
    [{ command: "bash linked.sh" }, /refuses symlink path segment: linked\.sh/u],
    [{ command: "bash missing.sh" }, /target does not exist: missing\.sh/u],
    ...[
      "bash -c id",
      "node -e process.exit(0)",
      "bash ../outside.sh",
      "bash scripts/setup.sh && id",
      "curl https://example.com",
    ].map((command) => [{ command }, /failed validation/u]),
  ];
  for (const [overrides, message] of refusals) {
    await assert.rejects(setup(overrides), message, JSON.stringify(overrides));
  }
  assert.deepEqual(await setup({ command: "" }), { executed: false, status: 0 });
});

const HELPER_SCRIPT = "source scripts/helper.sh\n";

test("setup rejects ignored leftovers before a trusted script can load them", async () => {
  const { cwd, setup } = setupWith(HELPER_SCRIPT, { ".gitignore": "scripts/helper.sh\n" });
  writeFiles(cwd, { "scripts/helper.sh": "true\n" });
  await assert.rejects(setup(), /differs from the trusted default-branch commit.*helper\.sh/u);
});

test("setup checks the actual index and reads tracked files even with stale index flags", async () => {
  const helper = "scripts/helper.sh";
  const { cwd, setup } = setupWith(HELPER_SCRIPT, { [helper]: "true\n" });
  git(cwd, "update-index", "--assume-unchanged", helper);
  writeFiles(cwd, { [helper]: "exit 0\n" });
  await assert.rejects(setup(), /differs from the trusted default-branch commit.*helper\.sh/u);
  git(cwd, "update-index", "--no-assume-unchanged", helper);
  git(cwd, "add", helper);
  writeFiles(cwd, { [helper]: "true\n" });
  await assert.rejects(setup(), /differs from the trusted default-branch commit.*helper\.sh/u);
});

test("setup refuses to leave HEAD on another commit even if its tree is identical", async () => {
  const { setup } = setupWith(
    "git -c user.name=a -c user.email=a@b.c commit --no-gpg-sign --allow-empty -qm x\n",
  );
  await assert.rejects(setup(), /trusted default-branch commit/u);
});

test("setup refuses a WIP commit that keeps the script but changes a helper it loads", async () => {
  const { cwd, setup } = setupWith(HELPER_SCRIPT, { "scripts/helper.sh": "true\n" });
  const sentinel = path.join(makeTemporaryDirectory("pre-sandbox-sentinel-"), "ran");
  const tamperedHelper = { "scripts/helper.sh": `touch ${sentinel}\n` };

  writeFiles(cwd, tamperedHelper);
  await assert.rejects(setup(), /differs from the trusted default-branch commit.*helper\.sh/u);

  commitFiles(cwd, tamperedHelper);
  await assert.rejects(setup(), /runs only on the trusted default-branch commit/u);
  await assert.rejects(
    setup({ trustedRef: "" }),
    /runs only on the trusted default-branch commit/u,
  );

  assert.equal(fs.existsSync(sentinel), false, "the changed helper never runs");
});

for (const [name, script] of [
  ["writes a file that is not ignored", "echo x >generated.txt"],
  ["changes a tracked file", "echo x >>tracked.txt"],
  ["deletes a tracked file", "rm tracked.txt"],
  [
    "stages a change then restores just the file",
    "echo x >>tracked.txt; git add tracked.txt; git restore --source=HEAD tracked.txt",
  ],
  [
    "commits its output",
    "echo x >>tracked.txt; git -c user.name=a -c user.email=a@b.c commit --no-gpg-sign -qam x",
  ],
  [
    "hides its output in .git/info/exclude",
    "mkdir -p .git/info; echo generated.txt >.git/info/exclude; echo x >generated.txt",
  ],
  [
    "hides a change in the index",
    "git update-index --assume-unchanged tracked.txt; echo x >>tracked.txt",
  ],
]) {
  test(`setup fails when the script ${name}`, async () => {
    const { setup } = setupWith(`set -e\n${script}\n`, { "tracked.txt": "base\n" });
    await assert.rejects(
      setup(),
      /changed files that Git does not ignore\. Fix: .*\.gitignore: .*(?:generated|tracked)\.txt/u,
    );
  });
}

test("setup keeps ignored outputs and discards changes to Git hooks and settings", async () => {
  const home = makeTemporaryDirectory("pre-sandbox-home-");
  const userSettings = "[user]\n\tname = Runner\n";
  writeFiles(home, { ".gitconfig": userSettings });
  const { cwd, trustedRef, setup } = setupWith(
    [
      "set -e",
      'test "$(git config user.name)" = Runner',
      "mkdir -p public-games .git/hooks",
      "echo data >public-games/data.json",
      "echo 'exit 1' >.git/hooks/post-checkout",
      "git config core.hooksPath .husky",
      "git config --global core.hooksPath .husky",
      'git config --file "$HOME/.gitconfig" core.hooksPath .husky',
      "",
    ].join("\n"),
    { ".gitignore": "public-games/\n" },
  );
  const settings = fs.readFileSync(path.join(cwd, ".git", "config"), "utf8");

  await setup({ baseEnv: { PATH: process.env.PATH, HOME: home } });

  assert.equal(fs.readFileSync(path.join(cwd, "public-games/data.json"), "utf8"), "data\n");
  assert.equal(fs.existsSync(path.join(cwd, ".git/hooks/post-checkout")), false);
  assert.equal(fs.readFileSync(path.join(cwd, ".git", "config"), "utf8"), settings);
  assert.equal(fs.readFileSync(path.join(home, ".gitconfig"), "utf8"), userSettings);
  assert.equal(git(cwd, "rev-parse", "HEAD"), trustedRef);
});

test("a failed setup restores Git configuration and the original hook links", async () => {
  const { cwd, setup } = setupWith("git config core.hooksPath .husky\nexit 1\n");
  const hooks = path.join(cwd, ".git/hooks");
  fs.mkdirSync(hooks, { recursive: true });
  fs.symlinkSync("shared-hook", path.join(hooks, "post-checkout"));
  const readSettings = () => fs.readFileSync(path.join(cwd, ".git/config"), "utf8");
  const settings = readSettings();
  await assert.rejects(setup(), /exited with status 1/u);
  assert.equal(readSettings(), settings);
  assert.equal(fs.readlinkSync(path.join(hooks, "post-checkout")), "shared-hook");
});

test("workflows enforce default-branch sourcing, commit pinning, and setup before the target checkout for setup.preSandboxCommand", () => {
  const expr = (body) => `\${{ ${body} }}`;
  const readWf = (name) =>
    parseWorkflow(fs.readFileSync(path.join(REPO_ROOT, ".github", "workflows", name), "utf8"));

  const execSteps = readWf("_execute-agent.yml").jobs["run-agent"].steps;
  const stepNames = execSteps.map(({ name }) => name);
  const ordered = [
    "Install the system packages that the default branch declares",
    "Install subprocess isolation on Linux runners",
    "Check out the trusted default-branch commit for setup",
    "Run pre-sandbox setup command",
    "Check out target repository",
    "Remove setup outputs that the target commit does not ignore",
    "Record checkout base SHA",
    "Download prior checkpoint patch",
    "Apply prior checkpoint patch",
    "Install the repository's locked packages",
  ];
  assert.deepEqual(
    stepNames.filter((name) => ordered.includes(name)),
    ordered,
  );
  const [systemPackages, isolation, trustedCheckout, setup, targetCheckout, removal] = ordered.map(
    (name) => execSteps.find((step) => step.name === name),
  );
  const hasCommand = "steps.opts.outputs.pre-sandbox-command != ''";
  const setupIsConfigured = expr(hasCommand);
  assert.equal(trustedCheckout.if, setupIsConfigured);
  assert.equal(systemPackages.if, expr(`${hasCommand} && runner.os == 'Linux'`));
  assert.deepEqual(systemPackages.env, {
    GH_TOKEN: expr("github.token"),
    TRUSTED_REF: trustedCheckout.with.ref,
  });
  assert.deepEqual(isolation.with, { "remove-sudo": "true" });
  assert.equal(setup.if, setupIsConfigured);
  assert.deepEqual(trustedCheckout.with, {
    ref: expr("steps.opts.outputs.pre-sandbox-trusted-ref"),
    "persist-credentials": false,
  });
  assert.equal(setup.with["trusted-ref"], trustedCheckout.with.ref);
  assert.equal(setup.with["expected-sha256"], expr("steps.opts.outputs.pre-sandbox-script-sha256"));
  assert.deepEqual(targetCheckout.env, {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "core.hooksPath",
    GIT_CONFIG_VALUE_0: "/dev/null",
  });
  assert.deepEqual(targetCheckout.with, {
    ref: expr("steps.opts.outputs.checkout-ref"),
    clean: expr("steps.pre-sandbox-setup.outcome != 'success'"),
    "persist-credentials": false,
  });
  assert.equal(removal.if, expr("steps.pre-sandbox-setup.outcome == 'success'"));
  const adapter = execSteps.find((step) => step.id === "adapter");
  assert.equal(
    adapter.env.AUTOMATION_INVOKE_SHELL_PATH,
    expr(`steps.${setup.id}.outputs.shell-path`),
  );
  const patchExport = execSteps.find((step) => step.id === "export-patch");
  assert.equal(patchExport.env.SETUP_OUTPUTS, expr(`steps.${removal.id}.outputs.setup-outputs`));

  for (const [file, controlJob] of [
    ["ad-hoc-agent.yml", "resolve-ad-hoc"],
    ["implement-work-item.yml", "select-work-slot"],
  ]) {
    const job = readWf(file).jobs[controlJob];
    const checkout = job.steps.find(({ uses }) =>
      String(uses ?? "").startsWith("actions/checkout@"),
    );
    assert.equal(
      checkout?.with?.ref,
      expr("github.event.repository.default_branch"),
      `${file}#${controlJob} must explicitly check out default_branch`,
    );
    assert.equal(
      job.outputs["pre-sandbox-command"],
      expr("steps.config.outputs.setup-pre-sandbox-command"),
      `${file} must source pre-sandbox-command strictly from steps.config.outputs (never caller options-json)`,
    );
    assert.equal(
      job.outputs["pre-sandbox-script-sha256"],
      expr("steps.config.outputs.setup-pre-sandbox-script-sha256"),
      `${file} must pin pre-sandbox-script-sha256 strictly from steps.config.outputs`,
    );
    assert.equal(
      job.outputs["pre-sandbox-trusted-ref"],
      expr("steps.config.outputs.setup-trusted-ref"),
      `${file} must pin pre-sandbox-trusted-ref strictly from steps.config.outputs`,
    );
  }
});

test("every workflow whose agent has a shell passes on whether to install Playwright", () => {
  const configured = "steps.config.outputs.setup-install-playwright || 'false'";
  for (const [file, controlJob, value] of [
    [
      "ad-hoc-agent.yml",
      "resolve-ad-hoc",
      `steps.prepare.outputs.mode != 'readonly' && ${configured}`,
    ],
    ["implement-work-item.yml", "select-work-slot", configured],
    ["unblock-pull-request.yml", "resolve-unblock", configured],
  ]) {
    const text = fs.readFileSync(path.join(REPO_ROOT, ".github", "workflows", file), "utf8");
    assert.equal(
      parseWorkflow(text).jobs[controlJob].outputs["install-playwright"],
      `\${{ ${value} }}`,
      file,
    );
  }
});
