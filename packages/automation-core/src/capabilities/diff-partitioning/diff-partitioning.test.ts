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
  selectPathsForPatchFetch,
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

test("selectPathsForPatchFetch and partitionPrDiff deduplicate blob-identical synced copies before >300 cutoff while keeping diverged copies reviewable", () => {
  const oldOid = "1111111111111111111111111111111111111111";
  const newOid = "2222222222222222222222222222222222222222";
  const divergedOldOid = "3333333333333333333333333333333333333333";
  const divergedNewOid = "4444444444444444444444444444444444444444";
  const hunk = "@@ -1,2 +1,2 @@\n-export const v = 1;\n+export const v = 2;\n";
  const patchFor = (filePath: string) =>
    `diff --git a/${filePath} b/${filePath}\n--- a/${filePath}\n+++ b/${filePath}\n${hunk}`;

  const syncedPaths = Array.from(
    { length: 340 },
    (_, i) => `plugins/p${i}/lib/shared.mjs`,
  );
  const rawRecords = [
    `:100644 100644 ${oldOid} ${newOid} M\0lib/shared.mjs`,
    ...syncedPaths.map((p) => `:100644 100644 ${oldOid} ${newOid} M\0${p}`),
    `:100644 100644 ${divergedOldOid} ${divergedNewOid} M\0plugins/diverged-context/lib/shared.mjs`,
    `:100644 100755 ${oldOid} ${newOid} M\0plugins/mode-changed/lib/shared.mjs`,
    `:100644 100644 ${oldOid} ${newOid} M\0plugins/orphan/lib/only-plugin.mjs`,
    "",
  ].join("\0");
  const numstatRecords = [
    "1\t1\tlib/shared.mjs",
    ...syncedPaths.map((p) => `1\t1\t${p}`),
    "1\t1\tplugins/diverged-context/lib/shared.mjs",
    "1\t1\tplugins/mode-changed/lib/shared.mjs",
    "1\t1\tplugins/orphan/lib/only-plugin.mjs",
    "",
  ].join("\0");

  const combined = combineDiffNumstat(
    parseGitDiffRaw(rawRecords),
    parseGitDiffNumstat(numstatRecords),
  );
  const selection = selectPathsForPatchFetch(combined);
  assert.equal(selection.preclassifiedTier3, false);
  assert.deepEqual([...selection.pathsToFetch].sort(), [
    "lib/shared.mjs",
    "plugins/diverged-context/lib/shared.mjs",
    "plugins/mode-changed/lib/shared.mjs",
    "plugins/orphan/lib/only-plugin.mjs",
  ]);

  const patchesByPath = Object.fromEntries(
    selection.pathsToFetch.map((p) => [p, patchFor(p)]),
  );
  const result = partitionPrDiff({
    files: combined,
    patchesByPath,
    requireFullPatches: true,
  });
  assert.equal(result.tier, 1);
  assert.equal(result.coverageMode, "full");
  assert.equal(result.summary.totalFiles, 344);
  assert.equal(result.summary.reviewableFiles, 4);
  assert.equal(result.dedupedSummary.copies_unchanged.length, 340);
  assert.equal(
    result.dedupedSummary.copies_unchanged[0]?.old_filename,
    "lib/shared.mjs",
  );
  const reviewed = result.partitions[0]?.manifest.required_files_reviewed ?? [];
  assert.deepEqual([...reviewed].sort(), [
    "lib/shared.mjs",
    "plugins/diverged-context/lib/shared.mjs",
    "plugins/mode-changed/lib/shared.mjs",
    "plugins/orphan/lib/only-plugin.mjs",
  ]);
});

