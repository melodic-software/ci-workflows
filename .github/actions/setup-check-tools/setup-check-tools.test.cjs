"use strict";

const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { commitFiles, git } = require("#scripts/git-fixtures.cjs");
const { STANDARDS_ROOT } = require("#scripts/standards-checkout-fixture.cjs");
const { makeTemporaryDirectory } = require("#scripts/temporary-directories.cjs");
const { parseWorkflow } = require("#scripts/workflow-yaml.cjs");

const DIFFERENCES = require("./differences.json");

const CLOUD = "components/cloud-environment";
const HOST_TOOLS =
  "awk base64 bash cat chmod cp date dirname env git grep gzip head install jq ln mkdir mktemp mv rm sed sha256sum sort tar timeout tr uname".split(
    " ",
  );
const RECORD = 'env >>"$(dirname "$0")/../environment"\n';
const FAIL = `#!/bin/sh\n${RECORD}exit 1\n`;
const UV_WITH_VENV_ONLY = `#!/bin/sh\n${RECORD}for last; do :; done\n[ "$1" = venv ] && mkdir -p "$last/bin"\n`;
const LEFTHOOK = `#!/bin/sh\n${RECORD}echo hook >.git/hooks/pre-commit\n`;

const read = (...parts) => fs.readFileSync(path.join(...parts), "utf8");
const bareName = (tool) => tool.split("/").at(-1);

function makeRunner(commands) {
  const root = makeTemporaryDirectory("check-tools-");
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  const which = 'for tool; do command -v "$tool"; done';
  const found = execFileSync("bash", ["-c", which, "_", ...HOST_TOOLS], { encoding: "utf8" });
  for (const file of found.trim().split("\n")) {
    fs.symlinkSync(file, path.join(bin, path.basename(file)));
  }
  for (const [name, text] of Object.entries(commands)) {
    fs.writeFileSync(path.join(bin, name), text, { mode: 0o755 });
  }
  const run = (script, args, { cwd = root, env } = {}) =>
    spawnSync("bash", [path.join(__dirname, script), ...args], {
      cwd,
      encoding: "utf8",
      env: {
        PATH: bin,
        RUNNER_TEMP: root,
        GITHUB_PATH: path.join(root, "github-path"),
        GITHUB_ENV: path.join(root, "github-env"),
        STANDARDS_CHECKOUT: STANDARDS_ROOT,
        SECRET_OF_THE_JOB: "secret",
        UV_PYTHON: "3.1.4",
        ...env,
      },
    });
  const problems = () => {
    const file = path.join(root, "check-tools-harness-problems.jsonl");
    return fs.existsSync(file) ? read(file).trim().split("\n").map(JSON.parse) : [];
  };
  return { root, tools: path.join(root, "check-tools"), run, problems };
}

function runWithoutNetwork() {
  const runner = makeRunner({ curl: FAIL, npm: FAIL, sudo: FAIL, uv: UV_WITH_VENV_ONLY });
  return { ...runner, result: runner.run("install.sh", ["tools"]) };
}

