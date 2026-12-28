import assert from "node:assert/strict";
import test from "node:test";

import { modifiedFile, patchFor } from "./diff-partitioning.fixture.ts";
import {
  extractGeneratedBannerSource,
  partitionPrDiff,
  selectPathsForPatchFetch,
  verifyBannerOnlyCopyPair,
} from "./index.ts";

test("partitionPrDiff deduplicates identical hunk patches even without git blob OIDs and refuses 1-byte or status differences", () => {
  const hunk = "@@ -10,2 +10,2 @@\n-const x = 1;\n+const x = 2;\n";

  const copies = Array.from({ length: 39 }, (_, i) => `plugins/p${i}/lib/a.mjs`);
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
    "lib/a.mjs": patchFor("lib/a.mjs", hunk),
    ...Object.fromEntries(copies.map((p) => [p, patchFor(p, hunk)])),
    "plugins/one-byte-diff/lib/a.mjs": patchFor(
      "plugins/one-byte-diff/lib/a.mjs",
      "@@ -10,2 +10,2 @@\n-const x = 1;\n+const x = 3;\n",
    ),
    "plugins/added-not-modified/lib/a.mjs": patchFor("plugins/added-not-modified/lib/a.mjs", hunk),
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
  assert.deepEqual(
    [...reviewed].sort((a, b) => a.localeCompare(b)),
    ["lib/a.mjs", "plugins/added-not-modified/lib/a.mjs", "plugins/one-byte-diff/lib/a.mjs"],
  );
});

test("partitionPrDiff refuses unverified differing-blob copies and unrelated same-basename files", () => {
  const canonOld = "1010101010101010101010101010101010101010";
  const canonNew = "2020202020202020202020202020202020202020";
  const copyOld = "3030303030303030303030303030303030303030";
  const copyNew = "4040404040404040404040404040404040404040";

  const hunkAt = (start: number) =>
    `@@ -${start},2 +${start},2 @@\n-export const v = 1;\n+export const v = 2;\n`;

  const files = [
    modifiedFile("lib/helper.mjs", canonOld, canonNew),
    modifiedFile("plugins/unverified/lib/helper.mjs", copyOld, copyNew),
    modifiedFile("plugins/other/unrelated/helper.mjs", canonOld, canonNew),
  ];
  const patchesByPath = {
    "lib/helper.mjs": patchFor("lib/helper.mjs", hunkAt(10)),
    "plugins/unverified/lib/helper.mjs": patchFor("plugins/unverified/lib/helper.mjs", hunkAt(12)),
    "plugins/other/unrelated/helper.mjs": patchFor(
      "plugins/other/unrelated/helper.mjs",
      hunkAt(10),
    ),
  };

  const result = partitionPrDiff({
    files,
    patchesByPath,
    requireFullPatches: true,
  });
  assert.equal(result.summary.reviewableFiles, 3);
  assert.equal(result.dedupedSummary.copies_unchanged.length, 0);
  const reviewed = result.partitions[0]?.manifest.required_files_reviewed ?? [];
  assert.deepEqual(
    [...reviewed].sort((a, b) => a.localeCompare(b)),
    ["lib/helper.mjs", "plugins/other/unrelated/helper.mjs", "plugins/unverified/lib/helper.mjs"],
  );
});

test("verifyBannerOnlyCopyPair validates full-file banner equivalence and rejects off-hunk divergence", () => {
  const canonicalOld = "#!/usr/bin/env bash\nset -euo pipefail\necho old\n";
  const canonicalNew = "#!/usr/bin/env bash\nset -euo pipefail\necho new\n";
  const banner = [
    "# GENERATED from lib/run.sh by scripts/sync-shared-copies.sh. Do not edit this copy:",
    "# edit the canonical source, then rerun the script.",
  ].join("\n");
  const copyOld = `#!/usr/bin/env bash\n${banner}\nset -euo pipefail\necho old\n`;
  const copyNew = `#!/usr/bin/env bash\n${banner}\nset -euo pipefail\necho new\n`;

  assert.equal(extractGeneratedBannerSource(copyNew), "lib/run.sh");
  const pair = {
    canonicalPath: "lib/run.sh",
    copyPath: "plugins/alpha/scripts/run.sh",
    canonicalOldText: canonicalOld,
    canonicalNewText: canonicalNew,
    copyOldText: copyOld,
    copyNewText: copyNew,
  };
  assert.equal(verifyBannerOnlyCopyPair(pair), true);
  assert.equal(
    verifyBannerOnlyCopyPair({
      ...pair,
      copyOldText: copyOld.replace("pipefail", "pipefail # diverged"),
      copyNewText: copyNew.replace("pipefail", "pipefail # diverged"),
    }),
    false,
  );
  assert.equal(verifyBannerOnlyCopyPair({ ...pair, canonicalPath: "lib/other.sh" }), false);

  const mdCanonical = "---\nname: guide\n---\n# Guide\nBody\n";
  const mdCopy =
    "---\nname: guide\n---\n\n<!-- GENERATED from docs/guide.md by scripts/sync-shared-copies.sh. Do not edit this copy:\nedit the canonical source, then rerun the script. -->\n# Guide\nBody\n";
  assert.equal(extractGeneratedBannerSource(mdCopy), "docs/guide.md");
  assert.equal(
    verifyBannerOnlyCopyPair({
      canonicalPath: "docs/guide.md",
      copyPath: "plugins/alpha/docs/guide.md",
      canonicalOldText: mdCanonical,
      canonicalNewText: mdCanonical,
      copyOldText: mdCopy,
      copyNewText: mdCopy,
    }),
    true,
  );
});

