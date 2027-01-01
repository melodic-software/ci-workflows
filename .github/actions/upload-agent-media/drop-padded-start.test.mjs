import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { REPO_ROOT } from "#scripts/github-module-graph.cjs";
import { makeTemporaryDirectory } from "#scripts/temporary-directories.cjs";

import { findFfmpeg, LEAD_FRAMES, paddedStart, readEdges } from "./drop-padded-start.mjs";

const SCRIPT = path.join(import.meta.dirname, "drop-padded-start.mjs");
const RECORDINGS = path.join(REPO_ROOT, "fixtures", "recordings");
const ffmpeg = findFfmpeg(process.env.PLAYWRIGHT_BROWSERS_PATH);
const WITH_FFMPEG = {
  skip:
    ffmpeg === undefined &&
    process.env.CI !== "true" &&
    "PLAYWRIGHT_BROWSERS_PATH has no ffmpeg of Playwright",
};

function dropFrom(source, env = {}) {
  const file = path.join(makeTemporaryDirectory("padded-start-"), "video.webm");
  fs.copyFileSync(source, file);
  const before = fs.readFileSync(file);
  const run = spawnSync(process.execPath, [SCRIPT, file], {
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
  return { ...run, file, changed: !before.equals(fs.readFileSync(file)) };
}

test("a start is padded only until the first frame that fills the picture", () => {
  const full = { right: false, bottom: false };
  const padded = { right: true, bottom: true };
  assert.equal(paddedStart([full, padded]), 0);
  assert.equal(paddedStart([padded, full, padded]), 1);
  assert.equal(paddedStart([padded, padded, full]), 2);
  assert.equal(paddedStart([{ right: true, bottom: false }, full]), 0);
  assert.equal(paddedStart([{ right: false, bottom: true }, full]), 0);
});

test("a page that stays small longer than the lead is meant to be small", () => {
  const padded = { right: true, bottom: true };
  assert.equal(paddedStart([]), 0);
  assert.equal(paddedStart([padded, padded]), 0);
  assert.equal(paddedStart(Array.from({ length: LEAD_FRAMES + 1 }, () => padded)), 0);
});

test(
  "the first image of a recording with a small first page shows the full page",
  WITH_FFMPEG,
  () => {
    const source = path.join(RECORDINGS, "one-padded-frame.webm");
    const original = readEdges(ffmpeg, source);
    assert.equal(paddedStart(original), 1);

    const { status, stderr, file, changed } = dropFrom(source);
    assert.equal(status, 0, stderr);
    assert.equal(changed, true);
    const edges = readEdges(ffmpeg, file);
    assert.deepEqual(edges[0], { right: false, bottom: false });
    assert.equal(edges.length, original.length);
    const { stderr: description } = spawnSync(ffmpeg, ["-i", file], { encoding: "utf8" });
    assert.match(description, /Duration: 00:00:01\.28, start: 0\.000000/u);
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ["video.webm"]);
    assert.equal(dropFrom(file).changed, false);
  },
);

test("a recording whose page is small throughout stays as it is", WITH_FFMPEG, () => {
  const { status, stderr, changed } = dropFrom(path.join(RECORDINGS, "always-padded.webm"));
  assert.deepEqual([status, stderr, changed], [0, "", false]);
});

test("a video that cannot be read stays as it is, and the log says so", WITH_FFMPEG, () => {
  const broken = path.join(makeTemporaryDirectory("broken-video-"), "broken.webm");
  fs.writeFileSync(broken, Buffer.from("1a45dfa39f4286810142f781", "hex"));
  const { status, stderr, changed } = dropFrom(broken);
  assert.deepEqual([status, changed], [0, false]);
  assert.match(stderr, /^::warning::The start of 1 recording could not be checked/u);
});

test("without the ffmpeg of Playwright a recording stays as it is, and the log says so", () => {
  const source = path.join(RECORDINGS, "one-padded-frame.webm");
  const { status, stderr, changed } = dropFrom(source, {
    PLAYWRIGHT_BROWSERS_PATH: makeTemporaryDirectory("no-browsers-"),
  });
  assert.deepEqual([status, changed], [0, false]);
  assert.match(stderr, /^::warning::The start of 1 recording could not be checked/u);
});
