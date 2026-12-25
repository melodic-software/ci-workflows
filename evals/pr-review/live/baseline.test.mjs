import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";

import { readBaseline, runBaselineCli, writeBaseline } from "./baseline.mjs";

const CLI = path.join(import.meta.dirname, "baseline.mjs");

const SUMMARY = {
  lane: "code-review",
  reps: 3,
  cases: [
    { id: "a", label: "negative", score: 1 },
    { id: "b", label: "positive", score: 0 },
    { id: "c", label: "negative", score: 0 },
  ],
};

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "live-baseline-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("a baseline keeps every case, in one file for each label", (t) => {
  const dir = tempDir(t);
  writeBaseline(SUMMARY, dir);
  assert.deepEqual(fs.readdirSync(dir).sort(), [
    "code-review.json",
    "code-review.negatives.json",
    "code-review.positives.json",
  ]);
  const { cases, ...rest } = readBaseline(path.join(dir, "code-review.json"));
  assert.deepEqual(rest, { lane: "code-review", reps: 3 });
  assert.deepEqual(
    cases.map(({ id }) => id),
    ["b", "a", "c"],
  );
});

test("the summary of a run can be read as a baseline too", (t) => {
  const file = path.join(tempDir(t), "summary.json");
  fs.writeFileSync(file, JSON.stringify(SUMMARY));
  assert.deepEqual(readBaseline(file), SUMMARY);
});

test("a baseline without one of its case files is refused", (t) => {
  const dir = tempDir(t);
  writeBaseline(SUMMARY, dir);
  fs.rmSync(path.join(dir, "code-review.negatives.json"));
  assert.throws(() => readBaseline(path.join(dir, "code-review.json")), /negatives\.json/u);
});

test("the CLI refuses zero paths and refuses more than one summary path", (t) => {
  const dir = tempDir(t);
  const first = path.join(dir, "first.json");
  const second = path.join(dir, "second.json");
  fs.writeFileSync(first, JSON.stringify(SUMMARY));
  fs.writeFileSync(second, JSON.stringify(SUMMARY));

  const outDir = path.join(dir, "out");
  fs.mkdirSync(outDir);
  assert.throws(() => runBaselineCli([], outDir), /exactly one summary path, got 0/u);
  assert.throws(() => runBaselineCli([first, second], outDir), /exactly one summary path, got 2/u);
  assert.deepEqual(fs.readdirSync(outDir), []);

  runBaselineCli([first], outDir);
  assert.deepEqual(fs.readdirSync(outDir).sort(), [
    "code-review.json",
    "code-review.negatives.json",
    "code-review.positives.json",
  ]);

  for (const args of [[], [first, second]]) {
    const run = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8" });
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /exactly one summary path/u);
  }
});
