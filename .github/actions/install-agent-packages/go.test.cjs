"use strict";

const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { makeTemporaryDirectory } = require("#scripts/temporary-directories.cjs");
const { needsAbility } = require("#scripts/test-abilities.cjs");

const {
  assertLinksStayInside,
  assertRefused,
  failingGit,
  findCommand,
  makeCheckout,
  makePrograms,
  runInstall,
  withBwrap,
  writeFiles,
} = require("./checkout-fixture.cjs");

function fakeGo() {
  return makePrograms({
    go: `
downloads="$GOMODCACHE/cache/download"
mkdir -p "$downloads/example.com/dep/@v"
printf '%s\\t%s\\t%s\\t%s\\t%s\\n' "$PWD" "$GOPROXY" "$GOTOOLCHAIN" "$GOWORK" "$*" >>"$downloads/go.log"
touch "$downloads/example.com/dep/@v/v1.0.0.zip" "$downloads/example.com/dep/@v/list"
`,
  });
}

test(
  "nested go.sum modules are downloaded inside bwrap, and an agent that gets only PATH uses them",
  withBwrap,
  async () => {
    const made = makeCheckout({
      "go.work": "go 1.24.0\n\nuse ./evil\n",
      "tools/claude-statusline/go.mod": "module example.com/statusline\n\ngo 1.24.0\n",
      "tools/claude-statusline/go.sum": "example.com/dep v1.0.0 h1:abc=\n",
    });
    const pathFile = path.join(made.root, "github-path");
    const { PATH } = fakeGo();

    const run = await runInstall(made, "go.sh", { PATH, GITHUB_PATH: pathFile });
    assert.equal(run.code, 0, run.output);
    assert.equal(run.problems, "");
    assert.equal(run.changed, "");
    const log = path.join(run.temp, "agent-go/download/go.log");
    assert.match(
      fs.readFileSync(log, "utf8"),
      /tools\/claude-statusline\thttps:\/\/proxy\.golang\.org\tlocal\toff\tmod download/u,
    );
    const downloads = path.join(run.temp, "agent-go/download");
    assert.deepEqual(fs.readdirSync(path.join(downloads, "example.com/dep/@v")), ["v1.0.0.zip"]);
    const agentPath = `${fs.readFileSync(pathFile, "utf8").trim()}:${PATH}`;
    execFileSync("go", ["build", "./..."], {
      cwd: made.root,
      env: { PATH: agentPath, TMPDIR: made.root },
    });
    const agentLog = path.join(made.root, "go-mod/cache/download/go.log");
    assert.equal(
      fs.readFileSync(agentLog, "utf8"),
      `${made.root}\tfile://${downloads},https://proxy.golang.org\tlocal\t\tbuild ./...\n`,
    );
    assertLinksStayInside(run.temp, "agent-go");
  },
);

test("go.mod with a safe in-repository relative replace is allowed", withBwrap, async () => {
  const made = makeCheckout({
    "shared/go.mod": "module example.com/shared\n\ngo 1.24.0\n",
    "tools/app/go.mod":
      "module example.com/app\n\ngo 1.24.0\n\nreplace example.com/shared => ../../shared\n",
    "tools/app/go.sum": "example.com/dep v1.0.0 h1:abc=\n",
  });
  const { PATH } = fakeGo();

  const run = await runInstall(made, "go.sh", { PATH });
  assert.equal(run.code, 0, run.output);
  assert.equal(run.problems, "");
});

for (const [label, goMod] of Object.entries({
  "single-line relative replace":
    "module example.com/app\n\ngo 1.24.0\n\nreplace example.com/x => ../../outside\n",
  "multi-line replace block":
    "module example.com/app\n\ngo 1.24.0\n\nreplace (\n\texample.com/x => ../../outside\n)\n",
  "quoted absolute replace":
    'module example.com/app\n\ngo 1.24.0\n\nreplace example.com/x => "/etc/passwd"\n',
  "backtick-quoted replace":
    "module example.com/app\n\ngo 1.24.0\n\nreplace example.com/x => `../../outside`\n",
  "quoted double-slash replace":
    'module example.com/app\n\ngo 1.24.0\n\nreplace example.com/x => "..//..//outside"\n',
  "quoted path with space":
    'module example.com/app\n\ngo 1.24.0\n\nreplace example.com/x => "./a b/../../outside"\n',
  "escaped replace path":
    'module example.com/app\n\ngo 1.24.0\n\nreplace example.com/x => "\\x2e./../outside"\n',
})) {
  test(`go.mod with a ${label} is refused`, withBwrap, async () => {
    const made = makeCheckout({
      "app/go.mod": goMod,
      "app/go.sum": "example.com/x v1.0.0 h1:abc=\n",
    });
    const { PATH } = fakeGo();

    const run = await runInstall(made, "go.sh", { PATH });
    assertRefused(run, /replace directive|quoted or escaped replace/u);
  });
}

test("go.mod replace whose target go.mod is a symlink is refused", withBwrap, async () => {
  const made = makeCheckout({
    "outside.mod": "module example.com/outside\n\ngo 1.24.0\n",
    "tools/app/go.mod":
      "module example.com/app\n\ngo 1.24.0\n\nreplace example.com/shared => ../../shared\n",
    "tools/app/go.sum": "example.com/dep v1.0.0 h1:abc=\n",
  });
  fs.mkdirSync(path.join(made.checkout, "shared"), { recursive: true });
  fs.symlinkSync("../outside.mod", path.join(made.checkout, "shared/go.mod"));
  made.commit();
  const { PATH } = fakeGo();

  const run = await runInstall(made, "go.sh", { PATH });
  assertRefused(run, /regular go\.mod file/u);
});

