import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { REAL_NPM, stopInsideItself } from "../../scripts/program-wrappers.cjs";
import { locate } from "./check-fixture.mjs";
import { listDifferences, readFolderState } from "./folder-state.mjs";
import { initFixtureRepo, writeFiles, writePinnedTool } from "./git-fixture.mjs";
import { killKnipRun, listOwned, runNextCheck, toolThatWaitsWhen } from "./killed-run.mjs";
import { runStaticAnalysisCheck } from "./run.mjs";
import { linkPackageFolders } from "./tools/package-deps.mjs";
import {
  lockfileProblem,
  manifestProblem,
  packagesChangedInLock,
} from "./tools/package-policy.mjs";

const POSIX_ONLY = { skip: process.platform === "win32" };
const ROOT = { allowRootFields: true };

const locked = (name, extra = {}) => ({
  version: "1.0.0",
  resolved: `https://registry.npmjs.org/${name}/-/${name}-1.0.0.tgz`,
  integrity: `sha512-${"A".repeat(86)}==`,
  ...extra,
});
const lock = (packages) =>
  JSON.stringify({ lockfileVersion: 3, packages: { "": {}, ...packages } });

const MANIFEST = {
  name: "needs-packages",
  type: "module",
  scripts: { build: "demo-tool src/index.mjs" },
  devDependencies: { "demo-package": "1.0.0" },
  overrides: { nested: ">=2", "demo-package": { deep: "^3.0.0" } },
  workspaces: ["packages/*"],
};
const LOCKED = {
  "node_modules/demo-package": locked("demo-package", { bin: { "demo-tool": "cli.js" } }),
  "node_modules/member": { resolved: "packages/member", link: true },
  "packages/member": { devDependencies: { x: "1.0.0" } },
  "packages/member/node_modules/x": locked("x"),
};
const FILES = {
  "package.json": JSON.stringify(MANIFEST),
  "package-lock.json": lock(LOCKED),
  "packages/member/package.json": '{"name":"member"}',
  "knip.json": JSON.stringify({ entry: ["src/index.mjs"], project: ["src/**/*.mjs"] }),
  "src/index.mjs": 'import { used } from "./lib.mjs";\nexport const out = used;\n',
  "src/lib.mjs": "export const used = 1;\n",
};
const UNPUBLISHED = "0.0.0-unpublished";
const NPM_THAT_INSTALLS_THE_LOCKFILE = `#!/usr/bin/env bash
${stopInsideItself("npm")}
case "$1" in
  config) printf '%s=none\\n' allow-git allow-remote allow-file allow-directory ;;
  ci)
    echo "$@" >>"$0.ci-args"
    exec node "$0.install.mjs"
    ;;
  *) exec ${REAL_NPM} "$@" ;;
esac
`;
const INSTALL_THE_LOCKFILE = `
import fs from "node:fs";
import path from "node:path";
const { packages } = JSON.parse(fs.readFileSync("package-lock.json", "utf8"));
for (const [folder, { link, resolved, integrity, ...entry }] of Object.entries(packages)) {
  const [, name] = /.*node_modules\\/(.+)$/u.exec(folder) ?? [];
  if (name === undefined) continue;
  if (entry.version === "${UNPUBLISHED}") {
    console.error("no matching version for " + name);
    process.exit(1);
  }
  fs.mkdirSync(path.dirname(folder), { recursive: true });
  if (link) {
    fs.symlinkSync(path.relative(path.dirname(folder), resolved), folder);
    continue;
  }
  fs.mkdirSync(folder);
  fs.writeFileSync(folder + "/package.json", JSON.stringify({ name, main: "index.cjs", ...entry }));
  const major = entry.version.split(".")[0];
  fs.writeFileSync(folder + "/index.cjs", "exports.createV" + major + " = () => ({});");
}
`;

