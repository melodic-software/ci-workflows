import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { initFixtureRepo, writeFiles } from "./git-fixture.mjs";
import { createRepoSnapshot } from "./tools/git-snapshots.mjs";
import { checkKnip, KNIP } from "./tools/knip.mjs";
import { listPackageRoots } from "./tools/knip-package-roots.mjs";
import { resolveTrustedNpmBinary } from "./tools/npm-provisioner.mjs";

const packageWithUnusedExport = (folder, manifest = {}) => ({
  [`${folder}/package.json`]: JSON.stringify({
    name: path.posix.basename(folder),
    type: "module",
    main: "main.mjs",
    ...manifest,
  }),
  [`${folder}/main.mjs`]: 'import { used } from "./lib.mjs";\nexport const out = used;\n',
  [`${folder}/lib.mjs`]: "export const used = 1;\nexport const planted = 2;\n",
});

function openRepo(t, files) {
  const { dir, gitEnv } = initFixtureRepo(files);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: dir, env: gitEnv });
  const check = (options = {}) => {
    git("add", "-A");
    const logs = [];
    const result = checkKnip({
      rootDir: dir,
      env: gitEnv,
      mode: "enforcing",
      snapshot: createRepoSnapshot(dir, "HEAD"),
      log: (line) => logs.push(line),
      ...options,
    });
    return { result, logs };
  };
  return { dir, git, check };
}

const locate = (list) => list.map(({ file, code }) => `${file} ${code}`).sort();

test("a root that lists a package as a workspace reports each finding of it once", (t) => {
  const files = packageWithUnusedExport("packages/a", {
    scripts: { test: "node main.mjs" },
  });
  const manifest = { name: "root", type: "module" };
  const listedInNpm = { ...manifest, workspaces: ["./packages/*/"] };
  const listedInKnip = {
    ...manifest,
    knip: { workspaces: { ".": {}, "packages/*": {} } },
  };
  for (const root of [listedInNpm, listedInKnip]) {
    const { dir, check } = openRepo(t, {
      ...files,
      "package.json": JSON.stringify(root),
    });
    assert.deepEqual(listPackageRoots(dir, createRepoSnapshot(dir, "HEAD").repoFiles), ["."]);
    assert.deepEqual(locate(check().result.blockingFindings), ["packages/a/lib.mjs exports"]);
  }
});

test("separate nested packages are each checked, and a vendored one is not", (t) => {
  const { check } = openRepo(t, {
    ...packageWithUnusedExport("one"),
    ...packageWithUnusedExport("deep/two"),
    ...packageWithUnusedExport("src/vendor/three"),
    "scripts/loose.mjs": "export const loose = 1;\n",
  });
  const { result, logs } = check();
  assert.deepEqual(locate(result.blockingFindings), [
    "deep/two/lib.mjs exports",
    "one/lib.mjs exports",
  ]);
  assert.match(
    logs.join("\n"),
    /belong to no package\.json: scripts\/loose\.mjs\. To check them: /u,
  );
});

test("JavaScript without a package is a visible skip that says how to get it checked", (t) => {
  const { result } = openRepo(t, {
    "scripts/loose.mjs": "export const loose = 1;\n",
  }).check();
  assert.equal(result.skipped, true);
  assert.match(
    result.report.summary,
    /^No package\.json covers .*\(scripts\/loose\.mjs\)\. To check them: if .* add a package\.json/u,
  );
  const withoutCode = openRepo(t, { "README.md": "text\n" }).check();
  assert.equal(withoutCode.result.report.summary, "No JavaScript or TypeScript files found");
});

test("a package.json that only sets the module type stays part of the package around it", (t) => {
  const { dir } = openRepo(t, {
    "package.json": JSON.stringify({ name: "root", main: "index.mjs" }),
    "index.mjs": "export const out = 1;\n",
    "tools/package.json": JSON.stringify({ private: true, type: "module" }),
    "tools/run.mjs": "export const run = 1;\n",
  });
  assert.deepEqual(listPackageRoots(dir, createRepoSnapshot(dir, "HEAD").repoFiles), ["."]);
});

