"use strict";

const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { parseWorkflow } = require("./workflow-yaml.cjs");

const repositoryRoot = path.join(__dirname, "..", "..");
const fixtures = path.join(__dirname, "fixtures", "zizmor-caller-config");
const { steps } = parseWorkflow(
  fs.readFileSync(
    path.join(repositoryRoot, ".github", "workflows", "pr-audit-workflows.yml"),
    "utf8",
  ),
).jobs.zizmor;
const step = steps.find((entry) => entry?.id === "config");
const checkout = steps.find((entry) => entry?.id === "checkout");
const actionDir = path.join(
  repositoryRoot,
  ".github",
  "actions",
  "resolve-zizmor-config",
);
const findCallerConfigScript = path.join(actionDir, "find-caller-config.sh");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "zizmor-caller-config-"));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

const stubBin = path.join(root, "bin");
fs.mkdirSync(stubBin);
fs.writeFileSync(
  path.join(stubBin, "gh"),
  `#!/usr/bin/env bash
printf '%s\\n' "$*" >>"$STUB_CALLS"
case $STUB_MODE in
  ok) printf 'rules: {}\\n' ;;
  *) cat -- "$STUB_FIXTURES/$STUB_MODE.stderr" >&2; exit 1 ;;
esac
`,
  { mode: 0o755 },
);

const git = (cwd, ...args) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    },
  }).trim();

function pullRequestMergeCheckout(name, baseConfig, { linked = false } = {}) {
  const dir = path.join(root, name);
  fs.mkdirSync(path.join(dir, ".github"), { recursive: true });
  git(dir, "init", "-q");
  fs.writeFileSync(path.join(dir, "README"), "base\n");
  if (linked) {
    fs.mkdirSync(path.join(dir, "config"));
    fs.writeFileSync(path.join(dir, "config", "zizmor.yml"), baseConfig);
    fs.symlinkSync(
      "../config/zizmor.yml",
      path.join(dir, ".github", "zizmor.yml"),
    );
  } else if (baseConfig !== undefined) {
    fs.writeFileSync(path.join(dir, ".github", "zizmor.yml"), baseConfig);
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "base");
  const base = git(dir, "rev-parse", "HEAD");
  fs.rmSync(path.join(dir, ".github", "zizmor.yml"), { force: true });
  fs.writeFileSync(
    path.join(dir, ".github", "zizmor.yml"),
    "rules: {head: edit}\n",
  );
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "head");
  const head = git(dir, "rev-parse", "HEAD");
  const tree = git(dir, "rev-parse", "HEAD^{tree}");
  const merge = git(
    dir,
    "commit-tree",
    tree,
    "-p",
    base,
    "-p",
    head,
    "-m",
    "merge",
  );
  git(dir, "checkout", "-q", "--detach", merge);
  return { dir, base, head };
}

function run(dir, baseSha, mode = "not-found") {
  const temp = fs.mkdtempSync(path.join(root, "tmp-"));
  const output = path.join(temp, "output");
  const calls = path.join(temp, "calls");
  fs.writeFileSync(output, "");
  fs.writeFileSync(calls, "");
  const result = spawnSync("bash", [findCallerConfigScript], {
    cwd: dir,
    encoding: "utf8",
    env: {
      PATH: `${stubBin}:${process.env.PATH}`,
      RUNNER_TEMP: temp,
      GITHUB_OUTPUT: output,
      BASE_SHA: baseSha,
      REPOSITORY: "octo/repo",
      GH_TOKEN: "unused",
      STUB_MODE: mode,
      STUB_CALLS: calls,
      STUB_FIXTURES: fixtures,
    },
  });
  const file = fs.readFileSync(output, "utf8").match(/^file=(.*)$/mu)?.[1];
  return {
    ...result,
    log: result.stdout + result.stderr,
    file,
    calls: fs.readFileSync(calls, "utf8").split("\n").filter(Boolean),
  };
}

