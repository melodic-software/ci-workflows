"use strict";

const assert = require("node:assert/strict");
const { execFile, execFileSync, spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { after, before, test } = require("node:test");

const { evaluate } = require("./actions-expression.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const GITHUB_DIR = path.join(__dirname, "..");
const DISPATCH = path.join(GITHUB_DIR, "actions/run-automation-script/dispatch-bash.sh");
const SCRIPT = "agent-stage-install-packages.sh";
const NPM = execFileSync("bash", ["-c", "command -v npm"], { encoding: "utf8" }).trim();
const SINK = ".automation-context/harness-problems.jsonl";

const bwrapWorks = spawnSync("bwrap", ["--ro-bind", "/", "/", "true"]).status === 0;
const withBwrap = { skip: !bwrapWorks && !process.env.CI && "bwrap cannot run here" };

const { steps } = parseWorkflow(
  fs.readFileSync(path.join(GITHUB_DIR, "workflows/_execute-agent.yml"), "utf8"),
).jobs["run-agent"];

function writeFiles(directory, files) {
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(directory, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
  }
  return directory;
}

const registry = { tarballs: new Map(), npmPath: "" };

function publish(name, version) {
  const source = writeFiles(makeTemporaryDirectory("registry-package-"), {
    "package/package.json": { name, version, scripts: { postinstall: "touch ran" } },
    "package/index.js": `module.exports = "${name} ${version}";\n`,
  });
  const tarball = execFileSync("tar", ["-czf", "-", "-C", source, "package"]);
  const url = `/${name}/-/${name}-${version}.tgz`;
  registry.tarballs.set(url, tarball);
  return {
    version,
    resolved: `https://registry.npmjs.org${url}`,
    integrity: `sha512-${createHash("sha512").update(tarball).digest("base64")}`,
    hasInstallScript: true,
  };
}

const sample = publish("sample", "1.0.0");
const server = http.createServer(({ url }, response) => {
  const tarball = registry.tarballs.get(url);
  if (tarball) return response.end(tarball);
  const versions = { "1.0.0": { name: url.slice(1), version: "1.0.0", dist: {} } };
  return response.end(JSON.stringify({ name: url.slice(1), versions }));
});

before(async () => {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const bin = makeTemporaryDirectory("registry-npm-");
  const wrapper = `#!/bin/sh
case " $* " in
*" --registry=https://registry.npmjs.org/ "*)
  set -- "$@" --registry=http://127.0.0.1:${server.address().port}/ ;;
esac
'${NPM}' "$@" --fetch-retry-mintimeout=1 --fetch-retry-maxtimeout=1 || exit
env >node_modules/environment
`;
  fs.writeFileSync(path.join(bin, "npm"), wrapper, { mode: 0o755 });
  registry.npmPath = `${bin}:${process.env.PATH}`;
});
after(() => server.close());

const manifest = { name: "fixture", version: "1.0.0", dependencies: { sample: "1.0.0" } };
const lockOf = (root, packages) => ({
  name: root.name,
  version: root.version,
  lockfileVersion: 3,
  requires: true,
  packages: { "": root, ...packages },
});
const lock = lockOf(manifest, { "node_modules/sample": sample });
const good = {
  ".gitignore": "node_modules/\n",
  "package.json": manifest,
  "package-lock.json": lock,
};

function makeCheckout(files) {
  const root = fs.realpathSync(makeTemporaryDirectory("agent-packages-"));
  const checkout = writeFiles(path.join(root, "checkout"), files);
  const git = (...args) => execFileSync("git", args, { cwd: checkout, encoding: "utf8" });
  const commit = () => {
    git("add", "--all", "--force", ":!.automation-context");
    git("commit", "--quiet", "--no-verify", "--message=base");
  };
  git("init", "--quiet");
  git("config", "user.name", "test");
  git("config", "user.email", "test@example.invalid");
  git("config", "commit.gpgsign", "false");
  commit();
  writeFiles(checkout, { ".automation-context/context.json": "{}" });
  return { root, checkout, git, commit };
}

async function install({ root, checkout, git }) {
  const temp = path.join(root, "temp");
  fs.mkdirSync(temp);
  const step = steps.find(({ with: options }) => options?.script === SCRIPT);
  const { code, output } = await new Promise((resolve) => {
    execFile(
      "bash",
      [DISPATCH],
      {
        cwd: checkout,
        env: {
          ...process.env,
          PATH: registry.npmPath,
          AUTOMATION_SCRIPT: step.with.script,
          RUNNER_TEMP: temp,
          CLAUDE_CODE_OAUTH_TOKEN: "planted-token",
        },
      },
      (error, stdout, stderr) => resolve({ code: error?.code ?? 0, output: stdout + stderr }),
    );
  });
  assert.deepEqual(fs.readdirSync(temp), [], "the temporary folder is empty again");
  const has = (file) => fs.existsSync(path.join(checkout, file));
  const read = (file) => (has(file) ? fs.readFileSync(path.join(checkout, file), "utf8") : "");
  return {
    code,
    output,
    has,
    read,
    problems: read(SINK),
    changed: git("status", "--porcelain", "--", ".", ":!.automation-context"),
  };
}

function assertNothingInstalled(run, reason) {
  assert.equal(run.code, 1, run.output);
  assert.match(run.problems, reason);
  assert.match(run.output, reason);
  assert.equal(run.has("node_modules"), false);
  assert.equal(run.changed, "");
}

test("an agent that edits gets the packages after the bubblewrap probe and before it starts", () => {
  const at = steps.findIndex((step) => step.with?.script === SCRIPT);
  const probeAt = steps.findIndex(({ name }) => name?.startsWith("Verify bubblewrap"));
  const step = steps[at];
  assert.ok(probeAt !== -1 && probeAt < at);
  assert.equal(steps[at + 1].id, "adapter");
  assert.equal(step.env, undefined);
  const runsFor = (exportPatch) =>
    evaluate(step.if, { steps: { opts: { outputs: { "export-patch": exportPatch } } } });
  assert.equal(runsFor("true"), true);
  assert.equal(runsFor("false"), false);
  const goesOnFor = (stage) => evaluate(step["continue-on-error"], { inputs: { stage } });
  assert.equal(goesOnFor("pull-request-unblocking"), true);
  assert.equal(goesOnFor("work-implementation"), false);
});

test("the locked packages are installed without running a script", withBwrap, async () => {
  const run = await install(
    makeCheckout({
      ...good,
      ".npmrc": "ignore-scripts=false\nregistry=http://127.0.0.1:9/\n",
      "package.json": { ...manifest, scripts: { postinstall: "touch root-ran" } },
    }),
  );
  assert.equal(run.code, 0, run.output);
  assert.match(run.read("node_modules/sample/index.js"), /sample 1\.0\.0/u);
  assert.equal(run.has("node_modules/sample/ran"), false);
  assert.equal(run.has("root-ran"), false);
  assert.equal(run.problems, "");
  assert.equal(run.changed, "");
  const environment = run.read("node_modules/environment");
  assert.match(environment, /^HOME=.*\/temp\/locked-packages\./mu);
  assert.doesNotMatch(environment, /planted-token|RUNNER_TEMP/u);
});

test("a lock file that does not match package.json stops the install", withBwrap, async () => {
  const dependencies = { ...manifest.dependencies, forgotten: "1.0.0" };
  const run = await install(
    makeCheckout({ ...good, "package.json": { ...manifest, dependencies } }),
  );
  assertNothingInstalled(run, /EUSAGE.*Missing: forgotten@1\.0\.0 from lock file/u);
});

test("a package that does not match its hash is not left behind", withBwrap, async () => {
  const integrity = `sha512-${Buffer.alloc(64).toString("base64")}`;
  const wrong = lockOf(manifest, { "node_modules/sample": { ...sample, integrity } });
  const run = await install(makeCheckout({ ...good, "package-lock.json": wrong }));
  assertNothingInstalled(run, /EINTEGRITY/u);
});

test("an install that would end up in the patch is undone", withBwrap, async () => {
  const run = await install(makeCheckout({ ...good, ".gitignore": "" }));
  assertNothingInstalled(run, /Add node_modules\/ to \.gitignore/u);
});

test("a package from another host than the registry is refused", withBwrap, async () => {
  const resolved = "https://packages.example.invalid/sample-1.0.0.tgz";
  const elsewhere = lockOf(manifest, { "node_modules/sample": { ...sample, resolved } });
  const run = await install(makeCheckout({ ...good, "package-lock.json": elsewhere }));
  assertNothingInstalled(run, /EALLOWREMOTE/u);
});

for (const [place, to] of [
  ["out of the checkout", "../outside"],
  ["into .git", ".git/member"],
]) {
  test(`a workspace folder that links ${place} changes nothing there`, withBwrap, async () => {
    const root = { ...manifest, workspaces: ["member"] };
    const member = { version: "1.0.0", dependencies: { sample: "2.0.0" } };
    const made = makeCheckout({
      ...good,
      "package.json": root,
      "package-lock.json": lockOf(root, {
        member,
        "member/node_modules/sample": publish("sample", "2.0.0"),
        "node_modules/member": { resolved: "member", link: true },
        "node_modules/sample": sample,
      }),
    });
    const linked = writeFiles(path.join(made.checkout, to), {
      "package.json": { name: "member", ...member },
      "node_modules/kept/index.js": "kept\n",
    });
    fs.symlinkSync(to, path.join(made.checkout, "member"));
    made.commit();
    const run = await install(made);
    assertNothingInstalled(run, /EROFS/u);
    assert.deepEqual(fs.readdirSync(path.join(linked, "node_modules")), ["kept"]);
  });
}

test("a checkout without a supported lock file, or with its packages, stays as it is", async () => {
  for (const files of [
    { "package.json": manifest },
    { ...good, "node_modules/sample/index.js": "committed\n" },
  ]) {
    const run = await install(makeCheckout(files));
    assert.equal(run.code, 0, run.output);
    assert.match(run.output, /no packages are installed/u);
    assert.equal(run.has("node_modules/sample/index.js"), "node_modules/sample/index.js" in files);
    assert.equal(run.changed, "");
  }
});