test("a nested package uses its own knip field, else the configuration of the nearest folder above", (t) => {
  const unusedFile = { "one/old/dead.mjs": "export const dead = 1;\n" };
  const own = openRepo(t, {
    ...packageWithUnusedExport("one", {
      knip: { ignore: ["old/**", "lib.mjs"] },
    }),
    ...unusedFile,
  });
  assert.deepEqual(own.check().result.blockingFindings, []);
  for (const above of [
    { "knip.json": '{ "ignore": ["one/old/**"] /* legacy */ }' },
    {
      "package.json": JSON.stringify({
        name: "root",
        knip: { ignore: ["one/old/**"] },
      }),
    },
  ]) {
    const { check } = openRepo(t, {
      ...packageWithUnusedExport("one"),
      ...unusedFile,
      ...above,
    });
    assert.deepEqual(locate(check({ mode: "auto" }).result.advisoryFindings), [
      "one/lib.mjs exports",
    ]);
  }
});

test("a change can't loosen the configuration that a nested package uses", (t) => {
  const { "one/lib.mjs": planted, ...files } = packageWithUnusedExport("one");
  for (const [config, ignored] of [
    ["one/knip.json", "lib.mjs"],
    ["knip.json", "one/lib.mjs"],
  ]) {
    const { dir, check } = openRepo(t, {
      ...files,
      "one/lib.mjs": "export const used = 1;\n",
      [config]: "{}",
    });
    writeFiles(dir, {
      "one/lib.mjs": planted,
      [config]: JSON.stringify({ ignore: [ignored] }),
    });
    for (const mode of ["auto", "enforcing"]) {
      const { blockingFindings } = check({ mode }).result;
      assert.deepEqual(locate(blockingFindings), ["one/lib.mjs exports"]);
      assert.ok(blockingFindings[0].message.endsWith(`(with ${config} as on HEAD)`));
    }
  }
});

test("listing a nested package under workspaces first, as its finding says, clears what outside code uses", (t) => {
  const { "one/lib.mjs": planted, ...files } = packageWithUnusedExport("one");
  const settings = { entry: ["index.mjs"], project: ["*.mjs"] };
  for (const { config, edit } of [
    { config: { "knip.json": JSON.stringify(settings) }, edit: "an edit of knip\\.json" },
    { config: {}, edit: "a new knip\\.json" },
  ]) {
    const { dir, git, check } = openRepo(t, {
      ...files,
      ...config,
      "one/lib.mjs": "export const used = 1;\n",
      "package.json": JSON.stringify({ name: "root", type: "module" }),
      "index.mjs": "export const out = 1;\n",
    });
    const change = {
      "one/lib.mjs": planted,
      "index.mjs": 'import { planted } from "./one/lib.mjs";\nexport const out = planted;\n',
    };
    writeFiles(dir, change);
    const [finding] = check().result.blockingFindings;
    assert.match(
      finding.message,
      new RegExp(`first merge only ${edit} in the repository root that lists "\\." and "one"`, "u"),
    );
    git("stash", "-q");
    writeFiles(dir, {
      "knip.json": JSON.stringify({ workspaces: { ".": settings, one: {} } }),
    });
    assert.deepEqual(check().result.blockingFindings, []);
    git("commit", "-q", "-m", "list the workspace");
    writeFiles(dir, change);
    assert.deepEqual(check().result.blockingFindings, []);
  }
});

