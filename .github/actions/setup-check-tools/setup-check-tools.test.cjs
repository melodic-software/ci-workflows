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
const { needsAbility } = require("#scripts/test-abilities.cjs");
const { parseWorkflow } = require("#scripts/workflow-yaml.cjs");

const { withBwrap } = require("../install-agent-packages/checkout-fixture.cjs");

const DIFFERENCES = require("./differences.json");

const CLOUD = "components/cloud-environment";
const HOST_TOOLS =
  "awk base64 bash bwrap cat chmod cp date dirname env find git grep gzip head install jq ln mkdir mktemp mv od rm sed sha256sum sort tail tar tee timeout touch tr uname".split(
    " ",
  );
const RECORD = 'env >>"$(dirname "$0")/../environment"\n';
const FAIL = `#!/bin/sh\n${RECORD}exit 1\n`;
const UV_WITH_VENV_ONLY = `#!/bin/sh\n${RECORD}for last; do :; done\n[ "$1" = venv ] && mkdir -p "$last/bin"\n`;
const HOOKS_OF_A_COMMIT = ["commit-msg", "pre-commit", "prepare-commit-msg"];
const OTHER_HOOKS = ["post-checkout", "post-index-change", "pre-push", "reference-transaction"];
const INSTALL_HOOKS = `for hook in ${[...HOOKS_OF_A_COMMIT, ...OTHER_HOOKS].join(" ")}; do
  echo hook >.git/hooks/$hook
done
`;
const OFFLINE_PACKAGES = "Python and the packages of check-jsonschema";
const LEFT_OUT =
  "The hook pre-push is left out on purpose, because git would run it outside the sandbox of the agent.";
const REFUSED_HOOKS = ["The agent ran without: git-hooks"];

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
    const lines = fs.existsSync(file) ? read(file).split("\n").filter(Boolean) : [];
    return lines.map((line) => JSON.parse(line));
  };
  const tools = path.join(root, "check-tools");
  const missing = () => {
    const lines = read(tools, "missing-tools").trim().split("\n");
    return lines.map((line) => line.split("\t")[0]).filter(Boolean);
  };
  return { root, tools, run, problems, missing };
}

