import assert from "node:assert/strict";
import { test } from "node:test";

import { reducePrPipelineVerdicts } from "../pr-pipeline/index.mjs";
import {
  classifyDiffFile,
  computeDynamicMaxTurns,
  MAX_SHARDS,
  mergeRawAndNumstat,
  parseGitDiffNumstat,
  parseGitDiffRaw,
  partitionPrDiff,
  SHARD_MAX_BYTES,
  SHARD_MAX_FILES,
  selectPathsForPatchFetch,
  splitPatchIntoLineBoundedChunks,
  splitUnifiedDiffByFile,
  TIER1_MAX_BYTES,
  utf8ByteLength,
} from "./index.mjs";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

/**
 * Generate a synthetic unified diff patch for a file.
 * @param {string} filename
 * @param {number} lineCount
 * @param {number} [lineWidth]
 */
function makePatch(filename, lineCount, lineWidth = 40) {
  const payload = "x".repeat(Math.max(1, lineWidth - 2));
  const lines = [
    `diff --git a/${filename} b/${filename}`,
    "index 1111111..2222222 100644",
    `--- a/${filename}`,
    `+++ b/${filename}`,
    `@@ -1,1 +1,${lineCount} @@`,
    "-old",
  ];
  for (let i = 0; i < lineCount; i += 1) {
    lines.push(`+${i}:${payload}`);
  }
  return `${lines.join("\n")}\n`;
}

test("parseGitDiffRaw and parseGitDiffNumstat handle normal, rename/copy NUL records, binary, and submodules", () => {
  const raw = [
    ":100644 100644 1111 2222 M\0src/app.mjs",
    ":100644 100644 1111 1111 R100\0old/name.mjs\0new/name.mjs",
    ":100644 100644 1111 1111 C100\0src/base.mjs\0src/copy.mjs",
    ":000000 160000 0000 3333 A\0vendor/sub",
    ":100644 100644 1111 4444 M\0assets/logo.png",
    "",
  ].join("\0");
  const numstat = [
    "12\t3\tsrc/app.mjs",
    "0\t0\t\0old/name.mjs\0new/name.mjs",
    "0\t0\t\0src/base.mjs\0src/copy.mjs",
    "1\t0\tvendor/sub",
    "-\t-\tassets/logo.png",
    "",
  ].join("\0");

  const parsedRaw = parseGitDiffRaw(raw);
  const parsedNum = parseGitDiffNumstat(numstat);
  assert.equal(parsedRaw.length, 5);
  assert.equal(parsedNum.length, 5);

  const merged = mergeRawAndNumstat(parsedRaw, parsedNum);
  assert.equal(merged.length, 5);
  const [m0, m1, m2, m3, m4] = merged;
  assert.ok(m0 && m1 && m2 && m3 && m4);
  assert.equal(classifyDiffFile(m0).category, "reviewable");
  assert.equal(classifyDiffFile(m1).category, "pure_rename");
  assert.equal(classifyDiffFile(m2).category, "copy_unchanged");
  assert.equal(classifyDiffFile(m3).category, "submodule");
  assert.equal(classifyDiffFile(m4).category, "binary");
});