test("partitionPrDiff preserves Tier 3 coverage when post-fetch deduplication drops a 321-file Tier B PR below 301", () => {
  const makeOid = (n: number, suffix: string) =>
    `${n.toString(16).padStart(8, "0")}${suffix.repeat(32)}`;
  const hunkAt = (start: number) => `@@ -${start},2 +${start},2 @@\n-const a = 1;\n+const a = 2;\n`;

  const files: ReturnType<typeof modifiedFile>[] = [];
  const verifiedCopyMap: Record<string, string> = {};

  for (let i = 0; i < 40; i += 1) {
    const canon = `lib/shared-${String(i).padStart(2, "0")}.mjs`;
    const copy = `plugins/p0/lib/shared-${String(i).padStart(2, "0")}.mjs`;
    files.push(
      modifiedFile(canon, makeOid(i + 1, "a"), makeOid(i + 1, "b")),
      modifiedFile(copy, makeOid(i + 1, "c"), makeOid(i + 1, "d")),
    );
    verifiedCopyMap[copy] = canon;
  }
  for (let i = 0; i < 241; i += 1) {
    files.push(
      modifiedFile(
        `src/mod-${String(i).padStart(3, "0")}.mjs`,
        makeOid(1000 + i, "e"),
        makeOid(1000 + i, "f"),
      ),
    );
  }

  const selection = selectPathsForPatchFetch(files);
  assert.equal(selection.preclassifiedTier3, true);
  assert.equal(selection.pathsToFetch.length, 300);

  const patchesByPath: Record<string, string> = {};
  for (const p of selection.pathsToFetch) {
    patchesByPath[p] = patchFor(p, hunkAt(p.startsWith("plugins/") ? 12 : 10));
  }

  const result = partitionPrDiff({
    files,
    patchesByPath,
    verifiedCopyMap,
    requireFullPatches: true,
  });
  assert.equal(result.summary.totalFiles, 321);
  assert.equal(result.summary.reviewableFiles, 281);
  assert.equal(result.dedupedSummary.copies_unchanged.length, 40);
  assert.equal(result.tier, 3);
  assert.equal(result.coverageMode, "risk-prioritized");

  const withMissingTierA = [
    ...files,
    modifiedFile(".github/workflows/ci.yml", makeOid(9999, "1"), makeOid(9999, "2")),
  ];
  assert.throws(
    () =>
      partitionPrDiff({
        files: withMissingTierA,
        patchesByPath,
        verifiedCopyMap,
        requireFullPatches: true,
      }),
    /missing unified diff patch for reviewable file '\.github\/workflows\/ci\.yml'/u,
  );
});

test("selectPathsForPatchFetch and partitionPrDiff collapse 400 identical Tier-C markdown link rewrites into Tier 1 with zero unseen files", () => {
  const makeOid = (n: number, suffix: string) =>
    `${n.toString(16).padStart(8, "0")}${suffix.repeat(32)}`;
  const files = Array.from({ length: 400 }, (_, i) =>
    modifiedFile(
      i < 200
        ? `docs/section-${i % 10}/page-${String(i).padStart(3, "0")}.md`
        : `plugins/p${i}/README.md`,
      makeOid(i + 1, "a"),
      makeOid(i + 1, "b"),
    ),
  );

  const selection = selectPathsForPatchFetch(files);
  assert.equal(selection.preclassifiedTier3, false);
  assert.equal(selection.pathsToFetch.length, 400);

  const patchesByPath = Object.fromEntries(
    files.map((f, i) => [
      f.filename,
      patchFor(
        f.filename,
        `@@ -${10 + i},3 +${10 + i},3 @@ ## Heading ${i}\n See [guide](docs/old-home.md).\n-Read docs/conventions/policy.md first.\n+Read config/policy.md first.\n`,
      ),
    ]),
  );

  const result = partitionPrDiff({
    files,
    patchesByPath,
    requireFullPatches: true,
  });
  assert.equal(result.tier, 1);
  assert.equal(result.coverageMode, "full");
  assert.equal(result.summary.totalFiles, 400);
  assert.equal(result.summary.reviewableFiles, 1);
  assert.equal(result.dedupedSummary.copies_unchanged.length, 399);
  assert.deepEqual(result.unseenFiles, []);
  const rep = result.partitions[0]?.manifest.required_files_reviewed[0];
  assert.equal(rep, "docs/section-0/page-000.md");
  assert.ok(result.dedupedSummary.copies_unchanged.every((c) => c.old_filename === rep));
});