function installHooks({
  install = INSTALL_HOOKS,
  settings = "{}",
  hasBwrap = true,
  isRepository = true,
}) {
  const lefthook = `#!/bin/sh\n[ "$1" = dump ] && exec cat lefthook.yml\n${install}`;
  const runner = makeRunner({ lefthook });
  const checkout = path.join(runner.root, "checkout");
  if (!hasBwrap) fs.rmSync(path.join(runner.root, "bin/bwrap"), { force: true });
  fs.mkdirSync(checkout);
  fs.mkdirSync(runner.tools);
  if (isRepository) {
    git(checkout, "init", "--quiet");
    commitFiles(checkout, { "lefthook.yml": settings });
  }
  fs.writeFileSync(
    path.join(runner.root, ".gitconfig"),
    `[core]\n\thooksPath = ${runner.root}/other\n`,
  );
  const result = runner.run("install.sh", ["git-hooks"], {
    cwd: checkout,
    env: { HOME: runner.root },
  });
  assert.equal(result.status, 0, result.stderr);
  const hooks = path.join(checkout, ".git/hooks");
  return {
    ...runner,
    checkout,
    stdout: result.stdout,
    hooks: fs.existsSync(hooks) ? fs.readdirSync(hooks).sort() : [],
    summaries: runner.problems().map(({ summary }) => summary),
  };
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

const isListed = (listed, tool) =>
  listed.has(tool) ||
  new RegExp(`(?<![\\w-])${tool}(?![\\w-])`, "u").test(read(STANDARDS_ROOT, CLOUD, "setup.sh"));

function unexplained(listed, installed) {
  return [
    ...[...listed].filter((tool) => !installed.has(tool)),
    ...[...installed].filter((tool) => !isListed(listed, tool)),
  ].filter((tool) => !DIFFERENCES[tool]?.reason);
}

test("a run gets every tool of the list in standards, or a written reason says why not", () => {
  const { missing } = runWithoutNetwork();
  const installed = new Set(missing().map(bareName));
  installed.delete("the packages of standards");
  installed.delete(OFFLINE_PACKAGES);
  const listed = listOfStandards();
  assert.ok(listed.size > 20 && installed.size > 20, `${listed.size} ${installed.size}`);
  assert.deepEqual(unexplained(listed, installed), []);
  assert.deepEqual(unexplained(new Set([...listed, "new-tool"]), installed), ["new-tool"]);
  assert.deepEqual(unexplained(listed, new Set([...installed, "extra-tool"])), ["extra-tool"]);
  for (const [tool, { where }] of Object.entries(DIFFERENCES)) {
    assert.match(where, /^(?:only-on-computers|only-in-the-cloud|from-the-run)$/u, tool);
    const isOnlyInTheCloud = where === "only-in-the-cloud";
    assert.equal(installed.has(tool), isOnlyInTheCloud, `${tool}: this entry is out of date`);
    assert.equal(isListed(listed, tool), !isOnlyInTheCloud, `${tool}: this entry is out of date`);
  }
});

test("tools that cannot be installed stop nothing, and the result of the run names each", async () => {
  const { root, tools, result, problems, missing } = runWithoutNetwork();
  assert.equal(result.status, 0, result.stderr);
  const named = missing().map(bareName);
  for (const tool of ["biome", "shellcheck", "gh", "lychee", "gh-preflight"]) {
    assert.equal(named.filter((name) => name === tool).length, 1, tool);
  }
  assert.ok(named.includes("the packages of standards"));
  assert.ok(problems().every(({ category }) => category === "silent-degradation"));
  assert.ok(problems().every(({ subject }) => subject === "check tools"));

  const workspace = path.join(root, "workspace");
  const own = { category: "tool-error", summary: "a problem that the agent recorded" };
  fs.mkdirSync(path.join(workspace, ".automation-context"), { recursive: true });
  fs.writeFileSync(
    path.join(workspace, ".automation-context/harness-problems.jsonl"),
    JSON.stringify(own),
  );
  const { executeCommandAsync } = await import("../run-automation-core/cli.ts");
  const { RUNNER_TEMP, AUTOMATION_RUN_RESULT_FILE } = process.env;
  Object.assign(process.env, { RUNNER_TEMP: root, AUTOMATION_RUN_RESULT_FILE: "" });
  const { outputs } = await executeCommandAsync({
    command: "report-harness-problems",
    workspaceDir: workspace,
    stage: "work-implementation",
    payload: {},
  });
  for (const [name, value] of Object.entries({ RUNNER_TEMP, AUTOMATION_RUN_RESULT_FILE })) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  const reported = JSON.parse(outputs["result-json"]).harnessProblems;
  const names = reported.join(", ").split(/, |: /u);
  const [{ summary }] = outputs["harness-problem-reports"]
    .split("\n")
    .flatMap((line) => (line === "" ? [] : JSON.parse(line)))
    .filter(({ subject }) => subject === "check tools");
  assert.ok(
    summary.startsWith(`The agent ran without ${named.length} tools, among them: `),
    summary,
  );
  assert.deepEqual(
    summary
      .split(": ")[1]
      .split(", ")
      .filter((name) => !named.includes(name)),
    [],
  );
  assert.ok(named.length > 20 && reported.length <= 5, `${named.length} ${reported.length}`);
  assert.deepEqual(
    named.filter((name) => !names.includes(name)),
    [],
  );
  assert.ok(reported.some((problem) => problem.includes(own.summary)));
  assert.match(outputs["harness-problem-reports"], /"subject":"check tools"/u);
  assert.equal(read(root, "github-path"), `${tools}/python/bin\n`);
  assert.equal(read(root, "github-env"), `AUTOMATION_CHECK_TOOLS_DIR=${tools}\n`);
});

test("an installer that never starts is a problem too", () => {
  const { run, problems } = makeRunner({ curl: FAIL, npm: FAIL, uv: FAIL });
  assert.equal(run("install.sh", ["tools"]).status, 0);
  assert.deepEqual(
    problems().map(({ summary }) => summary),
    [
      `The agent ran without: the shared check tools, ${OFFLINE_PACKAGES}, the packages of standards`,
    ],
  );
});

function runInstallerThatReports(missing, exitCode) {
  const runner = makeRunner({ npm: "#!/bin/sh\n", uv: "#!/bin/sh\n" });
  const standards = path.join(runner.root, "standards");
  const installer = path.join(standards, CLOUD, "install-git-hook-tools.sh");
  fs.mkdirSync(path.dirname(installer), { recursive: true });
  fs.writeFileSync(installer, `printf '${missing}' >"$1/missing-tools"\nexit ${exitCode}\n`);
  const result = runner.run("install.sh", ["tools"], { env: { STANDARDS_CHECKOUT: standards } });
  return { ...runner, ...result, summaries: runner.problems().map(({ summary }) => summary) };
}

test("an installer that is stopped halfway is a problem, whatever it had reported", () => {
  for (const earlier of ["", "gh\tno network\n"]) {
    assert.match(runInstallerThatReports(earlier, 124).summaries[0], /the shared check tools/u);
  }
});

test("a tool that has no build for the machine is a notice, and the agent reads the reason", () => {
  const reason = " has no pinned build for Linux ";
  assert.ok(read(STANDARDS_ROOT, CLOUD, "setup.sh").includes(reason));
  const withoutBuild = `selene\tselene${reason}arm64\n`;
  const { stdout, summaries } = runInstallerThatReports(withoutBuild, 1);
  assert.match(stdout, /^::notice::The agent runs without selene: /mu);
  assert.doesNotMatch(stdout, /^::warning::/mu);
  const machine = execFileSync("uname", ["-sm"], { encoding: "utf8" }).trim();
  const named = `The agent ran without: selene (no pinned build for ${machine})`;
  assert.deepEqual(summaries, [named]);
  const both = runInstallerThatReports(`${withoutBuild}gh\tno network\n`, 1);
  assert.deepEqual(
    both.problems().map(({ subject, summary }) => [subject, summary]),
    [
      ["check tools", "The agent ran without: gh"],
      [undefined, named],
    ],
  );
  assert.equal(both.run("install.sh", ["git-hooks"]).status, 0);
  assert.deepEqual(both.missing(), ["selene", "gh", "git-hooks"]);
  assert.deepEqual(
    both.problems().map(({ summary }) => summary),
    ["The agent ran without: gh", named, ...REFUSED_HOOKS],
  );
});

test("Python or a package that uv finds only with a network is a problem of the run", () => {
  const missingOffline = (uv) => {
    const runner = makeRunner({ npm: "#!/bin/sh\n", ...(uv && { uv }) });
    const standards = path.join(runner.root, "standards");
    const installer = path.join(standards, CLOUD, "install-git-hook-tools.sh");
    fs.mkdirSync(path.dirname(installer), { recursive: true });
    fs.writeFileSync(installer, "exit 0\n");
    runner.run("install.sh", ["tools"], { env: { STANDARDS_CHECKOUT: standards } });
    return runner.missing();
  };
  assert.deepEqual(missingOffline("#!/bin/sh\n"), []);
  for (const command of ["venv", "pip"]) {
    const fails = `#!/bin/sh\n[ "$1 $UV_OFFLINE" != "${command} 1" ]\n`;
    assert.deepEqual(missingOffline(fails), [OFFLINE_PACKAGES], command);
  }
  assert.deepEqual(missingOffline(undefined), [OFFLINE_PACKAGES], "no uv");
});

const CHECK_JSONSCHEMA = path.join(__dirname, "../check-jsonschema");
const withUv = needsAbility("run uv", spawnSync("uv", ["--version"]).status === 0);

test(
  "an agent gets Python and the packages of check-jsonschema without a network",
  withUv,
  async (t) => {
    const { createIsolatedHomeLayout } = await import("#automation-core/agent-execution");
    const { default: pin } = parseWorkflow(read(CHECK_JSONSCHEMA, "action.yml")).inputs[
      "python-version"
    ];
    const root = makeTemporaryDirectory("offline-python-");
    const createVenv = (env) =>
      spawnSync(
        "bash",
        [path.join(CHECK_JSONSCHEMA, "create-venv.sh"), fs.mkdtempSync(path.join(root, "venv-"))],
        { encoding: "utf8", env: { UV_MANAGED_PYTHON: "1", UV_PYTHON: pin, ...env } },
      );
    const offline = (tools) => {
      process.env.AUTOMATION_CHECK_TOOLS_DIR = tools;
      const { homeDir: HOME, xdgDataHome: XDG_DATA_HOME } = createIsolatedHomeLayout(root);
      const env = { PATH: process.env.PATH, HOME, UV_OFFLINE: "1" };
      return [createVenv(env), createVenv({ ...env, XDG_DATA_HOME })];
    };
    const { AUTOMATION_CHECK_TOOLS_DIR: saved } = process.env;
    t.after(() => {
      if (saved === undefined) delete process.env.AUTOMATION_CHECK_TOOLS_DIR;
      else process.env.AUTOMATION_CHECK_TOOLS_DIR = saved;
    });

    const tools = path.join(root, "check-tools");
    const { UV_CACHE_DIR: _, UV_PYTHON_INSTALL_DIR: __, ...job } = process.env;
    const online = createVenv({
      ...job,
      HOME: path.join(tools, "home"),
      UV_PYTHON: pin,
      XDG_DATA_HOME: path.join(tools, "share"),
    });
    assert.equal(online.status, 0, online.stderr);
    for (const { status, stderr } of offline(tools)) assert.equal(status, 0, stderr);

    for (const folder of ["share/uv", "home/.cache/uv"]) {
      const incomplete = fs.mkdtempSync(path.join(root, "incomplete-"));
      fs.cpSync(tools, incomplete, { recursive: true, verbatimSymlinks: true });
      fs.rmSync(path.join(incomplete, folder), { recursive: true });
      for (const { status } of offline(incomplete)) assert.equal(status, 1, folder);
    }
  },
);

test("the run of an agent prepares the Python version that check-jsonschema asks for", () => {
  const { default: pin } = parseWorkflow(read(CHECK_JSONSCHEMA, "action.yml")).inputs[
    "python-version"
  ];
  const workflow = read(__dirname, "../../workflows/_execute-agent.yml");
  const { steps } = parseWorkflow(workflow).jobs["run-agent"];
  const versions = steps.flatMap(({ uses = "", with: inputs }) =>
    uses.endsWith("/setup-uv") ? [inputs["python-version"]] : [],
  );
  assert.deepEqual(versions, [pin]);
});

test("text that a pull request controls cannot give the runner a command", withBwrap, () => {
  const spoof = ["##[add-mask]true", "::add-mask::true"];
  const { stdout } = installHooks({
    install: `printf '%s\\n' ${spoof.map((line) => `'${line}'`).join(" ")}\nexit 1\n`,
  });
  const [, , quoted] = /^::stop-commands::([0-9a-f]{32})\n([\s\S]*?)\n::\1::$/mu.exec(stdout);
  for (const line of spoof) {
    assert.ok(quoted.includes(line));
    assert.ok(!stdout.replace(quoted, "").includes(line));
  }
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
  const machine = process.arch === "arm64" ? "arm64" : "amd64";
  const release = `gh_${/^GH_VERSION='([^']+)'$/mu.exec(setup)[1]}_linux_${machine}`;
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
    const { root, tools, run, missing } = makeRunner({
      curl,
      npm: FAIL,
      sudo: FAIL,
      uv: UV_WITH_VENV_ONLY,
    });
    const standards = path.join(root, "standards");
    fs.cpSync(path.join(STANDARDS_ROOT, CLOUD), path.join(standards, CLOUD), { recursive: true });
    const pinned = setup.replaceAll(/^(GH_SHA256(?:_ARM64)?)='[^']+'$/gmu, `$1='${sha256}'`);
    fs.writeFileSync(path.join(standards, CLOUD, "setup.sh"), pinned);
    run("install.sh", ["tools"], { env: { STANDARDS_CHECKOUT: standards } });
    return {
      isMissing: missing().includes("gh"),
      isInstalled: fs.existsSync(path.join(tools, "python/bin/gh")),
    };
  };
  assert.deepEqual(install(digest), { isMissing: false, isInstalled: true });
  assert.deepEqual(install("0".repeat(64)), { isMissing: true, isInstalled: false });
});