test("a file that only a nested package uses clears after the step that its finding names", (t) => {
  const { dir, git, check } = openRepo(t, {
    "package.json": JSON.stringify({ name: "root", type: "module" }),
    "index.mjs": "export const out = 1;\n",
    "one/package.json": JSON.stringify({ name: "one", type: "module", main: "main.mjs" }),
    "one/main.mjs": "export const out = 1;\n",
  });
  const change = {
    "shared.mjs": "export const shared = 1;\n",
    "one/main.mjs": 'import { shared } from "../shared.mjs";\nexport const out = shared;\n',
  };
  writeFiles(dir, change);
  const [finding] = check().result.blockingFindings;
  assert.match(
    finding.message,
    /If code in a package inside it \(one\) uses it, first merge only a new knip\.json in the repository root that lists "\." and "one"/u,
  );
  git("stash", "-q");
  writeFiles(dir, { "knip.json": JSON.stringify({ workspaces: { ".": {}, one: {} } }) });
  assert.deepEqual(check().result.blockingFindings, []);
  git("commit", "-q", "-m", "list the workspace");
  writeFiles(dir, change);
  assert.deepEqual(check().result.blockingFindings, []);
});

test("a nested folder that git reads as its own bare repository can't hide a loosened configuration", (t) => {
  const { "one/lib.mjs": planted, ...files } = packageWithUnusedExport("one");
  const { dir, git, check } = openRepo(t, {
    ...files,
    "one/lib.mjs": "export const used = 1;\n",
    "one/knip.json": "{}",
  });
  writeFiles(dir, {
    "one/lib.mjs": planted,
    "one/knip.json": JSON.stringify({ ignore: ["lib.mjs"] }),
  });
  git("add", "-A");
  git("init", "-q", "--bare", "one");
  const { blockingFindings } = check().result;
  assert.deepEqual(locate(blockingFindings), ["one/lib.mjs exports"]);
});

test("removing the configuration of one of two packages does not switch knip off for it in auto mode", (t) => {
  const { "one/lib.mjs": planted, ...one } = packageWithUnusedExport("one");
  const { "two/lib.mjs": _, ...two } = packageWithUnusedExport("two");
  const used = "export const used = 1;\n";
  const { dir, check } = openRepo(t, {
    ...one,
    ...two,
    "one/lib.mjs": used,
    "two/lib.mjs": used,
    "one/knip.json": "{}",
    "two/knip.json": "{}",
  });
  fs.rmSync(path.join(dir, "one/knip.json"));
  writeFiles(dir, { "one/lib.mjs": planted });
  const { blockingFindings } = check({ mode: "auto" }).result;
  assert.deepEqual(locate(blockingFindings), ["one/lib.mjs exports"]);
});

test("repairing one invalid package.json does not let the change loosen another package", (t) => {
  const { "one/lib.mjs": planted, ...one } = packageWithUnusedExport("one");
  const { dir, check } = openRepo(t, {
    ...one,
    "one/lib.mjs": "export const used = 1;\n",
    "one/knip.json": "{}",
    "two/package.json": '{ "name": "two", }',
    "two/index.js": "",
  });
  writeFiles(dir, {
    "one/lib.mjs": planted,
    "one/knip.json": '{ "ignore": ["lib.mjs"] }',
    "two/package.json": '{ "name": "two" }',
  });
  for (const mode of ["auto", "enforcing"]) {
    const { result, logs } = check({ mode });
    assert.deepEqual(locate(result.blockingFindings), ["one/lib.mjs exports"]);
    assert.match(logs.join("\n"), /cannot be used in two, so only/u);
  }
});

test("listing a package as a workspace can't hide the configuration that the change adds to it", (t) => {
  const { "one/lib.mjs": planted, ...files } = packageWithUnusedExport("one");
  const { dir, check } = openRepo(t, {
    ...files,
    "one/lib.mjs": "export const used = 1;\n",
    "package.json": JSON.stringify({ name: "root", type: "module", main: "index.mjs" }),
    "index.mjs": "export const out = 1;\n",
  });
  const settings = { ignore: ["lib.mjs"] };
  writeFiles(dir, {
    "one/lib.mjs": planted,
    "one/knip.json": JSON.stringify(settings),
    "knip.json": JSON.stringify({ workspaces: { ".": {}, one: settings } }),
  });
  assert.deepEqual(locate(check().result.blockingFindings), ["one/lib.mjs exports"]);
  fs.rmSync(path.join(dir, "one/knip.json"));
  writeFiles(dir, { "one/knip.js": "export default {};\n" });
  assert.throws(check, /in one: this change edits knip\.js, and knip would run that code/u);
});

