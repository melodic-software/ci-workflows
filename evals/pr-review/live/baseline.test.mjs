import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { readBaseline, writeBaseline } from "./baseline.mjs";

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