test("a git that cannot list the go.sum files stops the install", async () => {
  const made = makeCheckout({
    "go.mod": "module example.com/app\n\ngo 1.24.0\n",
    "go.sum": "example.com/dep v1.0.0 h1:abc=\n",
  });
  const { PATH } = makePrograms({ go: "exit 0", ...failingGit });

  const run = await runInstall(made, "go.sh", { PATH });
  assertRefused(run, /git could not list the tracked go\.sum files/u);
  assert.match(run.output, /planted failure/u);
});

const hasGo = spawnSync("bash", ["-c", "command -v go"]).status === 0;
const withGo = needsAbility("run the Go toolchain", hasGo);
const unreachable = "http://127.0.0.1:9";

function publishModule(root) {
  const name = "example.com/dep@v1.0.0";
  const files = writeFiles(path.join(root, "source"), {
    [`${name}/go.mod`]: "module example.com/dep\n\ngo 1.24.0\n",
    [`${name}/dep.go`]: 'package dep\n\nconst Greeting = "from the module"\n',
  });
  const versions = writeFiles(path.join(root, "published/example.com/dep/@v"), {
    list: "v1.0.0\n",
    "v1.0.0.info": { Version: "v1.0.0" },
    "v1.0.0.mod": "module example.com/dep\n\ngo 1.24.0\n",
  });
  const zip = path.join(versions, "v1.0.0.zip");
  const writeZip =
    "import sys, zipfile\nfor f in sys.argv[2:]: zipfile.ZipFile(sys.argv[1], 'a').write(f)";
  execFileSync("python3", ["-c", writeZip, zip, `${name}/go.mod`, `${name}/dep.go`], {
    cwd: files,
  });
  return `file://${path.join(root, "published")}`;
}

function makeAgentGo() {
  const root = fs.realpathSync(makeTemporaryDirectory("agent-go-"));
  const app = writeFiles(path.join(root, "app"), {
    "go.mod": "module example.com/app\n\ngo 1.24.0\n\nrequire example.com/dep v1.0.0\n",
    "main.go":
      'package main\n\nimport "example.com/dep"\n\nfunc main() { println(dep.Greeting) }\n',
  });
  const env = {
    PATH: process.env.PATH,
    HOME: path.join(root, "home"),
    TMPDIR: path.join(root, "tmp"),
    GOCACHE: execFileSync("go", ["env", "GOCACHE"], { encoding: "utf8" }).trim(),
    HTTPS_PROXY: unreachable,
  };
  for (const folder of ["agent/bin", "home", "tmp"]) {
    fs.mkdirSync(path.join(root, folder), { recursive: true });
  }
  const installed = path.join(root, "installed");
  execFileSync("go", ["mod", "tidy"], {
    cwd: app,
    env: {
      ...env,
      GOMODCACHE: installed,
      GOFLAGS: "-modcacherw",
      GOPROXY: publishModule(root),
      GOSUMDB: "off",
      GOTOOLCHAIN: "local",
    },
  });
  const downloads = path.join(root, "agent/download");
  fs.renameSync(path.join(installed, "cache/download"), downloads);
  fs.rmSync(path.join(downloads, "example.com/dep/@v/list"));
  fs.symlinkSync(findCommand("go"), path.join(root, "agent/go"));
  fs.copyFileSync(path.join(__dirname, "go-command.sh"), path.join(root, "agent/bin/go"));
  const go = (args, extra = {}) =>
    spawnSync("bash", [path.join(root, "agent/bin/go"), ...args], {
      cwd: app,
      encoding: "utf8",
      env: { ...env, ...extra },
    });
  return { root, downloads, go };
}

test(
  "the agent's go builds from the downloaded modules without network, and its module cache can be deleted",
  withGo,
  () => {
    const { root, downloads, go } = makeAgentGo();
    const before = fs.readdirSync(downloads, { recursive: true });
    const run = go(["run", "."]);
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stderr, /^from the module$/mu);
    assert.deepEqual(fs.readdirSync(downloads, { recursive: true }), before);
    const cache = path.join(root, "tmp/go-mod");
    const extracted = path.join(cache, "example.com/dep@v1.0.0");
    assert.equal(fs.statSync(extracted).mode & 0o200, 0o200);
    fs.rmSync(cache, { recursive: true });
    assert.equal(fs.existsSync(cache), false);
  },
);

test(
  "the agent's go gets new modules from the public proxy and checks them against the public checksum database",
  withGo,
  () => {
    const { root, downloads, go } = makeAgentGo();
    const names = ["GOPROXY", "GOSUMDB", "GONOSUMDB", "GOTOOLCHAIN", "GOFLAGS", "GOMODCACHE"];
    const { stdout } = go(["env", "-json", ...names], { GOFLAGS: "-mod=mod" });
    assert.deepEqual(JSON.parse(stdout), {
      GOPROXY: `file://${downloads},https://proxy.golang.org`,
      GOSUMDB: "sum.golang.org",
      GONOSUMDB: "",
      GOTOOLCHAIN: "local",
      GOFLAGS: "-mod=mod -modcacherw",
      GOMODCACHE: path.join(root, "tmp/go-mod"),
    });
    const refused = go(["get", "example.com/other@v1.0.0"]);
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /proxy\.golang\.org\/example\.com\/other/u);
  },
);