function fixture(t, files = FILES) {
  const { dir, gitEnv, git } = initFixtureRepo(files);
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "sa-knip-packages-"));
  const npm = path.join(temp, "npm");
  fs.writeFileSync(npm, NPM_THAT_INSTALLS_THE_LOCKFILE, { mode: 0o755 });
  fs.writeFileSync(`${npm}.install.mjs`, INSTALL_THE_LOCKFILE);
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(temp, { recursive: true, force: true });
  });
  const env = {
    ...gitEnv,
    AUTOMATION_SA_TOOLS_CACHE_DIR: path.join(
      process.env.RUNNER_TEMP || os.tmpdir(),
      "ci-workflows-release-cache",
      "npm-tools",
    ),
    PATH: `${temp}:${gitEnv.PATH ?? ""}`,
    RUNNER_TEMP: temp,
    STATIC_ANALYSIS_DEFAULT_BRANCH: "trunk",
  };
  const knip = (options = {}) =>
    runStaticAnalysisCheck({
      tool: "knip",
      rootDir: dir,
      mode: "enforcing",
      baseRef: "main",
      ...options,
      env: { ...env, ...options.env },
    });
  const installs = () =>
    fs.existsSync(`${npm}.ci-args`)
      ? fs.readFileSync(`${npm}.ci-args`, "utf8").trim().split("\n")
      : [];
  return { dir, env, git, knip, installs };
}

function readLog(t, run) {
  const { mock } = t.mock.method(process.stderr, "write", () => true);
  try {
    const result = run();
    return { result, log: mock.calls.map(({ arguments: [line] }) => line).join("") };
  } finally {
    mock.restore();
  }
}

const findings = (result) => locate(result.blockingFindings);

function assertFindingsInBothModes(knip, expected) {
  for (const mode of ["auto", "enforcing"]) {
    assert.deepEqual({ mode, findings: findings(knip({ mode })) }, { mode, findings: expected });
  }
}

test(
  "knip installs the root packages, reports a planted unused export, and leaves no link behind",
  POSIX_ONLY,
  (t) => {
    const { dir, knip, installs } = fixture(t);
    assert.deepEqual(findings(knip()), []);
    assert.equal(installs().length, 1);
    assert.match(installs()[0], /^ci --ignore-scripts /u);
    writeFiles(dir, { "src/lib.mjs": "export const used = 1;\nexport const planted = 2;\n" });
    assert.deepEqual(findings(knip()), ["src/lib.mjs exports"]);
    assertNoPackagesLeft(dir, ["."]);
  },
);

test("knip installs the packages of a separate nested package too", POSIX_ONLY, (t) => {
  const { dir, knip, installs } = fixture(t, { ...FILES, ...NESTED });
  assert.deepEqual(findings(knip()), []);
  assert.equal(installs().length, 2);
  assertNoPackagesLeft(dir, ["one"]);
});

const NESTED = Object.fromEntries(
  Object.entries(FILES).map(([file, content]) => [`one/${file}`, content]),
);

test("knip knows the commands of a nested package that the change adds", POSIX_ONLY, (t) => {
  const { dir, git, knip, installs } = fixture(t);
  writeFiles(dir, NESTED);
  git("add", "-A");
  assert.deepEqual(findings(knip()), []);
  assert.equal(installs().length, 2);
  writeFiles(dir, { "one/package.json": JSON.stringify({ ...MANIFEST, scripts: {} }) });
  assert.deepEqual(findings(knip()), ["one/package.json devDependencies"]);
});

test("knip installs the packages of a nested package that the change moves", POSIX_ONLY, (t) => {
  const { dir, git, knip, installs } = fixture(t, { ...FILES, ...NESTED });
  git("mv", "one", "two");
  assert.deepEqual(findings(knip()), []);
  assert.equal(installs().length, 2);
  writeFiles(dir, { "two/package.json": JSON.stringify({ ...MANIFEST, scripts: {} }) });
  assertFindingsInBothModes(knip, ["two/package.json devDependencies"]);
});

