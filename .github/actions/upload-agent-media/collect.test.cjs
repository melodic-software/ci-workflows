"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { parseWorkflow } = require("#scripts/workflow-yaml");
const { makeTemporaryDirectory } = require("#scripts/temporary-directories.cjs");

const MEDIA = ".automation-context/media";
const PNG = Buffer.from("89504e470d0a1a0a0000000d", "hex");
const JPEG = Buffer.from("ffd8ffe000104a4649460001", "hex");
const WEBM = Buffer.from("1a45dfa39f4286810142f781", "hex");
const MP4 = Buffer.from("000000206674797069736f6d", "hex");

function listFiles(folder) {
  return fs
    .readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => path.relative(folder, path.join(entry.parentPath, entry.name)))
    .sort();
}

function runCollect(prepare, env = {}) {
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
  return { run, output };
}

function collect(prepare, env) {
  const { run, output } = runCollect(prepare, env);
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
      "first/a b.webm": WEBM,
      "second/a b.webm": WEBM,
      ".named-after-a-hidden-path/video.webm": WEBM,
      "clip.mp4": MP4,
      "photo.jpeg": JPEG,
      "photo.jpg": JPEG,
      "shot.png": PNG,
      "notes.txt": PNG,
    }),
  );
  assert.deepEqual(files, [
    ".named-after-a-hidden-path/video.webm",
    "clip.mp4",
    "first/a b.webm",
    "photo.jpeg",
    "photo.jpg",
    "second/a b.webm",
    "shot.png",
  ]);
  const action = parseWorkflow(fs.readFileSync(path.join(__dirname, "action.yml"), "utf8"));
  assert.equal(action.runs.steps.at(-1).with["include-hidden-files"], true);
});

test("the start of each collected WebM video is checked before the size", () => {
  const bin = makeTemporaryDirectory("recording-node-");
  const log = path.join(bin, "log");
  fs.writeFileSync(
    path.join(bin, "node"),
    `#!/usr/bin/env bash\nshift\nprintf '%s\\n' "\${@##*/}" >"${log}"\nhead -c 1048576 /dev/zero >>"$1"\n`,
    { mode: 0o755 },
  );
  const { files, stderr } = collect(
    (checkout) => putMedia(checkout, { "a.webm": WEBM, "b.mp4": MP4, "c.png": PNG }),
    { PATH: `${bin}:${process.env.PATH}`, MEDIA_LIMIT_MIB: "1" },
  );
  assert.equal(fs.readFileSync(log, "utf8"), "a.webm\n");
  assert.deepEqual(files, []);
  assert.match(stderr, /The limit is 1 MiB/u);
});

test("text with the name of an image or a video is not collected, and the log says so", () => {
  const disguised = { "text.png": "text", "short.webm": "", "late.mp4": `text${MP4}` };
  const mixed = collect((checkout) => putMedia(checkout, { ...disguised, "shot.png": PNG }));
  assert.deepEqual(mixed.files, ["shot.png"]);
  assert.match(mixed.stderr, /::warning::3 of the agent's/u);
  assert.deepEqual(collect((checkout) => putMedia(checkout, disguised)).files, []);
});

test("a name that an artifact cannot hold does not stop the other files", () => {
  const { files, stderr } = collect((checkout) =>
    putMedia(checkout, {
      "at 12:30.png": PNG,
      "line\nbreak.png": PNG,
      "a?/b.png": PNG,
      "shot.png": PNG,
    }),
  );
  assert.deepEqual(files, ["shot.png"]);
  assert.match(stderr, /::warning::3 of the agent's/u);
});

test("only media that the credential scan found clean is uploaded", () => {
  const { steps } = parseWorkflow(fs.readFileSync(path.join(__dirname, "action.yml"), "utf8")).runs;
  const [collected, scanned, uploaded] = steps;
  assert.equal(scanned.uses, "$/.github/actions/scan-upload");
  assert.equal(scanned.with.path, uploaded.with.path);
  assert.equal(uploaded.with.path, `\${{ steps.${collected.id}.outputs.path }}`);
  assert.equal(uploaded.if, `\${{ steps.${scanned.id}.outputs.clean == 'true' }}`);

  const token = `ghp_${"a1B2".repeat(9)}`;
  const scan = (content) => {
    const folder = makeTemporaryDirectory("agent-media-scan-");
    fs.writeFileSync(path.join(folder, "shot.png"), content);
    const output = path.join(folder, "..", `${path.basename(folder)}-output`);
    spawnSync("node", [path.join(__dirname, "../scan-upload/scan.cjs")], {
      env: { PATH: process.env.PATH, SCAN_PATHS: folder, GITHUB_OUTPUT: output },
    });
    return fs.existsSync(output) && fs.readFileSync(output, "utf8");
  };
  assert.equal(scan(PNG), "clean=true\n");
  assert.equal(scan(Buffer.concat([PNG, Buffer.from(token)])), false);
});

test("a run without media uploads nothing", () => {
  assert.deepEqual(collect(() => {}).files, []);
  assert.deepEqual(collect((checkout) => putMedia(checkout, { "notes.txt": "text" })).files, []);
});

test("a find that cannot list the media fails the step", () => {
  const bin = makeTemporaryDirectory("failing-find-");
  fs.writeFileSync(path.join(bin, "find"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const { run, output } = runCollect((checkout) => putMedia(checkout, { "shot.png": PNG }), {
    PATH: `${bin}:${process.env.PATH}`,
  });
  assert.notEqual(run.status, 0);
  assert.equal(fs.existsSync(output), false);
  assert.match(run.stdout, /::error::upload-agent-media: find could not list/u);
});

test("a link never publishes a file from outside the media folder", () => {
  const linkedFiles = collect((checkout, root) => {
    putMedia(checkout, { "shot.png": PNG });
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
    (checkout) =>
      putMedia(checkout, { "long.webm": Buffer.concat([WEBM, Buffer.alloc(1024 * 1024)]) }),
    { MEDIA_LIMIT_MIB: "1" },
  );
  assert.deepEqual(files, []);
  assert.match(stderr, /::warning::.*1 MiB.*limit/u);

  const disguised = collect(
    (checkout) => putMedia(checkout, { "a.png": Buffer.alloc(1024 * 1024), "shot.png": PNG }),
    { MEDIA_LIMIT_MIB: "1" },
  );
  assert.deepEqual(disguised.files, ["shot.png"]);
});

test("the agent job uploads media of a run with Playwright after the credential scan and before the patch export removes the folder", () => {
  const workflow = fs.readFileSync(
    path.join(__dirname, "../../workflows/_execute-agent.yml"),
    "utf8",
  );
  const { steps } = parseWorkflow(workflow).jobs["run-agent"];
  const at = steps.findIndex(({ uses }) => uses === "$/.github/actions/upload-agent-media");
  assert.ok(steps.findIndex(({ id }) => id === "normalize") < at);
  assert.ok(at < steps.findIndex(({ id }) => id === "export-patch"));
  assert.match(steps[at].if, /&& env\.PLAYWRIGHT_BROWSERS_PATH != '' &&/u);
  assert.match(steps[at].if, /steps\.normalize\.outputs\.execution-file-clean == 'true'/u);
});
