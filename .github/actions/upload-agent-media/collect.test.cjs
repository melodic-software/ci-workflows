"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { parseWorkflow } = require("#scripts/workflow-yaml");
const { makeTemporaryDirectory } = require("#scripts/temporary-directories.cjs");

const MEDIA = ".automation-context/media";

function listFiles(folder) {
  return fs
    .readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => path.relative(folder, path.join(entry.parentPath, entry.name)))
    .sort();
}

function collect(prepare, env = {}) {
  const root = makeTemporaryDirectory("agent-media-");
  const checkout = path.join(root, "checkout");
  fs.mkdirSync(path.join(checkout, ".automation-context"), { recursive: true });
  fs.writeFileSync(path.join(root, "secret.png"), "secret");
  prepare(checkout, root);
  const output = path.join(root, "output");
  const run = spawnSync("bash", [path.join(__dirname, "collect.sh")], {
    cwd: checkout,
    encoding: "utf8",
    env: { PATH: process.env.PATH, RUNNER_TEMP: root, GITHUB_OUTPUT: output, ...env },
  });
  assert.equal(run.status, 0, run.stderr);
  const staged = fs.existsSync(output)
    ? /^path=(.+)$/mu.exec(fs.readFileSync(output, "utf8"))[1]
    : undefined;
  return { files: staged === undefined ? [] : listFiles(staged), stderr: run.stderr };
}

function putMedia(checkout, files) {
  fs.mkdirSync(path.join(checkout, MEDIA), { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(checkout, MEDIA, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
}

test("videos and images are collected, other files are not", () => {
  const { files } = collect((checkout) =>
    putMedia(checkout, {
      "first/a b.webm": "video",
      "second/a b.webm": "video",
      ".named-after-a-hidden-path/video.webm": "video",
      "shot.png": "image",
      "notes.txt": "text",
    }),
  );
  assert.deepEqual(files, [
    ".named-after-a-hidden-path/video.webm",
    "first/a b.webm",
    "second/a b.webm",
    "shot.png",
  ]);
  const action = parseWorkflow(fs.readFileSync(path.join(__dirname, "action.yml"), "utf8"));
  assert.equal(action.runs.steps.at(-1).with["include-hidden-files"], true);
});

test("a run without media uploads nothing", () => {
  assert.deepEqual(collect(() => {}).files, []);
  assert.deepEqual(collect((checkout) => putMedia(checkout, { "notes.txt": "text" })).files, []);
});

test("a link never publishes a file from outside the media folder", () => {
  const linkedFiles = collect((checkout, root) => {
    putMedia(checkout, { "shot.png": "image" });
    fs.symlinkSync(path.join(root, "secret.png"), path.join(checkout, MEDIA, "soft.png"));
    fs.linkSync(path.join(root, "secret.png"), path.join(checkout, MEDIA, "hard.png"));
    fs.symlinkSync(root, path.join(checkout, MEDIA, "folder"));
  });
  assert.deepEqual(linkedFiles.files, ["shot.png"]);

  const linkedFolder = collect((checkout, root) =>
    fs.symlinkSync(root, path.join(checkout, MEDIA)),
  );
  assert.deepEqual(linkedFolder.files, []);
  assert.match(linkedFolder.stderr, /::warning::.*is a link/u);

  const linkedContext = collect((checkout, root) => {
    fs.mkdirSync(path.join(root, "media"));
    fs.writeFileSync(path.join(root, "media", "secret.png"), "secret");
    fs.rmdirSync(path.join(checkout, ".automation-context"));
    fs.symlinkSync(root, path.join(checkout, ".automation-context"));
  });
  assert.deepEqual(linkedContext.files, []);
});

test("media over the limit is not uploaded, and the log says so", () => {
  const { files, stderr } = collect(
    (checkout) => putMedia(checkout, { "long.webm": Buffer.alloc(1024 * 1024) }),
    { MEDIA_LIMIT_MIB: "1" },
  );
  assert.deepEqual(files, []);
  assert.match(stderr, /::warning::.*1 MiB.*limit/u);
});

test("the agent job uploads media after the credential scan and before the patch export removes the folder", () => {
  const workflow = fs.readFileSync(
    path.join(__dirname, "../../workflows/_execute-agent.yml"),
    "utf8",
  );
  const { steps } = parseWorkflow(workflow).jobs["run-agent"];
  const at = steps.findIndex(({ uses }) => uses === "$/.github/actions/upload-agent-media");
  assert.ok(steps.findIndex(({ id }) => id === "normalize") < at);
  assert.ok(at < steps.findIndex(({ id }) => id === "export-patch"));
  assert.match(steps[at].if, /steps\.normalize\.outputs\.execution-file-clean == 'true'/u);
});