test("a moved package can't hide a package it stops using by ignoring it", POSIX_ONLY, (t) => {
  const { scripts, ...rest } = MANIFEST;
  const { dir, git, knip } = fixture(t, {
    ...NESTED,
    "one/package.json": JSON.stringify({ ...rest, scripts }, null, 2),
  });
  git("mv", "one", "two");
  writeFiles(dir, {
    "two/package.json": JSON.stringify({ ...rest, scripts: {} }, null, 2),
    "two/knip.json": JSON.stringify({
      ...JSON.parse(FILES["knip.json"]),
      ignoreDependencies: ["demo-package"],
    }),
  });
  assertFindingsInBothModes(knip, ["two/package.json devDependencies"]);
  assert.equal(fs.existsSync(path.join(dir, "one")), false);
});

const MEMBER = {
  name: "member",
  type: "module",
  main: "index.mjs",
  scripts: { build: "member-tool index.mjs && hoisted-tool index.mjs" },
  devDependencies: { "@tools/hoisted": "1.0.0", "member-package": "1.0.0" },
};
const LOCKED_WITH_MEMBER = {
  ...LOCKED,
  "node_modules/@tools/hoisted": locked("@tools/hoisted", { bin: { "hoisted-tool": "cli.js" } }),
  "packages/member/node_modules/member-package": locked("member-package", {
    bin: { "member-tool": "cli.js" },
  }),
};
const { "src/lib.mjs": _lib, ...WITHOUT_LIB } = FILES;
const WITH_MEMBER = {
  ...WITHOUT_LIB,
  "package.json": JSON.stringify({ ...MANIFEST, dependencies: { member: "*" } }),
  "package-lock.json": lock(LOCKED_WITH_MEMBER),
  "packages/member/package.json": JSON.stringify(MEMBER, null, 2),
  "packages/member/index.mjs": "export const out = 1;\n",
  "knip.json": "{}",
  "src/index.mjs": 'import { out } from "member";\nconsole.log(out);\n',
};

const memberFindings = (folder, count) =>
  Array.from({ length: count }, () => `${folder}/package.json devDependencies`);

function assertNoPackagesLeft(dir, folders) {
  for (const folder of folders) {
    const left = fs.lstatSync(path.join(dir, folder, "node_modules"), { throwIfNoEntry: false });
    assert.equal(left, undefined);
  }
}

test("knip knows the commands of the packages that a workspace declares", POSIX_ONLY, (t) => {
  const { devDependencies: _own, ...withoutOwnPackages } = MANIFEST;
  for (const files of [
    WITH_MEMBER,
    {
      ...WITH_MEMBER,
      "package.json": JSON.stringify({
        ...withoutOwnPackages,
        dependencies: { member: "*" },
        scripts: { build: "node src/index.mjs" },
      }),
    },
  ]) {
    const { dir, knip, installs } = fixture(t, files);
    assert.deepEqual(findings(knip()), []);
    assert.equal(installs().length, 1);
    writeFiles(dir, { "packages/member/package.json": JSON.stringify({ ...MEMBER, scripts: {} }) });
    assertFindingsInBothModes(knip, memberFindings("packages/member", 2));
    assertNoPackagesLeft(dir, [".", "packages/member"]);
  }
});

test(
  "a workspace that moves keeps its packages, and can't hide one it stops using",
  POSIX_ONLY,
  (t) => {
    const { dir, git, knip } = fixture(t, WITH_MEMBER);
    git("mv", "packages/member", "packages/moved");
    writeFiles(dir, {
      "package-lock.json": lock(LOCKED_WITH_MEMBER).replaceAll("packages/member", "packages/moved"),
    });
    assertFindingsInBothModes(knip, []);
    writeFiles(dir, {
      "packages/moved/package.json": JSON.stringify(
        { ...MEMBER, scripts: { build: "hoisted-tool index.mjs" } },
        null,
        2,
      ),
      "knip.json": JSON.stringify({ ignoreDependencies: ["member-package"] }),
    });
    assertFindingsInBothModes(knip, memberFindings("packages/moved", 1));
    assertNoPackagesLeft(dir, [".", "packages/moved"]);
    assert.equal(fs.existsSync(path.join(dir, "packages/member")), false);
  },
);