test(
  "only the hooks of a commit stay in the checkout, and a failure is a problem",
  withBwrap,
  () => {
    for (const [install, expected] of [
      [INSTALL_HOOKS, []],
      [`${INSTALL_HOOKS}exit 1\n`, REFUSED_HOOKS],
    ]) {
      const { checkout, hooks, stdout, summaries, tools } = installHooks({ install });
      assert.deepEqual(hooks, HOOKS_OF_A_COMMIT);
      const line = `The agent has these git hooks: ${hooks.join(", ")}. ${LEFT_OUT}\n`;
      assert.ok(stdout.includes(line), stdout);
      assert.ok(read(tools, "git-hooks.log").endsWith(line));
      const author = (key) => git(checkout, "config", "--local", `user.${key}`);
      assert.deepEqual([author("name"), author("email")], ["automation", "automation@localhost"]);
      assert.deepEqual(summaries, expected);
    }
  },
);

test(
  "lefthook can write only the hooks and their remotes, and sees no variable of the job",
  withBwrap,
  () => {
    const targets = ["new-file", ".git/config", ".git/commondir", "../check-tools/python/bin/git"];
    const { checkout, hooks, summaries } = installHooks({
      install: `env >.git/info/environment
mkdir -p ../check-tools/python/bin
for target in ${targets.join(" ")}; do echo '# written' >>"$target"; done
${INSTALL_HOOKS}`,
    });
    const isWritten = (target) => {
      const file = path.join(checkout, target);
      return fs.existsSync(file) && read(file).includes("# written");
    };
    assert.deepEqual(targets.filter(isWritten), []);
    assert.deepEqual([hooks, summaries], [HOOKS_OF_A_COMMIT, []]);
    const environment = read(checkout, ".git/info/environment");
    assert.match(environment, /^GIT_ALLOW_PROTOCOL=https$/mu);
    assert.doesNotMatch(environment, /SECRET_OF_THE_JOB/u);
  },
);