function listOfStandards() {
  const setup = read(STANDARDS_ROOT, CLOUD, "setup.sh");
  const reported = setup.matchAll(
    /(?:record_degraded_tool|report_hook_tool) '?([A-Za-z][\w-]*)'? (?!'mktemp)/gu,
  );
  const extensions = setup.matchAll(/^ {2}'[\w-]+\/([\w-]+)\|/gmu);
  return new Set([...reported, ...extensions].map(([, name]) => name));
}

function unexplained(listed, installed) {
  const setup = read(STANDARDS_ROOT, CLOUD, "setup.sh");
  const isListed = (tool) =>
    listed.has(tool) || new RegExp(`(?<![\\w-])${tool}(?![\\w-])`, "u").test(setup);
  return [
    ...[...listed].filter((tool) => !installed.has(tool)),
    ...[...installed].filter((tool) => !isListed(tool)),
  ].filter((tool) => !DIFFERENCES[tool]?.reason);
}

test("a run gets every tool of the list in standards, or a written reason says why not", () => {
  const { problems } = runWithoutNetwork();
  const installed = new Set(problems().map(({ tool }) => bareName(tool)));
  installed.delete("the packages of standards");
  const listed = listOfStandards();
  assert.ok(listed.size > 20 && installed.size > 20, `${listed.size} ${installed.size}`);
  assert.deepEqual(unexplained(listed, installed), []);
  assert.deepEqual(unexplained(new Set([...listed, "new-tool"]), installed), ["new-tool"]);
  assert.deepEqual(unexplained(listed, new Set([...installed, "extra-tool"])), ["extra-tool"]);
  for (const [tool, { where }] of Object.entries(DIFFERENCES)) {
    assert.match(where, /^(?:only-on-computers|only-in-the-cloud|from-the-run)$/u, tool);
  }
});

test("tools that cannot be installed stop nothing, and each is a problem with its name", () => {
  const { root, tools, result, problems } = runWithoutNetwork();
  assert.equal(result.status, 0, result.stderr);
  const named = problems().map(({ tool }) => bareName(tool));
  for (const tool of ["biome", "shellcheck", "gh", "lychee", "gh-actions-lock", "gh-preflight"]) {
    assert.equal(named.filter((name) => name === tool).length, 1, tool);
  }
  assert.ok(named.includes("the packages of standards"));
  assert.ok(problems().every(({ category }) => category === "silent-degradation"));
  assert.equal(read(root, "github-path"), `${tools}/python/bin\n`);
  assert.equal(read(root, "github-env"), `AUTOMATION_CHECK_TOOLS_DIR=${tools}\n`);
});

test("an installer that never starts is a problem too", () => {
  const { run, problems } = makeRunner({ curl: FAIL, npm: FAIL, uv: FAIL });
  assert.equal(run("install.sh", ["tools"]).status, 0);
  assert.ok(problems().some(({ tool }) => tool === "the shared check tools"));
});

test("the installation sees no variable of the job", () => {
  const { root } = runWithoutNetwork();
  const environment = read(root, "environment");
  assert.match(environment, /^XDG_DATA_HOME=/mu);
  assert.match(environment, /^UV_PYTHON=3\.1\.4$/mu);
  assert.doesNotMatch(environment, /SECRET_OF_THE_JOB|^GITHUB_ENV=/mu);
  const { steps } = parseWorkflow(read(__dirname, "action.yml")).runs;
  const withToken = steps.filter((step) => /token|secrets\./iu.test(JSON.stringify(step)));
  assert.deepEqual(
    withToken.map(({ name }) => name),
    ["Fetch the history back to the merge base"],
  );
});

test("a changed hash stops the installation of that tool and names it", () => {
  const work = makeTemporaryDirectory("gh-release-");
  const archive = path.join(work, "gh.tar.gz");
  const setup = read(STANDARDS_ROOT, CLOUD, "setup.sh");
  const release = `gh_${/^GH_VERSION='([^']+)'$/mu.exec(setup)[1]}_linux_amd64`;
  fs.mkdirSync(path.join(work, release, "bin"), { recursive: true });
  fs.writeFileSync(path.join(work, release, "bin/gh"), "#!/bin/sh\necho gh\n", { mode: 0o755 });
  execFileSync("tar", ["-czf", archive, "-C", work, release]);
  const digest = crypto.createHash("sha256").update(fs.readFileSync(archive)).digest("hex");
  const curl = `#!/bin/bash
for word; do
  case "$last" in -o | --output) out="$word" ;; esac
  case "$word" in
    */_shared/*.sh) from='${path.join(__dirname, "../_shared")}'"/\${word##*/}" ;;
    https://github.com/cli/cli/*) from='${archive}' ;;
  esac
  last="$word"
done
[ -n "$from" ] && cp "$from" "$out"
`;

  const install = (sha256) => {
    const { root, tools, run, problems } = makeRunner({
      curl,
      npm: FAIL,
      sudo: FAIL,
      uv: UV_WITH_VENV_ONLY,
    });
    const standards = path.join(root, "standards");
    fs.cpSync(path.join(STANDARDS_ROOT, CLOUD), path.join(standards, CLOUD), { recursive: true });
    const pinned = setup.replace(/^GH_SHA256='[^']+'$/mu, `GH_SHA256='${sha256}'`);
    fs.writeFileSync(path.join(standards, CLOUD, "setup.sh"), pinned);
    run("install.sh", ["tools"], { env: { STANDARDS_CHECKOUT: standards } });
    return {
      isMissing: problems().some(({ tool }) => tool === "gh"),
      isInstalled: fs.existsSync(path.join(tools, "python/bin/gh")),
    };
  };
  assert.deepEqual(install(digest), { isMissing: false, isInstalled: true });
  assert.deepEqual(install("0".repeat(64)), { isMissing: true, isInstalled: false });
});

test("the git hooks are installed in the checkout, and a failure is a problem", () => {
  for (const [lefthook, installed, problem] of [
    [LEFTHOOK, true, undefined],
    [FAIL, false, "git-hooks"],
  ]) {
    const { root, tools, run, problems } = makeRunner({ lefthook });
    const checkout = path.join(root, "checkout");
    fs.mkdirSync(tools);
    fs.mkdirSync(checkout);
    git(checkout, "init", "--quiet");
    fs.mkdirSync(path.join(checkout, ".git/hooks"), { recursive: true });
    commitFiles(checkout, { "lefthook.yml": "pre-commit: {}\n" });
    const result = run("install.sh", ["git-hooks"], { cwd: checkout });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.existsSync(path.join(checkout, ".git/hooks/pre-commit")), installed);
    const author = (key) => git(checkout, "config", "--local", `user.${key}`);
    assert.deepEqual([author("name"), author("email")], ["automation", "automation@localhost"]);
    assert.equal(problems()[0]?.tool.split(":")[0], problem);
    assert.doesNotMatch(read(root, "environment"), /SECRET_OF_THE_JOB/u);
  }
});

test("a shallow checkout gets the history back to the merge base with the default branch", () => {
  const root = makeTemporaryDirectory("merge-base-");
  const origin = path.join(root, "origin");
  fs.mkdirSync(origin);
  git(origin, "init", "--quiet", "--initial-branch=trunk");
  git(origin, "config", "uploadpack.allowAnySHA1InWant", "true");
  commitFiles(origin, { "a.txt": "0" });
  const fork = commitFiles(origin, { "a.txt": "1" });
  git(origin, "checkout", "--quiet", "-b", "change");
  for (const text of ["2", "3"]) commitFiles(origin, { "b.txt": text });
  const head = git(origin, "rev-parse", "HEAD");
  git(origin, "checkout", "--quiet", "trunk");
  for (const text of ["4", "5", "6"]) commitFiles(origin, { "a.txt": text });

  const checkout = path.join(root, "checkout");
  fs.mkdirSync(checkout);
  git(checkout, "init", "--quiet");
  git(checkout, "remote", "add", "origin", pathToFileURL(origin).href);
  git(checkout, "fetch", "--quiet", "--depth=1", "origin", head);
  git(checkout, "checkout", "--quiet", "--detach", head);
  const fetched = spawnSync("bash", [path.join(__dirname, "fetch-merge-base.sh")], {
    cwd: checkout,
    encoding: "utf8",
  });
  assert.equal(fetched.status, 0, fetched.stderr);
  assert.equal(git(checkout, "merge-base", "HEAD", "origin/HEAD"), fork);
  assert.equal(git(checkout, "rev-parse", "--abbrev-ref", "origin/HEAD"), "origin/trunk");
  assert.equal(git(checkout, "rev-parse", "HEAD"), head);
});

test("every agent with a shell gets the tools first and the git hooks last", () => {
  const workflow = parseWorkflow(read(__dirname, "../../workflows/_execute-agent.yml"));
  const steps = Object.values(workflow.jobs).flatMap((job) => job.steps ?? []);
  const uses = steps.map((step) => step.uses?.split("/").at(-1));
  const parts = steps.filter((_, index) => uses[index] === "setup-check-tools");
  assert.deepEqual(
    parts.map((step) => step.with?.part),
    [undefined, "git-hooks"],
  );
  for (const step of parts) assert.match(step.if, /steps\.opts\.outputs\.has-shell == 'true'/u);
  const packages = uses.indexOf("install-agent-packages");
  assert.ok(uses.indexOf("setup-check-tools") < packages);
  assert.equal(uses.lastIndexOf("setup-check-tools"), packages + 1);
});