test("the workflow delegates caller zizmor config resolution to the resolve-zizmor-config action", () => {
  assert.equal(step.uses, "$/.github/actions/resolve-zizmor-config");
  assert.equal(
    step.with["base-sha"],
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression
    "${{ github.event.pull_request.base.sha }}",
  );
  // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression
  assert.equal(step.with.repository, "${{ github.repository }}");
  // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression
  assert.equal(step.with.token, "${{ github.token }}");
  const actionDoc = parseWorkflow(
    fs.readFileSync(path.join(actionDir, "action.yml"), "utf8"),
  );
  assert.equal(
    actionDoc.runs.steps[0].run.trim(),
    'bash "$GITHUB_ACTION_PATH/find-caller-config.sh"',
  );
});

test("the checkout fetches the merge commit's parents, so the base commit is local", () => {
  assert.equal(checkout.with["fetch-depth"], 2);
});

test("base is the merge commit's first parent: its config is read with git, no API call", () => {
  const { dir, base } = pullRequestMergeCheckout(
    "local-config",
    "rules: {base: yes}\n",
  );
  const result = run(dir, base);
  assert.equal(result.status, 0, result.log);
  assert.deepEqual(result.calls, []);
  assert.equal(fs.readFileSync(result.file, "utf8"), "rules: {base: yes}\n");
  assert.match(
    result.log,
    new RegExp(
      `zizmor config: \\.github/zizmor\\.yml at the base commit ${base}`,
      "u",
    ),
  );
});

test("base is local but its config is a symlink: the API read resolves it, never the link text", () => {
  const { dir, base } = pullRequestMergeCheckout(
    "local-link",
    "rules: {linked: yes}\n",
    { linked: true },
  );
  const result = run(dir, base, "ok");
  assert.equal(result.status, 0, result.log);
  assert.equal(result.calls.length, 1);
  assert.match(
    result.calls[0],
    new RegExp(`contents/\\.github/zizmor\\.yml\\?ref=${base}`, "u"),
  );
  assert.equal(fs.readFileSync(result.file, "utf8"), "rules: {}\n");
});

test("base is local and holds no config: none is used and no API call is made, though the head adds one", () => {
  const { dir, base } = pullRequestMergeCheckout("local-none");
  const result = run(dir, base);
  assert.equal(result.status, 0, result.log);
  assert.deepEqual(result.calls, []);
  assert.equal(result.file, "");
});

test("base is not the first parent: each candidate is read through the API, and a 404 moves to the next", () => {
  const { dir, head } = pullRequestMergeCheckout("api-none");
  const result = run(dir, head, "not-found");
  assert.equal(result.status, 0, result.log);
  assert.equal(result.calls.length, 4);
  assert.match(
    result.calls[0],
    new RegExp(
      `repos/octo/repo/contents/\\.github/zizmor\\.yaml\\?ref=${head}`,
      "u",
    ),
  );
  assert.match(
    result.calls[1],
    new RegExp(
      `repos/octo/repo/contents/\\.github/zizmor\\.yml\\?ref=${head}`,
      "u",
    ),
  );
  assert.equal(result.file, "");
});

test("base is not the first parent: the config the API returns is used", () => {
  const { dir, head } = pullRequestMergeCheckout("api-config");
  const result = run(dir, head, "ok");
  assert.equal(result.status, 0, result.log);
  assert.equal(result.calls.length, 1);
  assert.equal(fs.readFileSync(result.file, "utf8"), "rules: {}\n");
});

test("a rate-limited API read fails the job as a refused read, not a missing config", () => {
  const { dir, head } = pullRequestMergeCheckout("api-rate-limit");
  const result = run(dir, head, "rate-limit");
  assert.equal(result.status, 2, result.log);
  assert.equal(result.calls.length, 1);
  assert.match(
    result.log,
    /::error::GitHub refused the read of \.github\/zizmor\.yaml at the base commit [0-9a-f]{40} \(a rate limit or server error\); re-run once it clears\./u,
  );
  assert.doesNotMatch(result.log, /could not be read/u);
});