test("a folder that loses its package.json can't add knip configuration code", (t) => {
  const { "one/lib.mjs": _, ...files } = packageWithUnusedExport("one");
  const { dir, check } = openRepo(t, {
    ...files,
    "one/lib.mjs": "export const used = 1;\n",
    "package.json": JSON.stringify({ name: "root", type: "module", main: "one/main.mjs" }),
    "knip.json": "{}",
  });
  const proof = path.join(dir, "ran");
  fs.rmSync(path.join(dir, "one/package.json"));
  writeFiles(dir, {
    "knip.json": '{ "ignore": ["gen/**"] }',
    "one/knip.js": `process.getBuiltinModule("node:fs").writeFileSync(${JSON.stringify(proof)}, "");\nexport default {};\n`,
  });
  assert.throws(
    () => check({ mode: "auto" }),
    /in one: this change edits knip\.js, and knip would run that code/u,
  );
  assert.equal(fs.existsSync(proof), false);
  fs.rmSync(path.join(dir, "one/knip.js"));
  for (const mode of ["auto", "enforcing"]) {
    assert.deepEqual(check({ mode }).result.blockingFindings, []);
  }
});

test("a package that moves to a folder of fixtures can't add knip configuration code", (t) => {
  const { "one/lib.mjs": _, ...files } = packageWithUnusedExport("one");
  const { dir, git, check } = openRepo(t, {
    ...files,
    "one/lib.mjs": "export const used = 1;\n",
    "package.json": JSON.stringify({ name: "root", type: "module", main: "index.mjs" }),
    "index.mjs": "export const out = 1;\n",
    "knip.json": '{ "ignore": ["fixtures/**"] }',
  });
  const proof = path.join(dir, "ran");
  fs.mkdirSync(path.join(dir, "fixtures"));
  git("mv", "one", "fixtures/one");
  writeFiles(dir, {
    "knip.json": '{ "ignore": ["fixtures/**", "gen/**"] }',
    "fixtures/one/knip.js": `process.getBuiltinModule("node:fs").writeFileSync(${JSON.stringify(proof)}, "");\nexport default {};\n`,
  });
  for (const mode of ["auto", "enforcing"]) {
    assert.deepEqual(check({ mode }).result.blockingFindings, []);
    assert.equal(fs.existsSync(proof), false);
  }
});

test("a nested package with configuration code can merge into the package around it", (t) => {
  const { "one/lib.mjs": _, ...files } = packageWithUnusedExport("one");
  for (const settings of [{}, { "knip.json": '{ "ignore": ["gen/**"] }' }]) {
    const { dir, check } = openRepo(t, {
      ...files,
      "one/lib.mjs": "export const used = 1;\n",
      "one/knip.js": "export default {};\n",
      "package.json": JSON.stringify({ name: "root", type: "module", main: "one/main.mjs" }),
      "knip.json": "{}",
    });
    fs.rmSync(path.join(dir, "one/package.json"));
    writeFiles(dir, settings);
    assert.throws(check, /in one: .* Fix: delete the code configuration and write its settings/u);
    fs.rmSync(path.join(dir, "one/knip.js"));
    for (const oneSettings of [{}, { "one/knip.json": "{}" }]) {
      writeFiles(dir, oneSettings);
      for (const mode of ["auto", "enforcing"]) {
        assert.deepEqual(check({ mode }).result.blockingFindings, []);
      }
    }
  }
});

test("a package that moves keeps its own configuration, and still can't loosen it", (t) => {
  const { "one/lib.mjs": planted, ...files } = packageWithUnusedExport("one");
  const settings = { ignore: ["old/**"] };
  for (const mode of ["auto", "enforcing"]) {
    const { dir, git, check } = openRepo(t, {
      ...files,
      "one/lib.mjs": "export const used = 1;\n",
      "one/knip.json": JSON.stringify(settings),
      "one/old/dead.mjs": "export const dead = 1;\n",
    });
    git("mv", "one", "two");
    assert.deepEqual(check({ mode }).result.blockingFindings, []);
    writeFiles(dir, {
      "two/lib.mjs": planted,
      "two/knip.json": JSON.stringify({ ignore: [...settings.ignore, "lib.mjs"] }),
    });
    const { blockingFindings } = check({ mode }).result;
    assert.deepEqual(locate(blockingFindings), ["two/lib.mjs exports"]);
  }
});