test(
  "knip knows the commands of a package that the change adds to one workspace",
  POSIX_ONLY,
  (t) => {
    const { dir, knip } = fixture(t, WITH_MEMBER);
    const addPackage = (scripts) =>
      writeFiles(dir, {
        "packages/member/package.json": JSON.stringify({
          ...MEMBER,
          scripts: { ...MEMBER.scripts, ...scripts },
          devDependencies: { ...MEMBER.devDependencies, "new-package": "1.0.0" },
        }),
        "package-lock.json": lock({
          ...LOCKED_WITH_MEMBER,
          "packages/member/node_modules/new-package": locked("new-package", {
            bin: { "new-tool": "cli.js" },
          }),
        }),
      });
    addPackage({ lint: "new-tool ." });
    assertFindingsInBothModes(knip, []);
    addPackage({});
    assert.deepEqual(findings(knip()), memberFindings("packages/member", 1));
  },
);

test(
  "a workspace folder that the change turns into a file leaves no packages behind",
  POSIX_ONLY,
  (t) => {
    const { dir, knip } = fixture(t, { ...WITH_MEMBER, "packages/member/knip.json": "{}" });
    fs.rmSync(path.join(dir, "packages/member"), { recursive: true });
    writeFiles(dir, { "packages/member": "text\n" });
    knip();
    assertNoPackagesLeft(dir, ["."]);
  },
);

const INSTALLED_BY_USER = {
  ...WITH_MEMBER,
  ".gitignore": "node_modules\n",
  "package-lock.json": lock({
    ...LOCKED_WITH_MEMBER,
    "node_modules/installed": { resolved: "packages/installed", link: true },
    "node_modules/linked": { resolved: "packages/linked", link: true },
    "packages/installed/node_modules/x": locked("x"),
    "packages/linked/node_modules/x": locked("x"),
    "packages/installed": {},
    "packages/linked": {},
  }),
  "packages/installed/package.json": '{"name":"installed"}',
  "packages/linked/package.json": '{"name":"linked"}',
};

for (const signal of ["SIGTERM", "SIGINT", "SIGKILL"]) {
  test(
    `a run stopped by ${signal} leaves only the packages that the user installed`,
    POSIX_ONLY,
    async (t) => {
      const { dir, env } = fixture(t, INSTALLED_BY_USER);
      writeFiles(dir, { "packages/installed/node_modules/x/package.json": "{}" });
      fs.symlinkSync("../installed/node_modules", path.join(dir, "packages/linked/node_modules"));
      const before = readFolderState(dir);
      const tools = env.RUNNER_TEMP;
      const hasLinks = 'fs.existsSync("packages/member/node_modules/member-package")';
      writePinnedTool(tools, "knip", toolThatWaitsWhen(hasLinks));
      const temp = path.join(tools, "temp");
      fs.mkdirSync(temp);
      const run = {
        dir,
        env: {
          ...env,
          BASE_REF: "main",
          ROOT_DIR: dir,
          TMPDIR: temp,
          TOOL_CALLS: path.join(tools, "calls"),
        },
      };
      await killKnipRun({ ...run, signal });

      assertNoPackagesLeft(dir, [".", "packages/member"]);
      assert.deepEqual(listDifferences(before, readFolderState(dir)), []);
      assert.equal(listOwned(temp).length, 1);
      runNextCheck(run);
      assert.deepEqual(listOwned(temp), []);
      assert.deepEqual(listDifferences(before, readFolderState(dir)), []);
    },
  );
}

test("linking packages removes its own links when it fails partway", POSIX_ONLY, (t) => {
  const { dir } = fixture(t, { "installed/node_modules/a/package.json": "{}", file: "" });
  const installedDir = path.join(dir, "installed/node_modules");
  assert.throws(() =>
    linkPackageFolders(dir, [
      { installedDir, folder: "." },
      { installedDir: path.join(dir, "file"), folder: "installed/node_modules/a" },
    ]),
  );
  assertNoPackagesLeft(dir, [".", "installed/node_modules/a"]);
});