test("splitUnifiedDiffByFile and splitPatchIntoLineBoundedChunks split giant hunks and ultra-long lines without unsplit fallback", () => {
  const p1 = makePatch("src/alpha.mjs", 5);
  const p2 = makePatch("src/beta.mjs", 5);
  const byFile = splitUnifiedDiffByFile(`${p1}${p2}`);
  assert.equal(byFile.size, 2);
  assert.ok(byFile.has("src/alpha.mjs"));
  assert.ok(byFile.has("src/beta.mjs"));

  const giantHunkPatch = makePatch("src/giant.mjs", 3500, 80);
  assert.ok(utf8ByteLength(giantHunkPatch) > TIER1_MAX_BYTES);
  const pieces = splitPatchIntoLineBoundedChunks(giantHunkPatch, 64 * 1024);
  assert.ok(pieces.length >= 4, `expected >=4 pieces, got ${pieces.length}`);
  for (const piece of pieces) {
    assert.ok(
      utf8ByteLength(piece.text) <= 64 * 1024,
      `piece ${piece.partIndex} exceeded 64KB (${utf8ByteLength(piece.text)})`,
    );
    assert.match(piece.text, /^diff --git a\/src\/giant\.mjs/u);
    assert.match(piece.text, /@@ -\d+,\d+ \+\d+,\d+ @@/u);
  }

  const hugeLinePatch = makePatch("src/min.js", 1, 220 * 1024);
  const bounded = splitPatchIntoLineBoundedChunks(hugeLinePatch, 64 * 1024);
  assert.equal(bounded.length, 1);
  const chunk0 = bounded[0];
  assert.ok(chunk0);
  assert.ok(utf8ByteLength(chunk0.text) <= 64 * 1024);
  assert.match(chunk0.text, /\[truncated line:/u);
});

test("splitUnifiedDiffByFile decodes spaces with trailing tabs and Git octal UTF-8 escapes", () => {
  const spacedAndEscaped = [
    "diff --git a/src/foo bar.js b/src/foo bar.js",
    "index 1111..2222 100644",
    "--- a/src/foo bar.js\t",
    "+++ b/src/foo bar.js\t",
    "@@ -1 +1 @@",
    "+const ok = 1;",
    'diff --git "a/docs/caf\\303\\251.js" "b/docs/caf\\303\\251.js"',
    "index 1111..2222 100644",
    '--- "a/docs/caf\\303\\251.js"',
    '+++ "b/docs/caf\\303\\251.js"',
    "@@ -1 +1 @@",
    "+const coffee = true;",
    "",
  ].join("\n");

  const parsed = splitUnifiedDiffByFile(spacedAndEscaped);
  assert.ok(parsed.has("src/foo bar.js"));
  assert.ok(parsed.has("docs/café.js"));
});

test("Tier 1 (<=150 KB and <=30 files) produces single pr.diff shard with dynamic maxTurns", () => {
  assert.equal(computeDynamicMaxTurns(0), 20);
  assert.equal(computeDynamicMaxTurns(1), 20);
  assert.equal(computeDynamicMaxTurns(20), 20);
  assert.equal(computeDynamicMaxTurns(21), 21);
  assert.equal(computeDynamicMaxTurns(30), 23);
  assert.equal(computeDynamicMaxTurns(80), 35);
  assert.equal(computeDynamicMaxTurns(200), 35);

  const files = [
    { filename: "src/a.mjs", status: "M", additions: 5, deletions: 2 },
    { filename: "src/a.mjs", status: "M", additions: 5, deletions: 2 },
    {
      filename: "old.mjs",
      oldFilename: "very-old.mjs",
      status: "R100",
      additions: 0,
      deletions: 0,
    },
    {
      filename: "package-lock.json",
      status: "M",
      additions: 500,
      deletions: 100,
    },
  ];
  const patches = new Map([["src/a.mjs", makePatch("src/a.mjs", 5)]]);
  const plan = partitionPrDiff({
    files,
    patchesByPath: patches,
    prNumber: 42,
    headSha: SHA_A,
    baseRef: "main",
    mergeBase: SHA_B,
  });

  assert.equal(plan.tier, 1);
  assert.equal(plan.coverageMode, "full");
  assert.equal(plan.shards.length, 1);
  const shard0 = plan.shards[0];
  assert.ok(shard0);
  assert.equal(shard0.diffFile, "pr.diff");
  assert.equal(shard0.maxTurns, 20);
  assert.deepEqual(shard0.requiredFilesReviewed, ["src/a.mjs"]);
  assert.equal(plan.dedupedSummary.pure_renames.length, 1);
  assert.equal(plan.dedupedSummary.generated_or_media.length, 1);
  assert.match(shard0.diffText, /diff --git a\/src\/a\.mjs/u);
});

test("Tier 2 (150 KB - 1.8 MB or 31 - 300 files) shards by directory with <=12 shards, <=150 KB, <=25 files each, splitting giant hunks", () => {
  const files = [];
  const patches = new Map();
  for (let i = 0; i < 45; i += 1) {
    const dir = i < 15 ? "src/api" : i < 30 ? "src/core" : "docs/guides";
    const filename = `${dir}/file-${String(i).padStart(2, "0")}.mjs`;
    files.push({ filename, status: "M", additions: 20, deletions: 5 });
    patches.set(filename, makePatch(filename, 40, 80));
  }
  const giantFile = "src/core/huge-generated-parser.mjs";
  files.push({
    filename: giantFile,
    status: "M",
    additions: 3000,
    deletions: 1,
  });
  patches.set(giantFile, makePatch(giantFile, 3000, 80));

  const plan = partitionPrDiff({
    files,
    patchesByPath: patches,
    prNumber: 99,
    headSha: SHA_A,
  });

  assert.equal(plan.tier, 2);
  assert.equal(plan.coverageMode, "sharded");
  assert.ok(plan.shards.length >= 2 && plan.shards.length <= MAX_SHARDS);
  for (const shard of plan.shards) {
    assert.ok(
      shard.byteLength <= SHARD_MAX_BYTES,
      `${shard.shardId} bytes=${shard.byteLength}`,
    );
    assert.ok(
      shard.fileCount <= SHARD_MAX_FILES,
      `${shard.shardId} files=${shard.fileCount}`,
    );
    assert.match(shard.diffFile, /^shard-\d{2}\.diff$/u);
  }
  const allRequired = new Set(
    plan.shards.flatMap((s) => s.requiredFilesReviewed),
  );
  assert.ok(allRequired.has(giantFile));
  assert.equal(allRequired.size, 46);
});

test("Tier 3 (>1.8 MB or >300 files) uses risk-prioritized map-reduce with 100% Tier A full diffs and <=12 shards", () => {
  const files = [
    {
      filename: ".github/workflows/deploy.yml",
      status: "M",
      additions: 30,
      deletions: 5,
    },
    {
      filename: "src/auth/oauth.mjs",
      status: "M",
      additions: 40,
      deletions: 10,
    },
  ];
  const patches = new Map([
    [
      ".github/workflows/deploy.yml",
      makePatch(".github/workflows/deploy.yml", 20, 60),
    ],
    ["src/auth/oauth.mjs", makePatch("src/auth/oauth.mjs", 25, 60)],
  ]);

  for (let i = 0; i < 340; i += 1) {
    const filename = `docs/bulk/page-${String(i).padStart(3, "0")}.md`;
    files.push({ filename, status: "M", additions: 50, deletions: 10 });
    patches.set(filename, makePatch(filename, 30, 80));
  }

  const selection = selectPathsForPatchFetch(files);
  assert.equal(selection.preclassifiedTier3, true);
  assert.ok(selection.pathsToFetch.includes(".github/workflows/deploy.yml"));
  assert.ok(selection.pathsToFetch.includes("src/auth/oauth.mjs"));

  const plan = partitionPrDiff({
    files,
    patchesByPath: patches,
    prNumber: 500,
    headSha: SHA_A,
  });

  assert.equal(plan.tier, 3);
  assert.equal(plan.coverageMode, "risk-prioritized");
  assert.ok(plan.shards.length <= MAX_SHARDS);

  const fullShards = plan.shards.filter((s) => s.shardMode === "full");
  const summaryShards = plan.shards.filter(
    (s) => s.shardMode === "stat-sampled",
  );
  assert.ok(fullShards.length >= 1);
  assert.ok(summaryShards.length >= 1);

  const fullReviewed = new Set(
    fullShards.flatMap((s) => s.requiredFilesReviewed),
  );
  assert.ok(fullReviewed.has(".github/workflows/deploy.yml"));
  assert.ok(fullReviewed.has("src/auth/oauth.mjs"));
  for (const shard of plan.shards) {
    assert.ok(
      shard.byteLength <= SHARD_MAX_BYTES,
      `${shard.shardId} exceeded 150 KB`,
    );
  }
});

test("reducePrPipelineVerdicts fails closed on credit-stop/missing shard, head_sha mismatch, or missing files_reviewed", () => {
  const shards = [
    { id: "01", shardId: "shard-01", requiredFilesReviewed: ["src/a.mjs"] },
    { id: "02", shardId: "shard-02", requiredFilesReviewed: ["src/b.mjs"] },
  ];

  const exhausted = reducePrPipelineVerdicts({
    headSha: SHA_A,
    ctxResult: "success",
    stage: "all",
    runCodeReview: true,
    runSecurityReview: true,
    runSpecVerify: false,
    specEnabled: true,
    specSkip: true,
    shards,
    expectedCoverageMode: "sharded",
    codeVerdictsByShard: {},
    securityVerdictsByShard: {},
  });
  assert.equal(exhausted.pipelineOutcome, "fail");
  assert.equal(exhausted.shouldSetFailed, true);
  assert.equal(exhausted.codeVerdict, "fail");
  assert.equal(exhausted.securityVerdict, "fail");

  const partialMissing = reducePrPipelineVerdicts({
    headSha: SHA_A,
    ctxResult: "success",
    stage: "all",
    runCodeReview: true,
    runSecurityReview: false,
    runSpecVerify: false,
    specEnabled: false,
    specSkip: true,
    shards,
    expectedCoverageMode: "sharded",
    codeVerdictsByShard: {
      "shard-01": {
        leg: "subscription",
        data: {
          verdict: "pass",
          head_sha: SHA_A,
          coverage_mode: "sharded",
          files_reviewed: ["./src/a.mjs"],
          summary: "ok",
          findings: [],
        },
      },
      "shard-02": {
        leg: "fallback",
        data: {
          verdict: "pass",
          head_sha: SHA_A,
          coverage_mode: "sharded",
          files_reviewed: [],
          summary: "forgot file",
          findings: [],
        },
      },
    },
  });
  assert.equal(partialMissing.pipelineOutcome, "fail");
  assert.equal(partialMissing.shouldSetFailed, true);
  assert.ok(
    partialMissing.failureReasons.some((r) =>
      r.includes("files_reviewed omitted"),
    ),
  );

  const validTier3 = reducePrPipelineVerdicts({
    headSha: SHA_A,
    ctxResult: "success",
    stage: "all",
    runCodeReview: true,
    runSecurityReview: true,
    runSpecVerify: false,
    specEnabled: true,
    specSkip: true,
    shards: [
      { id: "01", shardId: "shard-01", requiredFilesReviewed: ["src/a.mjs"] },
    ],
    expectedCoverageMode: "risk-prioritized",
    codeVerdictsByShard: {
      "shard-01": {
        leg: "subscription",
        data: {
          verdict: "pass",
          head_sha: SHA_A,
          coverage_mode: "risk-prioritized",
          files_reviewed: ["src/a.mjs"],
          summary: "clean",
          findings: [],
        },
      },
    },
    securityVerdictsByShard: {
      "shard-01": {
        leg: "api-key",
        data: {
          verdict: "pass",
          head_sha: SHA_A,
          coverage_mode: "risk-prioritized",
          files_reviewed: ["src/a.mjs"],
          summary: "clean",
          findings: [],
        },
      },
    },
  });
  assert.equal(validTier3.pipelineOutcome, "hold");
  assert.equal(validTier3.verifyHold, true);
  assert.equal(validTier3.shouldSetFailed, false);

  assert.throws(
    () =>
      partitionPrDiff({
        files: [
          {
            filename: "src/missing.mjs",
            status: "M",
            additions: 5,
            deletions: 1,
          },
        ],
        patchesByPath: new Map(),
        requireFullPatches: true,
      }),
    /missing unified diff patch/u,
  );
});

test("Tier 3 reserves shard 12 when Tier A alone overflows and never drops partially packed multi-chunk Tier B files", () => {
  const tierAOverflowFiles = [];
  const tierAOverflowPatches = new Map();
  for (let i = 0; i < 16; i += 1) {
    const filename = `.github/workflows/wf-${String(i).padStart(2, "0")}.yml`;
    tierAOverflowFiles.push({
      filename,
      status: "M",
      additions: 1500,
      deletions: 0,
    });
    tierAOverflowPatches.set(filename, makePatch(filename, 1400, 90));
  }
  const tierAPlan = partitionPrDiff({
    files: tierAOverflowFiles,
    patchesByPath: tierAOverflowPatches,
    prNumber: 700,
    headSha: SHA_A,
  });
  assert.equal(tierAPlan.tier, 3);
  assert.ok(
    tierAPlan.shards.length <= MAX_SHARDS,
    `got ${tierAPlan.shards.length}`,
  );
  assert.equal(
    tierAPlan.shards[tierAPlan.shards.length - 1]?.shardMode,
    "stat-sampled",
  );

  const files = [];
  const patches = new Map();
  for (let i = 0; i < 10; i += 1) {
    const filename = `.github/workflows/sec-${String(i).padStart(2, "0")}.yml`;
    files.push({ filename, status: "M", additions: 1500, deletions: 0 });
    patches.set(filename, makePatch(filename, 1450, 95));
  }
  const giantTierB = "src/core/split-across-cutoff.mjs";
  files.push({
    filename: giantTierB,
    status: "M",
    additions: 3000,
    deletions: 0,
  });
  patches.set(giantTierB, makePatch(giantTierB, 3000, 80));
  files.push({
    filename: "docs/note.md",
    status: "M",
    additions: 1500,
    deletions: 0,
  });
  patches.set("docs/note.md", makePatch("docs/note.md", 1500, 95));

  const mixedPlan = partitionPrDiff({
    files,
    patchesByPath: patches,
    prNumber: 701,
    headSha: SHA_A,
  });
  assert.equal(mixedPlan.tier, 3);
  assert.ok(mixedPlan.shards.length <= MAX_SHARDS);
  const summaryShard = mixedPlan.shards.find(
    (s) => s.shardMode === "stat-sampled",
  );
  assert.ok(summaryShard);
  assert.ok(
    summaryShard.manifest.files.some((f) => f.filename === giantTierB),
    "partially packed multi-chunk Tier B file must move completely into overflow summary",
  );

  const tierB320Files = [];
  const tierB320Patches = new Map();
  for (let i = 0; i < 320; i += 1) {
    const filename = `src/mod-${String(Math.floor(i / 25)).padStart(2, "0")}/f-${String(i).padStart(3, "0")}.mjs`;
    tierB320Files.push({ filename, status: "M", additions: 60, deletions: 0 });
    if (i < 300) {
      tierB320Patches.set(filename, makePatch(filename, 60, 80));
    }
  }
  const tierB320Plan = partitionPrDiff({
    files: tierB320Files,
    patchesByPath: tierB320Patches,
    prNumber: 702,
    headSha: SHA_A,
  });
  assert.equal(tierB320Plan.tier, 3);
  assert.ok(
    tierB320Plan.shards.length <= MAX_SHARDS,
    `expected <=${MAX_SHARDS} shards, got ${tierB320Plan.shards.length}`,
  );
  const summary320 = tierB320Plan.shards[tierB320Plan.shards.length - 1];
  assert.ok(summary320);
  assert.equal(summary320.shardMode, "stat-sampled");
});