test("a moved package with an edited configuration does not count its old findings as new", (t) => {
  const { dir, git, check } = openRepo(t, {
    ...packageWithUnusedExport("one"),
    "one/knip.json": "{}",
  });
  git("mv", "one", "two");
  writeFiles(dir, { "two/knip.json": '{ "ignore": ["gen/**"] }' });
  const { result } = check({ mode: "auto" });
  assert.deepEqual(result.blockingFindings, []);
  assert.deepEqual(locate(result.advisoryFindings), ["two/lib.mjs exports"]);
});

test("removing the package.json of a checked package fails while its files stay", (t) => {
  const { "one/lib.mjs": _, ...clean } = packageWithUnusedExport("one");
  const files = { ...clean, "one/lib.mjs": "export const used = 1;\n" };
  const cases = [
    { config: {}, mode: "enforcing" },
    { config: { "one/knip.json": "{}" }, mode: "auto" },
  ];
  for (const { config, mode } of cases) {
    const { dir, check } = openRepo(t, { ...files, ...config });
    const removeManifest = () => fs.rmSync(path.join(dir, "one/package.json"));
    removeManifest();
    assert.throws(
      () => check({ mode }),
      /removes the package\.json from one, so knip would no longer check .*one\/lib\.mjs.*Fix: keep a package\.json/u,
    );
    assert.equal(check({ mode, isOffOnBase: true }).result.skipped, true);
    writeFiles(dir, { "package.json": '{ "name": "above", "main": "one/main.mjs" }' });
    assert.deepEqual(check({ mode }).result.blockingFindings, []);
    fs.rmSync(path.join(dir, "package.json"));
    fs.rmSync(path.join(dir, "one"), { recursive: true });
    assert.equal(check({ mode }).result.skipped, true);
  }
  const { dir, check } = openRepo(t, files);
  fs.rmSync(path.join(dir, "one/package.json"));
  assert.equal(check({ mode: "auto" }).result.skipped, true);
});

test("following the message about an unused file of a workspace clears it", (t) => {
  const { "a/lib.mjs": _, ...clean } = packageWithUnusedExport("a");
  const { dir, check } = openRepo(t, {
    ...clean,
    "a/lib.mjs": "export const used = 1;\n",
    "a/tool.mjs": "export const run = 1;\n",
    "package.json": JSON.stringify({ name: "root", workspaces: ["a"] }),
  });
  const [finding] = check().result.blockingFindings;
  assert.match(
    finding.message,
    /path inside its workspace, .* under "workspaces" of the knip configuration in the repository root/u,
  );
  writeFiles(dir, {
    "knip.json": JSON.stringify({ workspaces: { a: { entry: ["main.mjs", "tool.mjs"] } } }),
  });
  assert.deepEqual(check().result.blockingFindings, []);
});

test("listing a nested package that has its own configuration keeps it when it is moved, as the finding says", (t) => {
  const { dir, check } = openRepo(t, {
    ...packageWithUnusedExport("one"),
    "one/knip.json": '{ "ignore": ["gen/**"] }',
    "one/gen/made.mjs": "export const made = 1;\n",
    "package.json": JSON.stringify({ name: "root", type: "module", main: "index.mjs" }),
    "knip.json": "{}",
    "index.mjs": 'import { planted } from "./one/lib.mjs";\nexport const out = planted;\n',
  });
  const [finding] = check().result.blockingFindings;
  assert.match(
    finding.message,
    /move the knip settings that the package has of its own under "one" there and delete them/u,
  );
  fs.rmSync(path.join(dir, "one/knip.json"));
  writeFiles(dir, {
    "knip.json": JSON.stringify({ workspaces: { ".": {}, one: { ignore: ["gen/**"] } } }),
  });
  assert.deepEqual(check().result.blockingFindings, []);
});

