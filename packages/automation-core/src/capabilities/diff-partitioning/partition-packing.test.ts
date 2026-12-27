import assert from "node:assert/strict";
import test from "node:test";

import {
  type ClassifiedDiffFile,
  type DiffFileInput,
  partitionPrDiff,
  splitPatchIntoLineBoundedChunks,
  takeCompletePartitions,
} from "./index.ts";

function patchOf(name: string, hunkCount: number, lineBytes: number): string {
  const hunks = Array.from(
    { length: hunkCount },
    (_, i) => `@@ -${i * 10 + 1} +${i * 10 + 1} @@\n+${"x".repeat(lineBytes)}\n`,
  );
  return `diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n${hunks.join("")}`;
}

function reviewableFile(filename: string, patchText: string) {
  return {
    filename,
    status: "M",
    category: "reviewable",
    riskTier: "B",
    directoryGroup: "lib",
    additions: 1,
    deletions: 1,
    patchText,
  } as ClassifiedDiffFile;
}

test("splitPatchIntoLineBoundedChunks fills each piece to the exact byte limit", () => {
  const patch = patchOf("a", 6, 20);
  const header = "diff --git a/a b/a\n--- a/a\n+++ b/a\n";
  const twoHunks = `${header}@@ -1 +1 @@\n+${"x".repeat(20)}\n@@ -11 +11 @@\n+${"x".repeat(20)}\n`;
  const ranges = (maxBytes: number) =>
    splitPatchIntoLineBoundedChunks(patch, maxBytes).map((c) => [c.lineStart, c.lineEnd]);
  assert.deepEqual(ranges(twoHunks.length + 2), [
    [1, 11],
    [21, 31],
    [41, 51],
  ]);
  assert.equal(splitPatchIntoLineBoundedChunks(patch, twoHunks.length)[0]?.text, twoHunks);
  assert.deepEqual(ranges(twoHunks.length - 1)[0], [1, 1]);
});

test("takeCompletePartitions moves files cut by the slot limit or without a patch to overflow", () => {
  const files = [
    reviewableFile("lib/a.ts", patchOf("lib/a.ts", 1, 100)),
    reviewableFile("lib/b.ts", patchOf("lib/b.ts", 5, 60_000)),
    reviewableFile("lib/c.ts", ""),
  ];
  const cut = takeCompletePartitions(files, 1);
  assert.deepEqual(
    cut.kept.map((p) => [...p.files]),
    [["lib/a.ts"]],
  );
  assert.deepEqual(
    cut.overflow.map((f) => f.filename),
    ["lib/b.ts", "lib/c.ts"],
  );
  assert.equal(takeCompletePartitions(files, 0).kept.length, 0);
  assert.deepEqual(
    takeCompletePartitions(files, 9).overflow.map((f) => f.filename),
    ["lib/c.ts"],
  );
});

test("only Tier 2 manifests carry line ranges", () => {
  const manifestKeys = (fileCount: number) => {
    const files: DiffFileInput[] = Array.from({ length: fileCount }, (_, i) => ({
      filename: `lib/f${i}.ts`,
      additions: i + 1,
      deletions: 0,
    }));
    const plan = partitionPrDiff({
      files,
      patchesByPath: new Map(files.map((f) => [f.filename, patchOf(f.filename, 1, 10)])),
    });
    const { manifest } = plan.partitions[0] ?? assert.fail("no partition");
    return [plan.tier, manifest.diff_file, Object.keys(manifest.files[0] ?? {})];
  };
  const shared = ["filename", "status", "risk_tier", "part"];
  assert.deepEqual(manifestKeys(31), [
    2,
    "partition-01.diff",
    [...shared, "line_start", "line_end"],
  ]);
  assert.deepEqual(manifestKeys(301), [3, "partition-01.diff", shared]);
});

test("partitionPrDiff keeps full Tier 2 coverage and honors custom maxPartitions cap on Tier 3 diffs", () => {
  const tier2Files: DiffFileInput[] = Array.from({ length: 40 }, (_, i) => ({
    filename: `pkg-${i}/file-${i}.ts`,
    additions: 200,
    deletions: 10,
  }));
  const tier2Patches = new Map(tier2Files.map((f) => [f.filename, patchOf(f.filename, 5, 6_000)]));
  const tier2Plan = partitionPrDiff({
    files: tier2Files,
    patchesByPath: tier2Patches,
    maxPartitions: 4,
  });
  assert.equal(tier2Plan.tier, 2);
  assert.ok(tier2Plan.partitions.length > 4, "Tier 2 keeps full coverage past Tier 3 cap");
  assert.equal(tier2Plan.unseenFiles.length, 0);

  const tier3Files: DiffFileInput[] = Array.from({ length: 305 }, (_, i) => ({
    filename: `pkg-${i}/file-${i}.ts`,
    additions: 100,
    deletions: 5,
  }));
  const tier3Patches = new Map(tier3Files.map((f) => [f.filename, patchOf(f.filename, 6, 8_000)]));
  const uncapped = partitionPrDiff({ files: tier3Files, patchesByPath: tier3Patches });
  assert.ok(uncapped.partitions.length > 4, "Tier 3 fixture should exceed 4 partitions by default");
  const capped = partitionPrDiff({
    files: tier3Files,
    patchesByPath: tier3Patches,
    maxPartitions: 4,
  });
  assert.equal(capped.tier, 3);
  assert.equal(capped.partitions.length, 4);
  assert.ok(capped.unseenFiles.length > 0, "excess partitions move to unseenFiles");
});
