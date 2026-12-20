import assert from "node:assert/strict";
import test from "node:test";

import {
  classifyDiffFile,
  combineDiffNumstat,
  MAX_PARTITIONS,
  PARTITION_MAX_BYTES,
  parseGitDiffNumstat,
  parseGitDiffRaw,
  partitionPrDiff,
  splitPatchIntoLineBoundedChunks,
  splitUnifiedDiffByFile,
} from "./index.ts";

test("parseGitDiffRaw, parseGitDiffNumstat, and combineDiffNumstat handle renames and binaries", () => {
  const raw = [
    ":100644 100644 aaaa bbbb R100",
    "old.ts",
    "new.ts",
    ":100644 100644 cccc dddd M",
    "assets/logo.png",
    "",
  ].join("\0");
  const numstat = [
    "0\t0\t",
    "old.ts",
    "new.ts",
    "-\t-\tassets/logo.png",
    "",
  ].join("\0");

  const combined = combineDiffNumstat(
    parseGitDiffRaw(raw),
    parseGitDiffNumstat(numstat),
  );
  assert.equal(combined.length, 2);
  const first = combined[0];
  const second = combined[1];
  assert.ok(first);
  assert.ok(second);
  assert.equal(classifyDiffFile(first).category, "pure_rename");
  assert.equal(classifyDiffFile(second).category, "binary");
});

test("splitPatchIntoLineBoundedChunks enforces byte bounds across large hunks", () => {
  const header =
    "diff --git a/src/big.ts b/src/big.ts\n--- a/src/big.ts\n+++ b/src/big.ts\n";
  const bodyLines = Array.from(
    { length: 120 },
    (_, i) => `+const v${i} = "${"x".repeat(40)}";`,
  ).join("\n");
  const patch = `${header}@@ -1,1 +1,120 @@\n${bodyLines}\n`;
  const chunks = splitPatchIntoLineBoundedChunks(patch, 2048);
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) {
    assert.ok(Buffer.byteLength(chunk.text, "utf8") <= 2048);
  }
});

test("partitionPrDiff assigns Tier 1 full, Tier 2 partitioned, and Tier 3 risk-prioritized", () => {
  const tier1 = partitionPrDiff({
    files: [{ filename: "src/app.ts", additions: 3, deletions: 1 }],
    patchesByPath: {
      "src/app.ts":
        "diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-a\n+b\n",
    },
  });
  assert.equal(tier1.tier, 1);
  assert.equal(tier1.coverageMode, "full");
  assert.equal(tier1.partitions[0]?.partitionId, "partition-01");
  assert.equal(tier1.partitions[0]?.manifest.partition_id, "partition-01");

  const files35 = Array.from({ length: 35 }, (_, i) => ({
    filename: `src/mod${i}.ts`,
    additions: 1,
    deletions: 0,
  }));
  const patches35 = Object.fromEntries(
    files35.map((f) => [
      f.filename,
      `diff --git a/${f.filename} b/${f.filename}\n--- a/${f.filename}\n+++ b/${f.filename}\n@@ -1 +1 @@\n+x\n`,
    ]),
  );
  const tier2 = partitionPrDiff({ files: files35, patchesByPath: patches35 });
  assert.equal(tier2.tier, 2);
  assert.equal(tier2.coverageMode, "partitioned");
  assert.equal(tier2.summary.coverageMode, "partitioned");
  assert.ok(tier2.partitions.every((p) => p.byteLength <= PARTITION_MAX_BYTES));
  assert.match(tier2.partitions[0]?.diffFile ?? "", /^partition-\d{2}\.diff$/u);

  const files320 = Array.from({ length: 320 }, (_, i) => ({
    filename: i < 5 ? `.github/workflows/w${i}.yml` : `docs/doc${i}.md`,
    additions: 2,
    deletions: 0,
  }));
  const patches320 = Object.fromEntries(
    files320.map((f) => [
      f.filename,
      `diff --git a/${f.filename} b/${f.filename}\n--- a/${f.filename}\n+++ b/${f.filename}\n@@ -1 +1 @@\n+x\n`,
    ]),
  );
  const tier3 = partitionPrDiff({ files: files320, patchesByPath: patches320 });
  assert.equal(tier3.tier, 3);
  assert.equal(tier3.coverageMode, "risk-prioritized");
  assert.ok(tier3.partitions.length <= MAX_PARTITIONS);

  const byFile = splitUnifiedDiffByFile(patches35["src/mod0.ts"] ?? "");
  assert.equal(byFile.size, 1);
});

test("partitionPrDiff deduplicates byte-identical synced plugin copies while keeping diverged and orphan copies reviewable", () => {
  const canonicalHunk =
    "@@ -1,2 +1,2 @@\n-export const v = 1;\n+export const v = 2;\n";
  const divergedHunk =
    "@@ -1,2 +1,2 @@\n-export const v = 1;\n+export const v = 3;\n";
  const patchFor = (filePath: string, hunk: string) =>
    `diff --git a/${filePath} b/${filePath}\n--- a/${filePath}\n+++ b/${filePath}\n${hunk}`;

  const syncedPaths = Array.from(
    { length: 40 },
    (_, i) => `plugins/p${i}/lib/shared.mjs`,
  );
  const files = [
    { filename: "lib/shared.mjs", status: "M", additions: 1, deletions: 1 },
    ...syncedPaths.map((filename) => ({
      filename,
      status: "M",
      additions: 1,
      deletions: 1,
    })),
    {
      filename: "plugins/diverged/lib/shared.mjs",
      status: "M",
      additions: 1,
      deletions: 1,
    },
    {
      filename: "plugins/mode-changed/lib/shared.mjs",
      status: "M",
      oldMode: "100644",
      newMode: "100755",
      additions: 1,
      deletions: 1,
    },
    {
      filename: "plugins/orphan/lib/only-plugin.mjs",
      status: "M",
      additions: 1,
      deletions: 1,
    },
  ];
  const patchesByPath: Record<string, string> = {
    "lib/shared.mjs": patchFor("lib/shared.mjs", canonicalHunk),
    "plugins/diverged/lib/shared.mjs": patchFor(
      "plugins/diverged/lib/shared.mjs",
      divergedHunk,
    ),
    "plugins/mode-changed/lib/shared.mjs": patchFor(
      "plugins/mode-changed/lib/shared.mjs",
      canonicalHunk,
    ),
    "plugins/orphan/lib/only-plugin.mjs": patchFor(
      "plugins/orphan/lib/only-plugin.mjs",
      canonicalHunk,
    ),
  };
  for (const syncedPath of syncedPaths) {
    patchesByPath[syncedPath] = patchFor(syncedPath, canonicalHunk);
  }

  const result = partitionPrDiff({ files, patchesByPath });
  assert.equal(result.tier, 1);
  assert.equal(result.coverageMode, "full");
  assert.equal(result.summary.totalFiles, 44);
  assert.equal(result.summary.reviewableFiles, 4);
  assert.equal(result.dedupedSummary.copies_unchanged.length, 40);
  assert.equal(
    result.dedupedSummary.copies_unchanged[0]?.old_filename,
    "lib/shared.mjs",
  );
  const reviewed = result.partitions[0]?.manifest.required_files_reviewed ?? [];
  assert.deepEqual([...reviewed].sort(), [
    "lib/shared.mjs",
    "plugins/diverged/lib/shared.mjs",
    "plugins/mode-changed/lib/shared.mjs",
    "plugins/orphan/lib/only-plugin.mjs",
  ]);
});