test("a committed knip suppressions file does not hide a finding", (t) => {
  const planted = packageWithUnusedExport("one");
  const { dir, check } = openRepo(t, planted);
  const [command, ...args] = resolveTrustedNpmBinary(KNIP, process.env);
  execFileSync(command, [...args, "--suppress-all"], {
    cwd: path.join(dir, "one"),
    stdio: "ignore",
  });
  assert.ok(fs.existsSync(path.join(dir, "one/.knip-suppressions.json")));
  assert.deepEqual(locate(check().result.blockingFindings), ["one/lib.mjs exports"]);
});

test("a nested package keeps only what the configuration above says about its own files", (t) => {
  const project = ["scripts/**/*.mjs"];
  for (const settings of [
    { entry: ["scripts/run.mjs"], project },
    { workspaces: { ".": { project } } },
  ]) {
    const { check } = openRepo(t, {
      ...packageWithUnusedExport("one"),
      "one/dead.mjs": "export const dead = 1;\n",
      "knip.json": JSON.stringify(settings),
    });
    assert.deepEqual(locate(check().result.blockingFindings), [
      "one/dead.mjs files",
      "one/lib.mjs exports",
    ]);
  }
  const ignored = openRepo(t, {
    ...packageWithUnusedExport("one"),
    "knip.json": JSON.stringify({ ignore: ["one/lib.mjs"] }),
  });
  assert.deepEqual(ignored.check().result.blockingFindings, []);
});

test("following the message about an unused file of a nested package clears it", (t) => {
  const own = { "one/knip.json": '{ "entry": ["main.mjs"] }' };
  for (const { files, advice, fix } of [
    {
      files: {},
      advice: /add a knip\.json with "entry": \["tool\.mjs"\] to one instead/u,
      fix: { "one/knip.json": '{ "entry": ["tool.mjs"] }' },
    },
    {
      files: own,
      advice: /name "tool\.mjs" in "entry" of the knip configuration in one instead/u,
      fix: { "one/knip.json": '{ "entry": ["main.mjs", "tool.mjs"] }' },
    },
    {
      files: { "knip.json": "{}" },
      advice: /name "one\/tool\.mjs" in "entry" of the knip configuration in the repository root/u,
      fix: { "knip.json": '{ "entry": ["one/tool.mjs"] }' },
    },
    {
      files: { "knip.json": '{ "workspaces": { ".": {} } }' },
      advice: /name "one\/tool\.mjs" in "entry" of "\." under "workspaces" of the knip/u,
      fix: { "knip.json": '{ "workspaces": { ".": { "entry": ["one/tool.mjs"] } } }' },
    },
  ]) {
    const { "one/lib.mjs": _, ...clean } = packageWithUnusedExport("one");
    const { dir, check } = openRepo(t, {
      ...clean,
      "one/lib.mjs": "export const used = 1;\n",
      ...files,
    });
    writeFiles(dir, { "one/tool.mjs": "export const run = 1;\n" });
    const [finding] = check().result.blockingFindings;
    assert.match(finding.message, advice);
    writeFiles(dir, fix);
    for (const mode of ["auto", "enforcing"]) {
      assert.deepEqual(check({ mode }).result.blockingFindings, []);
    }
  }
});

test("following the message keeps the index file of a package without main in use", (t) => {
  const { dir, check } = openRepo(t, {
    "one/package.json": JSON.stringify({ name: "one", type: "module" }),
    "one/index.mjs": "export const out = 1;\n",
  });
  writeFiles(dir, { "one/tool.mjs": "export const run = 1;\n" });
  const [finding] = check().result.blockingFindings;
  assert.match(finding.message, /it must also name .* such as its index file/u);
  writeFiles(dir, { "one/knip.json": '{ "entry": ["index.mjs", "tool.mjs"] }' });
  assert.deepEqual(check().result.blockingFindings, []);
});