test("selectPathsForPatchFetch and partitionPrDiff collapse banner-shifted synced copies and identical added fragments down to one canonical diff while keeping 1-byte diverged copies reviewable", () => {
  const canonOld = "0fa36a901013a8f2f9e081b3efb6fac1574f2e88";
  const canonNew = "aafbff00ce643928401d030cb23d87ca36f9bf02";
  const copyOld = "988f3abeeb5119586fa8002c0987f126afb31e70";
  const copyNew = "4741cbd6bc6e497ab9f6256c04a30235eff7d8de";
  const fragNew = "3c465bafef29100f3e311e671ff5aeb750eb45d5";
  const zeroOid = "0000000000000000000000000000000000000000";
  const divergedOld = "5555555555555555555555555555555555555555";
  const divergedNew = "6666666666666666666666666666666666666666";

  const copyPaths = Array.from(
    { length: 83 },
    (_, i) =>
      `plugins/plugin-${String(i).padStart(2, "0")}/lib/prerequisites.mjs`,
  );
  const fragmentPaths = Array.from(
    { length: 83 },
    (_, i) =>
      `.changes/plugin-${String(i).padStart(2, "0")}/chore-sync-prereq.md`,
  );

  const rawRecords = [
    `:100755 100755 ${canonOld} ${canonNew} M\0lib/prerequisites.mjs`,
    ...copyPaths.map((p) => `:100755 100755 ${copyOld} ${copyNew} M\0${p}`),
    `:100755 100755 ${divergedOld} ${divergedNew} M\0plugins/diverged/lib/prerequisites.mjs`,
    ...fragmentPaths.map((p) => `:000000 100644 ${zeroOid} ${fragNew} A\0${p}`),
    "",
  ].join("\0");
  const numstatRecords = [
    "12\t4\tlib/prerequisites.mjs",
    ...copyPaths.map((p) => `12\t4\t${p}`),
    "12\t4\tplugins/diverged/lib/prerequisites.mjs",
    ...fragmentPaths.map((p) => `5\t0\t${p}`),
    "",
  ].join("\0");

  const combined = combineDiffNumstat(
    parseGitDiffRaw(rawRecords),
    parseGitDiffNumstat(numstatRecords),
  );
  const selection = selectPathsForPatchFetch(combined);
  assert.equal(selection.preclassifiedTier3, false);
  assert.deepEqual([...selection.pathsToFetch].sort(), [
    ".changes/plugin-00/chore-sync-prereq.md",
    "lib/prerequisites.mjs",
    "plugins/diverged/lib/prerequisites.mjs",
    "plugins/plugin-00/lib/prerequisites.mjs",
  ]);

  const sharedHunkBody = [
    " function run(file, args) {",
    "-  return oldRun(file, args);",
    "+  return hardenedRun(file, args);",
    " }",
  ].join("\n");
  const canonPatch = [
    "diff --git a/lib/prerequisites.mjs b/lib/prerequisites.mjs",
    `index ${canonOld.slice(0, 11)}..${canonNew.slice(0, 11)} 100755`,
    "--- a/lib/prerequisites.mjs",
    "+++ b/lib/prerequisites.mjs",
    "@@ -425,4 +425,4 @@ function findLocalBin() {",
    sharedHunkBody,
    "@@ -769,3 +769,3 @@ function firstNotice() {",
    "-  writeFileSync(marker, '1');",
    "+  writeFileSync(marker, '1', { flag: 'wx' });",
    " }",
    "",
  ].join("\n");
  const shiftedCopyPatch = [
    "diff --git a/plugins/plugin-00/lib/prerequisites.mjs b/plugins/plugin-00/lib/prerequisites.mjs",
    `index ${copyOld.slice(0, 11)}..${copyNew.slice(0, 11)} 100755`,
    "--- a/plugins/plugin-00/lib/prerequisites.mjs",
    "+++ b/plugins/plugin-00/lib/prerequisites.mjs",
    "@@ -427,4 +427,4 @@ function findLocalBin() {",
    sharedHunkBody,
    "@@ -771,3 +771,3 @@ function firstNotice() {",
    "-  writeFileSync(marker, '1');",
    "+  writeFileSync(marker, '1', { flag: 'wx' });",
    " }",
    "",
  ].join("\n");
  const divergedPatch = [
    "diff --git a/plugins/diverged/lib/prerequisites.mjs b/plugins/diverged/lib/prerequisites.mjs",
    `index ${divergedOld.slice(0, 11)}..${divergedNew.slice(0, 11)} 100755`,
    "--- a/plugins/diverged/lib/prerequisites.mjs",
    "+++ b/plugins/diverged/lib/prerequisites.mjs",
    "@@ -427,4 +427,4 @@ function findLocalBin() {",
    sharedHunkBody,
    "@@ -771,3 +771,3 @@ function firstNotice() {",
    "-  writeFileSync(marker, '1');",
    "+  writeFileSync(marker, '2', { flag: 'wx' });",
    " }",
    "",
  ].join("\n");
  const fragPatch = [
    "diff --git a/.changes/plugin-00/chore-sync-prereq.md b/.changes/plugin-00/chore-sync-prereq.md",
    "new file mode 100644",
    `index 0000000..${fragNew.slice(0, 11)}`,
    "--- /dev/null",
    "+++ b/.changes/plugin-00/chore-sync-prereq.md",
    "@@ -0,0 +1,5 @@",
    "+---",
    "+bump: patch",
    "+---",
    "+",
    "+- Synced lib/prerequisites.mjs.",
    "",
  ].join("\n");

  const result = partitionPrDiff({
    files: combined,
    patchesByPath: {
      "lib/prerequisites.mjs": canonPatch,
      "plugins/plugin-00/lib/prerequisites.mjs": shiftedCopyPatch,
      "plugins/diverged/lib/prerequisites.mjs": divergedPatch,
      ".changes/plugin-00/chore-sync-prereq.md": fragPatch,
    },
    requireFullPatches: true,
  });

  assert.equal(result.tier, 1);
  assert.equal(result.coverageMode, "full");
  assert.equal(result.summary.totalFiles, 168);
  assert.equal(result.summary.reviewableFiles, 3);
  assert.equal(result.dedupedSummary.copies_unchanged.length, 165);
  const reviewed = result.partitions[0]?.manifest.required_files_reviewed ?? [];
  assert.deepEqual([...reviewed].sort(), [
    ".changes/plugin-00/chore-sync-prereq.md",
    "lib/prerequisites.mjs",
    "plugins/diverged/lib/prerequisites.mjs",
  ]);
  const copyEntries = result.dedupedSummary.copies_unchanged.filter((c) =>
    c.filename.endsWith("/lib/prerequisites.mjs"),
  );
  assert.equal(copyEntries.length, 83);
  assert.ok(
    copyEntries.every((c) => c.old_filename === "lib/prerequisites.mjs"),
    "all 83 synced plugin copies should point to canonical lib/prerequisites.mjs",
  );
  const fragEntries = result.dedupedSummary.copies_unchanged.filter((c) =>
    c.filename.startsWith(".changes/"),
  );
  assert.equal(fragEntries.length, 82);
  assert.ok(
    fragEntries.every(
      (c) => c.old_filename === ".changes/plugin-00/chore-sync-prereq.md",
    ),
  );
});

