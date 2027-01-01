import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { makeTemporaryDirectory } from "../../scripts/temporary-directories.cjs";
import { changeFixtureRepo, writePinnedTool, writeStandards } from "./git-fixture.mjs";
import { withWorkingCopy } from "./tools/working-copy.mjs";

const RUN_SCRIPT = path.join(import.meta.dirname, "run.mjs");

const KILLED_WHILE_JUDGING = [
  {
    what: "the configuration of the base branch",
    tool: "knip",
    base: { "knip.json": '{"entry":["on-base.js"]}', "package.json": "{}", "a.js": "" },
    edit: { "knip.json": '{"entry":["a.js"]}' },
    judged: "knip.json",
    clean: '{"issues":[]}',
  },
  {
    what: "the content of the base branch",
    tool: "hadolint",
    base: { Dockerfile: "FROM on-base\n" },
    edit: { Dockerfile: "FROM changed\n" },
    judged: "Dockerfile",
    clean: "[]",
  },
];

for (const { what, tool, base, edit, judged, clean } of KILLED_WHILE_JUDGING) {
  test(`a check that is killed while ${tool} judges ${what} leaves the working folder as it was`, async (t) => {
    const { dir, gitEnv, git } = changeFixtureRepo({ base, edit });
    const bin = makeTemporaryDirectory("sa-bin-");
    const standardsDir = makeTemporaryDirectory("sa-standards-");
    writeStandards(standardsDir, { ".hadolint.yaml": "" });
    const started = path.join(bin, "started");
    fs.mkdirSync(started);
    writePinnedTool(
      bin,
      tool,
      `#!${process.execPath}
const fs = require("node:fs");
if (fs.readFileSync(${JSON.stringify(judged)}, "utf8").includes("on-base")) {
  fs.writeFileSync(${JSON.stringify(path.join(bin, "pid"))}, String(process.pid));
  fs.renameSync(${JSON.stringify(path.join(bin, "pid"))}, ${JSON.stringify(path.join(started, "pid"))});
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000);
}
console.log(${JSON.stringify(clean)});
`,
    );
    const statusBefore = String(git("status", "--porcelain"));
    const watcher = fs.watch(started);
    const check = spawn(process.execPath, [RUN_SCRIPT, `--tools=${tool}`, "--mode=auto"], {
      cwd: dir,
      env: {
        ...gitEnv,
        PATH: `${bin}${path.delimiter}${gitEnv.PATH}`,
        ROOT_DIR: dir,
        BASE_REF: "HEAD",
        STANDARDS_DIR: standardsDir,
      },
      stdio: "ignore",
    });
    t.after(() => watcher.close());
    const exited = once(check, "close");
    await Promise.race([once(watcher, "change"), exited]);
    check.kill("SIGKILL");
    const [, signal] = await exited;
    process.kill(Number(fs.readFileSync(path.join(started, "pid"), "utf8")), "SIGKILL");

    assert.equal(signal, "SIGKILL");
    assert.equal(fs.readFileSync(path.join(dir, judged), "utf8"), edit[judged]);
    assert.equal(String(git("status", "--porcelain")), statusBefore);
  });
}

test("the copy holds what the working folder holds, and a write to a checked file stays in the copy", () => {
  const { dir, git } = changeFixtureRepo({
    base: {
      ".gitignore": "node_modules/\nbuild/\n*.log\n",
      "deleted.js": "",
      "project/a.js": "on-base",
      "packages/own/index.js": "on-base",
      "moved/b.js": "",
    },
    baseLinks: { "project/link.js": "a.js" },
    remove: ["deleted.js", "moved/b.js"],
    edit: {
      "project/a.js": "edited",
      "project/new.js": "untracked",
      "project/debug.log": "ignored",
      "build/out.js": "ignored",
      "build/kept.js": "ignored",
      "node_modules/dep/index.js": "dependency",
      "packages/own/index.js": "edited",
    },
  });
  fs.symlinkSync("../packages/own", path.join(dir, "node_modules/own"));
  fs.rmdirSync(path.join(dir, "moved"));
  fs.symlinkSync("packages", path.join(dir, "moved"));
  fs.writeFileSync(path.join(dir, ".git/info/exclude"), "excluded.js\n");
  const project = path.join(dir, "project");
  const statusBefore = String(git("status", "--porcelain"));

  const leftBehind = withWorkingCopy(project, ["../build/kept.js"], (copy) => {
    const read = (file) => fs.readFileSync(path.join(copy, file), "utf8");
    const gitInCopy = (...args) => String(git("-C", copy, ...args)).trim();
    assert.equal(read("a.js"), "edited");
    assert.equal(read("new.js"), "untracked");
    assert.equal(read("debug.log"), "ignored");
    assert.equal(read("../build/out.js"), "ignored");
    assert.equal(read("../node_modules/dep/index.js"), "dependency");
    assert.equal(fs.existsSync(path.join(copy, "../deleted.js")), false);
    assert.equal(fs.readlinkSync(path.join(copy, "../moved")), "packages");
    assert.equal(gitInCopy("rev-parse", "--show-prefix"), "project/");
    assert.equal(gitInCopy("show", "HEAD:project/a.js"), "on-base");
    assert.equal(gitInCopy("check-ignore", "excluded.js"), "excluded.js");

    for (const file of ["link.js", "new.js", "../build/kept.js", "../node_modules/own/index.js"]) {
      fs.writeFileSync(path.join(copy, file), "written by a check");
    }
    assert.equal(read("a.js"), "written by a check");
    return copy;
  });

  const inFolder = (file) => fs.readFileSync(path.join(project, file), "utf8");
  assert.equal(inFolder("a.js"), "edited");
  assert.equal(inFolder("new.js"), "untracked");
  assert.equal(inFolder("../build/kept.js"), "ignored");
  assert.equal(inFolder("../packages/own/index.js"), "edited");
  assert.equal(inFolder("../build/out.js"), "ignored");
  assert.equal(inFolder("../node_modules/dep/index.js"), "dependency");
  assert.equal(String(git("status", "--porcelain")), statusBefore);
  assert.equal(fs.existsSync(leftBehind), false);
});