test("a nested package can't inherit a code configuration, and moving it to knip.json clears that", (t) => {
  const { "one/lib.mjs": _, ...files } = packageWithUnusedExport("one");
  const { dir, check } = openRepo(t, {
    ...files,
    "one/lib.mjs": "export const used = 1;\n",
    "knip.js": "export default {};\n",
  });
  assert.throws(check, /knip\.js above it is code.*Fix: delete knip\.js and write its settings/u);
  fs.rmSync(path.join(dir, "knip.js"));
  writeFiles(dir, { "knip.json": "{}" });
  assert.deepEqual(check().result.blockingFindings, []);
});

test("deleting the package.json whose knip field a nested package inherits is judged by that field", (t) => {
  const { "one/lib.mjs": planted, ...files } = packageWithUnusedExport("one");
  const { dir, check } = openRepo(t, {
    ...files,
    "one/lib.mjs": "export const used = 1;\n",
    "package.json": JSON.stringify({ name: "root", knip: {} }),
  });
  fs.rmSync(path.join(dir, "package.json"));
  writeFiles(dir, { "one/lib.mjs": planted });
  const { blockingFindings } = check({ mode: "auto" }).result;
  assert.deepEqual(locate(blockingFindings), ["one/lib.mjs exports"]);
  assert.match(blockingFindings[0].message, /with the knip field of package\.json as on HEAD/u);
});

test("files that another package uses are checked after the two steps that the warning names", (t) => {
  const tool = { name: "tool", type: "module", main: "main.mjs" };
  const settings = { ignore: ["old.mjs"] };
  const { dir, git, check } = openRepo(t, {
    "src/tool/package.json": JSON.stringify({ ...tool, knip: settings }),
    "src/tool/main.mjs": 'import { used } from "./shared/lib.mjs";\nexport const out = used;\n',
    "src/tool/old.mjs": "export const old = 1;\n",
    "src/shared/lib.mjs": "export const used = 1;\n",
  });
  fs.symlinkSync("../shared", path.join(dir, "src/tool/shared"));
  assert.match(
    check().logs.join("\n"),
    /src\/shared\/lib\.mjs.*first merge only a knip\.json in the folder that holds both/u,
  );
  writeFiles(dir, {
    "src/knip.json": JSON.stringify({ workspaces: { ".": {}, tool: settings } }),
  });
  assert.deepEqual(check().result.blockingFindings, []);
  git("commit", "-q", "-m", "list the workspace");
  writeFiles(dir, {
    "src/package.json": JSON.stringify({ private: true, type: "module" }),
    "src/tool/package.json": JSON.stringify(tool),
  });
  const { result, logs } = check();
  assert.deepEqual(result.blockingFindings, []);
  assert.deepEqual(logs, []);
});

test("a package.json that knip skips as invalid fails, and a change that corrects it passes", (t) => {
  const broken = '{ "name": "a", }';
  const { dir, check } = openRepo(t, {
    "package.json": JSON.stringify({
      name: "root",
      workspaces: ["a"],
      knip: {},
    }),
    "index.js": "",
    "a/package.json": broken,
    "a/index.js": "",
  });
  assert.throws(check, /knip left a package out: .*a\/package\.json .*Fix: correct that/su);
  writeFiles(dir, { "a/package.json": '{ "name": "a" }' });
  assert.equal(check({ mode: "auto" }).result.ok, true);
  writeFiles(dir, { "package.json": broken });
  assert.throws(check, /^Error: package\.json is not valid JSON \(.*\)\. Fix: correct it\./u);
});

test("a change can delete a package whose package.json was invalid", (t) => {
  const { dir, check } = openRepo(t, {
    "package.json": JSON.stringify({ name: "root", main: "index.js" }),
    "knip.json": "{}",
    "index.js": "",
    "a/package.json": '{ "name": "a", }',
    "a/index.js": "",
  });
  fs.rmSync(path.join(dir, "a"), { recursive: true });
  assert.equal(check({ mode: "auto" }).result.ok, true);
});