test("packages are not linked into a folder that is reached through a link", POSIX_ONLY, (t) => {
  const { dir } = fixture(t, { "installed/a/package.json": "{}", "outside/package.json": "{}" });
  fs.symlinkSync("outside", path.join(dir, "one"));
  const installedDir = path.join(dir, "installed");
  assert.deepEqual(linkPackageFolders(dir, [{ installedDir, folder: "one" }]), []);
  assertNoPackagesLeft(dir, ["outside"]);
});

test("knip misjudges packages when they can't be installed, and says so", POSIX_ONLY, (t) => {
  const { "package-lock.json": _lock, ...withoutLock } = FILES;
  const { knip, installs } = fixture(t, withoutLock);
  const { result, log } = readLog(t, knip);
  assert.deepEqual(installs(), []);
  assert.deepEqual(findings(result), ["package.json binaries", "package.json devDependencies"]);
  assert.match(
    log,
    /^\[warn\] knip: dependencies of \. not installed: package-lock\.json is not .* Fix: commit .* may be wrong\.$/mu,
  );
});

test(
  "knip still installs the base branch's packages when the change deletes the lockfile",
  POSIX_ONLY,
  (t) => {
    const { dir, knip, installs } = fixture(t);
    fs.rmSync(path.join(dir, "package-lock.json"));
    assert.deepEqual(findings(knip()), []);
    assert.equal(installs().length, 1);
  },
);

test(
  "knip installs the checked-out branch's own packages when there is no base branch",
  POSIX_ONLY,
  (t) => {
    const { knip } = fixture(t);
    assert.deepEqual(findings(knip({ baseRef: "" })), []);
  },
);

function addPackage(dir, version, scripts) {
  writeFiles(dir, {
    "package.json": JSON.stringify({
      ...MANIFEST,
      scripts: { ...MANIFEST.scripts, ...scripts },
      devDependencies: { ...MANIFEST.devDependencies, "@new/cli": version },
    }),
    "package-lock.json": lock({
      ...LOCKED,
      "node_modules/@new/cli": locked("@new/cli", { version, bin: { "new-tool": "cli.js" } }),
    }),
  });
}