test("a run without git hooks says so", () => {
  const { stdout, tools } = installHooks({ hasBwrap: false });
  const line = `The agent has these git hooks: none. ${LEFT_OUT}\n`;
  assert.ok(stdout.includes(line), stdout);
  assert.equal(read(tools, "git-hooks.log"), line);
});

test("hooks that cannot be installed are one problem", () => {
  for (const missing of [{ hasBwrap: false }, { isRepository: false }]) {
    const { hooks, summaries } = installHooks(missing);
    assert.deepEqual([hooks, summaries], [[], REFUSED_HOOKS], JSON.stringify(missing));
  }
});

test(
  "lefthook gets no remote that git could read as an option or fetch without https",
  withBwrap,
  () => {
    const git_url = "https://github.com/example/hooks";
    const withRemotes = (...remotes) => JSON.stringify({ remotes });
    for (const settings of [
      "{}",
      withRemotes({ git_url }),
      withRemotes({ git_url, ref: "main" }),
    ]) {
      const { hooks, summaries } = installHooks({ settings });
      assert.deepEqual([hooks, summaries], [HOOKS_OF_A_COMMIT, []], settings);
    }
    for (const settings of [
      withRemotes({ git_url: "--upload-pack=touch written" }),
      withRemotes({ git_url }, { git_url: "git@github.com:example/hooks" }),
      withRemotes({ git_url, ref: "--upload-pack=touch written" }),
      withRemotes({ ref: "main" }),
      "not a configuration",
      "",
    ]) {
      const { hooks, summaries } = installHooks({ settings });
      assert.deepEqual([hooks, summaries], [[], REFUSED_HOOKS], settings);
    }
  },
);