test("partitionPrDiff deduplicates identical hunk patches even without git blob OIDs and refuses 1-byte or status differences", () => {
  const hunk = "@@ -10,2 +10,2 @@\n-const x = 1;\n+const x = 2;\n";
  const makePatch = (p: string, body = hunk) =>
    `diff --git a/${p} b/${p}\n--- a/${p}\n+++ b/${p}\n${body}`;

  const copies = Array.from(
    { length: 39 },
    (_, i) => `plugins/p${i}/lib/a.mjs`,
  );
  const files = [
    { filename: "lib/a.mjs", status: "M", additions: 1, deletions: 1 },
    ...copies.map((filename) => ({
      filename,
      status: "M",
      additions: 1,
      deletions: 1,
    })),
    {
      filename: "plugins/one-byte-diff/lib/a.mjs",
      status: "M",
      additions: 1,
      deletions: 1,
    },
    {
      filename: "plugins/added-not-modified/lib/a.mjs",
      status: "A",
      additions: 1,
      deletions: 1,
    },
  ];
  const patchesByPath: Record<string, string> = {
    "lib/a.mjs": makePatch("lib/a.mjs"),
    ...Object.fromEntries(copies.map((p) => [p, makePatch(p)])),
    "plugins/one-byte-diff/lib/a.mjs": makePatch(
      "plugins/one-byte-diff/lib/a.mjs",
      "@@ -10,2 +10,2 @@\n-const x = 1;\n+const x = 3;\n",
    ),
    "plugins/added-not-modified/lib/a.mjs": makePatch(
      "plugins/added-not-modified/lib/a.mjs",
    ),
  };

  const result = partitionPrDiff({
    files,
    patchesByPath,
    requireFullPatches: true,
  });
  assert.equal(result.tier, 1);
  assert.equal(result.coverageMode, "full");
  assert.equal(result.summary.totalFiles, 42);
  assert.equal(result.summary.reviewableFiles, 3);
  assert.equal(result.dedupedSummary.copies_unchanged.length, 39);
  const reviewed = result.partitions[0]?.manifest.required_files_reviewed ?? [];
  assert.deepEqual([...reviewed].sort(), [
    "lib/a.mjs",
    "plugins/added-not-modified/lib/a.mjs",
    "plugins/one-byte-diff/lib/a.mjs",
  ]);
});