test(
  "knip knows the commands of an added package that can't be installed, and says why it can't",
  POSIX_ONLY,
  (t) => {
    const { dir, knip } = fixture(t);
    addPackage(dir, UNPUBLISHED, { lint: "new-tool ." });
    const { result, log } = readLog(t, knip);
    assert.deepEqual(findings(result), []);
    assert.match(
      log,
      /knip: dependencies of \. not installed: .*\(no matching version for @new\/cli/u,
    );
    addPackage(dir, UNPUBLISHED, {});
    assert.deepEqual(findings(knip()), ["package.json devDependencies"]);
  },
);

function withStore(t, files) {
  const fixed = fixture(t, files);
  const store = fs.mkdtempSync(path.join(os.tmpdir(), "sa-package-store-"));
  t.after(() => fs.rmSync(store, { recursive: true, force: true }));
  const knip = (env) => fixed.knip({ env: { ...env, AUTOMATION_SA_PACKAGES_CACHE_DIR: store } });
  return { ...fixed, store, knip, stored: () => fs.readdirSync(store).sort() };
}

test("installed packages are kept until a package file changes", POSIX_ONLY, (t) => {
  const { dir, git, knip, installs, stored } = withStore(t);
  assert.deepEqual(findings(knip()), []);
  assert.deepEqual(findings(knip()), []);
  assert.equal(installs().length, 1);
  assert.equal(stored().length, 1);

  addPackage(dir, "1.0.0", { lint: "new-tool ." });
  git("add", "-A");
  assert.deepEqual(findings(knip()), []);
  assert.deepEqual(findings(knip()), []);
  assert.equal(installs().length, 2);
  assert.equal(stored().length, 2);
});

test(
  "packages that can't be installed are not kept and do not change the kept ones",
  POSIX_ONLY,
  (t) => {
    const { dir, store, knip, installs, stored } = withStore(t);
    addPackage(dir, UNPUBLISHED, { lint: "new-tool ." });
    readLog(t, () => assert.deepEqual(findings(knip()), []));
    assert.equal(stored().length, 1);
    assert.deepEqual(fs.readdirSync(path.join(store, stored()[0], "node_modules")).sort(), [
      "demo-package",
      "member",
    ]);
    readLog(t, knip);
    assert.equal(installs().length, 3);
  },
);

test("packages installed with other npm settings are not used", POSIX_ONLY, (t) => {
  const { knip, installs } = withStore(t);
  const settings = [
    { NODE_ENV: "production" },
    { NODE_ENV: "development" },
    { npm_config_omit: "dev" },
  ];
  for (const env of [...settings, ...settings]) knip(env);
  assert.equal(installs().length, settings.length);
});

test("an install removes the packages that no check used for a week", POSIX_ONLY, (t) => {
  const { store, knip, stored } = withStore(t);
  const addEntry = (name, days) => {
    const usedAt = new Date(Date.now() - days * 86_400_000);
    fs.mkdirSync(path.join(store, name));
    fs.utimesSync(path.join(store, name), usedAt, usedAt);
  };
  addEntry("used-8-days-ago", 8);
  addEntry("used-6-days-ago", 6);
  knip();
  const [installed] = stored();
  assert.deepEqual(stored(), [installed, "used-6-days-ago"]);

  const lastWeek = new Date(Date.now() - 6 * 86_400_000);
  fs.utimesSync(path.join(store, installed), lastWeek, lastWeek);
  knip();
  assert.ok(fs.statSync(path.join(store, installed)).mtime > lastWeek);
});

const usingVite = (dependencies, lockedPackages, config) => ({
  "package.json": JSON.stringify({
    ...MANIFEST,
    scripts: { ...MANIFEST.scripts, serve: "vite" },
    devDependencies: { ...MANIFEST.devDependencies, vite: "1.0.0", ...dependencies },
  }),
  "package-lock.json": lock({
    ...LOCKED,
    "node_modules/vite": locked("vite", { bin: { vite: "cli.js" } }),
    ...lockedPackages,
  }),
  "vite.config.mjs": config,
});

const importingPlugin = (major) =>
  usingVite(
    { plugin: `${major}.0.0` },
    { "node_modules/plugin": locked("plugin", { version: `${major}.0.0` }) },
    `import { createV${major} } from "plugin";\nexport default { plugins: [createV${major}()] };\n`,
  );

test(
  "a tool configuration may import a package that the change adds, upgrades or removes",
  POSIX_ONLY,
  (t) => {
    const without = usingVite({}, {}, "export default {};\n");
    for (const [base, change] of [
      [without, importingPlugin(1)],
      [importingPlugin(1), importingPlugin(2)],
      [importingPlugin(1), without],
    ]) {
      const { dir, knip, installs } = fixture(t, { ...FILES, ...base });
      writeFiles(dir, change);
      assertFindingsInBothModes(knip, []);
      assert.ok(installs().every((args) => args.includes(" --ignore-scripts ")));
      assertNoPackagesLeft(dir, ["."]);
    }
  },
);

const memberImportingPlugin = (major, versionsByFolder) => ({
  "package.json": JSON.stringify({ private: true, workspaces: ["packages/*"] }),
  "knip.json": "{}",
  "package-lock.json": lock({
    "node_modules/member": { resolved: "packages/member", link: true },
    "packages/member": {},
    "node_modules/vite": locked("vite", { bin: { vite: "cli.js" } }),
    ...Object.fromEntries(
      Object.entries(versionsByFolder).map(([folder, version]) => [
        path.posix.join(folder, "node_modules/plugin"),
        locked("plugin", { version }),
      ]),
    ),
  }),
  "packages/member/package.json": JSON.stringify({
    name: "member",
    scripts: { serve: "vite" },
    devDependencies: { vite: "1.0.0", plugin: `${major}.0.0` },
  }),
  "packages/member/vite.config.mjs": importingPlugin(major)["vite.config.mjs"],
});

test(
  "a workspace may upgrade a package that npm then moves into or out of its own folder",
  POSIX_ONLY,
  (t) => {
    const member = "packages/member";
    for (const [before, after] of [
      [{ ".": "1.0.0" }, { ".": "1.0.0", [member]: "2.0.0" }],
      [{ ".": "2.0.0", [member]: "1.0.0" }, { ".": "2.0.0" }],
    ]) {
      const { dir, knip } = fixture(t, memberImportingPlugin(1, before));
      writeFiles(dir, memberImportingPlugin(2, after));
      assertFindingsInBothModes(knip, []);
    }
  },
);

test("a tool configuration may import a workspace that the change adds", POSIX_ONLY, (t) => {
  const { dir, git, knip } = fixture(t, { ...FILES, ...usingVite({}, {}, "export default {};\n") });
  writeFiles(dir, {
    ...usingVite(
      { fresh: "*" },
      { "node_modules/fresh": { resolved: "packages/fresh", link: true }, "packages/fresh": {} },
      'import fresh from "fresh";\nexport default fresh;\n',
    ),
    "packages/fresh/package.json": '{"name":"fresh","main":"index.mjs"}',
    "packages/fresh/index.mjs": "export default {};\n",
  });
  git("add", "-A");
  assertFindingsInBothModes(knip, []);
});

test("a change may repair a lockfile that can't be installed", POSIX_ONLY, (t) => {
  const { "vite.config.mjs": _config, ...withoutConfig } = importingPlugin(1);
  const { dir, git, knip } = fixture(t, {
    ...FILES,
    ...withoutConfig,
    "package-lock.json": lock({
      ...LOCKED,
      "node_modules/plugin": locked("plugin", { version: UNPUBLISHED }),
    }),
  });
  writeFiles(dir, importingPlugin(1));
  git("add", "-A");
  for (const mode of ["auto", "enforcing"]) {
    const { result, log } = readLog(t, () => knip({ mode }));
    assert.deepEqual(findings(result), []);
    assert.match(log, /package-lock\.json of the base branch can't be installed: .*plugin/u);
  }
});

test("the base branch gets the packages of a lockfile that the change adds", POSIX_ONLY, (t) => {
  const { "package-lock.json": _lock, ...withoutLock } = { ...FILES, ...importingPlugin(1) };
  const { dir, git, knip } = fixture(t, withoutLock);
  writeFiles(dir, importingPlugin(1));
  git("add", "-A");
  assert.deepEqual(findings(knip({ mode: "auto" })), []);
});

test(
  "a changed knip.json does not blame the change for what the base branch already has",
  POSIX_ONLY,
  (t) => {
    const base = { ...FILES, ...importingPlugin(1), "src/unused.mjs": "export {};\n" };
    const { "package-lock.json": _lock, ...withoutLock } = base;
    for (const [files, major] of [
      [base, 2],
      [withoutLock, 1],
    ]) {
      const { dir, git, knip } = fixture(t, files);
      writeFiles(dir, {
        ...importingPlugin(major),
        "knip.json": JSON.stringify({ entry: ["src/index.mjs"], project: ["src/lib.mjs"] }),
      });
      git("add", "-A");
      assert.deepEqual(findings(knip()), []);
    }
  },
);

test(
  "knip counts a package as used when an added or upgraded package needs it as a peer",
  POSIX_ONLY,
  (t) => {
    const { dir, knip } = fixture(t);
    const needsPeer = { peerDependencies: { "new-peer": "^1.0.0" } };
    const change = (host, hostEntry) => {
      const added = host === "demo-package" ? {} : { [host]: "1.0.0" };
      writeFiles(dir, {
        "package.json": JSON.stringify({
          ...MANIFEST,
          dependencies: { ...added, "new-peer": "1.0.0" },
        }),
        "package-lock.json": lock({
          ...LOCKED,
          [`node_modules/${host}`]: hostEntry,
          "node_modules/new-peer": locked("new-peer"),
        }),
        "src/index.mjs": `import "${host}";\n${FILES["src/index.mjs"]}`,
      });
      return findings(knip());
    };
    const upgraded = { ...LOCKED["node_modules/demo-package"], version: "2.0.0" };
    assert.deepEqual(change("new-host", locked("new-host", needsPeer)), []);
    assert.deepEqual(change("demo-package", { ...upgraded, ...needsPeer }), []);
    assert.deepEqual(change("demo-package", upgraded), ["package.json dependencies"]);
  },
);

test("a root manifest may set overrides to registry ranges, and only a root manifest may", () => {
  const manifest = (overrides) => JSON.stringify({ overrides });
  for (const overrides of [{ a: ">=0.18.2" }, { a: { ".": "1.0.0", b: "npm:c@^1" } }]) {
    assert.equal(manifestProblem(manifest(overrides), ROOT), "");
    assert.equal(manifestProblem(manifest(overrides)), "package.json sets overrides");
  }
  for (const [overrides, problem] of [
    [{ a: "git+https://example.invalid/a.git" }, "overrides.a is not a registry version range"],
    [{ a: { b: "file:../b" } }, "overrides.a.b is not a registry version range"],
    [{ a: "$b" }, "overrides.a is not a registry version range"],
    [{ a: null }, "overrides.a is not a registry version range"],
    ["a", "overrides is not an object"],
  ]) {
    assert.equal(manifestProblem(manifest(overrides), ROOT), problem);
  }
  assert.equal(
    manifestProblem('{"bundleDependencies":["a"]}', ROOT),
    "package.json sets bundleDependencies",
  );
});

test("a root lockfile may link its workspaces, and their packages still come from the registry", () => {
  assert.equal(lockfileProblem(lock(LOCKED), ROOT), "");
  assert.notEqual(lockfileProblem(lock(LOCKED)), "");
  const member = { resolved: "packages/member", link: true };
  for (const [packages, problem] of [
    [{ "node_modules/member": member }, /^node_modules\/member is not a public/u],
    [
      { "node_modules/member": { resolved: "../member", link: true }, "../member": {} },
      /^node_modules\/member is not a public/u,
    ],
    [{ ...LOCKED, "packages/other": {} }, /^packages\/other is not a node_modules path$/u],
    [
      { ...LOCKED, "packages/member/node_modules/x": { link: true } },
      /^packages\/member\/node_modules\/x is not a public/u,
    ],
    [
      { ...LOCKED, "packages/member/node_modules/../../x": locked("x") },
      /is not a node_modules path$/u,
    ],
  ]) {
    assert.match(lockfileProblem(lock(packages), ROOT), problem);
  }
});

test("packagesChangedInLock lists new and upgraded registry packages of the known folders only", () => {
  const peers = {
    peerDependencies: { peer: "^1.0.0" },
    peerDependenciesMeta: { peer: { optional: true } },
  };
  const changed = packagesChangedInLock(
    lock(LOCKED),
    lock({
      ...LOCKED,
      "node_modules/demo-package": { version: "2.0.0", ...peers },
      "node_modules/added": locked("added", { bin: { run: "r.js" } }),
      "node_modules/added/node_modules/x": locked("x"),
      "node_modules/../../escape": locked("escape"),
      "node_modules/linked": { resolved: "packages/linked", link: true },
      "node_modules/broken": null,
      "packages/linked": {},
      "packages/moved/node_modules/x": locked("x"),
      "packages/moved/node_modules/y": locked("y"),
      "packages/unknown/node_modules/y": locked("y"),
    }),
    new Map([
      [".", "."],
      ["packages/moved", "packages/member"],
    ]),
  );
  assert.deepEqual(JSON.parse(JSON.stringify(changed)), [
    { folder: ".", name: "demo-package", version: "2.0.0", ...peers },
    { folder: ".", name: "added", version: "1.0.0", bin: { run: "r.js" } },
    { folder: "packages/member", name: "y", version: "1.0.0" },
  ]);
  assert.deepEqual(packagesChangedInLock(lock(LOCKED), "{"), []);
});