test("a shallow checkout gets the history back to the merge base with the base branch of the run", () => {
  const root = makeTemporaryDirectory("merge-base-");
  const origin = path.join(root, "origin");
  fs.mkdirSync(origin);
  git(origin, "init", "--quiet", "--initial-branch=trunk");
  git(origin, "config", "uploadpack.allowAnySHA1InWant", "true");
  commitFiles(origin, { "a.txt": "0" });
  const fork = commitFiles(origin, { "a.txt": "1" });
  git(origin, "checkout", "--quiet", "-b", "parent/change");
  const parent = commitFiles(origin, { "parent.txt": "1" });
  git(origin, "checkout", "--quiet", "-b", "change");
  for (const text of ["2", "3"]) commitFiles(origin, { "b.txt": text });
  const head = git(origin, "rev-parse", "HEAD");
  git(origin, "checkout", "--quiet", "trunk");
  for (const text of ["4", "5", "6"]) commitFiles(origin, { "a.txt": text });

  for (const [BASE_REF, branch, mergeBase] of [
    ["", "trunk", fork],
    ["not-on-origin", "trunk", fork],
    ["parent/change", "parent/change", parent],
  ]) {
    const checkout = fs.mkdtempSync(path.join(root, "checkout-"));
    git(checkout, "init", "--quiet");
    git(checkout, "remote", "add", "origin", pathToFileURL(origin).href);
    git(checkout, "fetch", "--quiet", "--depth=1", "origin", head);
    git(checkout, "checkout", "--quiet", "--detach", head);
    const fetched = spawnSync("bash", [path.join(__dirname, "fetch-merge-base.sh")], {
      cwd: checkout,
      encoding: "utf8",
      env: { ...process.env, BASE_REF },
    });
    assert.equal(fetched.status, 0, fetched.stderr);
    assert.equal(git(checkout, "merge-base", "HEAD", "origin/HEAD"), mergeBase);
    assert.equal(git(checkout, "show", `${mergeBase}:a.txt`), "1");
    assert.equal(git(checkout, "rev-parse", "--abbrev-ref", "origin/HEAD"), `origin/${branch}`);
    assert.equal(git(checkout, "rev-parse", "HEAD"), head);
  }
});

test("a history that cannot be fetched is a problem that the agent is told", () => {
  const { root, run, problems } = makeRunner({});
  const origin = path.join(root, "origin");
  fs.mkdirSync(origin);
  git(origin, "init", "--quiet");
  commitFiles(origin, { "a.txt": "1" });
  const checkout = path.join(root, "checkout");
  git(root, "clone", "--quiet", origin, checkout);
  const fetchHistory = () =>
    assert.equal(run("install.sh", ["history"], { cwd: checkout }).status, 0);

  const problem = {
    category: "silent-degradation",
    subject: "merge base",
    silentFailure: true,
    summary: "The agent ran without: the history back to the base branch",
  };

  fetchHistory();
  assert.deepEqual(problems(), []);
  git(checkout, "checkout", "--quiet", "--orphan", "unrelated");
  commitFiles(checkout, { "b.txt": "1" });
  fetchHistory();
  assert.deepEqual(problems(), [problem]);
  fs.rmSync(origin, { recursive: true });
  fetchHistory();
  assert.deepEqual(problems(), [problem, problem]);
  const { steps } = parseWorkflow(read(__dirname, "action.yml")).runs;
  assert.match(steps.at(-1).run, /install\.sh" history$/u);
});

test("missing system packages are installed while sudo is there, and only then", () => {
  const sudo = '#!/bin/sh\nprintf "%s\\n" "$*" >>"$(dirname "$0")/../sudo"\n';
  const { root, run, problems } = makeRunner({ sudo });
  assert.equal(run("install.sh", ["system-packages"]).status, 0);
  assert.match(read(root, "sudo"), /^-n apt-get .* install .* gawk systemd$/mu);
  assert.deepEqual(problems(), []);

  const present = makeRunner({ sudo, gawk: FAIL, "systemd-analyze": FAIL });
  assert.equal(present.run("install.sh", ["system-packages"]).status, 0);
  assert.equal(fs.existsSync(path.join(present.root, "sudo")), false);

  const { steps } = parseWorkflow(read(__dirname, "../setup-agent-runner/action.yml")).runs;
  const step = steps.find((entry) => entry.with?.part === "system-packages");
  assert.match(step.if, /has-shell == 'true'/u);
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
  assert.match(parts[0].with["base-ref"], /outputs\.base-branch \|\| .*outputs\.base-ref/u);
  const uv = steps[uses.indexOf("setup-check-tools") - 1];
  assert.equal(uv.uses, "$/.github/actions/setup-uv");
  assert.equal(uv.if, parts[0].if);
  assert.equal(uv["continue-on-error"], true);
  const packages = uses.indexOf("install-agent-packages");
  assert.ok(uses.indexOf("setup-check-tools") < packages);
  assert.equal(uses.lastIndexOf("setup-check-tools"), packages + 1);
});
