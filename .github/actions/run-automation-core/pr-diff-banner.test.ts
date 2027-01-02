import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { compareCodeUnits } from "#automation-core/types";

import gitFixtures from "../../scripts/git-fixtures.cjs";
import { executeCommandAsync } from "./cli.ts";
import { buildVerifiedBannerCopyMap } from "./commands/pr-diff-banner.ts";
import "#scripts/use-text-rules-fixture.cjs";

Object.assign(process.env, gitFixtures.NO_GIT_CONFIG);

function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
}

function writeRepoFile(repoDir: string, relPath: string, content: string | Buffer): void {
  const abs = path.join(repoDir, relPath);
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, content);
}

test("partition-pr-diff verifies full git blobs outside generated banners and keeps off-hunk diverged or unrelated files reviewable", async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "pr-diff-banner-"));
  const repoDir = path.join(tmpDir, "repo");
  const outDir = path.join(tmpDir, "out");
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });

  try {
    git(repoDir, ["init", "-q", "-b", "main"]);

    const fillerLines = Array.from({ length: 20 }, (_, i) => `const line${i} = ${i};`).join("\n");
    const canonJsOld = `export const header = "ok";\n${fillerLines}\nexport const v = 1;\n`;
    const canonJsNew = `export const header = "ok";\n${fillerLines}\nexport const v = 2;\n`;
    const jsBanner = [
      "// GENERATED from lib/prerequisites.mjs by scripts/sync-shared-copies.sh. Do not edit this copy:",
      "// edit the canonical source, then rerun the script.",
    ].join("\n");

    const canonPyOld = `#!/usr/bin/env python3\n${fillerLines.replaceAll("const ", "")}\nVAL = 1\n`;
    const canonPyNew = `#!/usr/bin/env python3\n${fillerLines.replaceAll("const ", "")}\nVAL = 2\n`;
    const pyBanner = [
      "# GENERATED from lib/pydeps.py by scripts/sync-shared-copies.sh. Do not edit this copy:",
      "# edit the canonical source, then rerun the script.",
    ].join("\n");

    const commitTree = (message: string, js: string, py: string): string => {
      writeRepoFile(repoDir, "lib/prerequisites.mjs", js);
      writeRepoFile(repoDir, "plugins/p0/lib/prerequisites.mjs", `${jsBanner}\n${js}`);
      writeRepoFile(repoDir, "plugins/p1/lib/prerequisites.mjs", `${jsBanner}\n${js}`);
      writeRepoFile(
        repoDir,
        "plugins/sneaky/lib/prerequisites.mjs",
        `${jsBanner}\n${js.replace('header = "ok"', 'header = "tampered"')}`,
      );
      writeRepoFile(
        repoDir,
        "plugins/unrelated/foo/prerequisites.mjs",
        `// unrelated comment 1\n// unrelated comment 2\n${js}`,
      );
      writeRepoFile(repoDir, "lib/pydeps.py", py);
      writeRepoFile(
        repoDir,
        "plugins/animation/scripts/pydeps.py",
        `#!/usr/bin/env python3\n${pyBanner}\n${py.slice("#!/usr/bin/env python3\n".length)}`,
      );

      const legacyCopy = `# GENERATED from lib/legacy.sh by sync.sh.\n# \u00e8\n${py}`;
      writeRepoFile(repoDir, "lib/legacy.sh", Buffer.from(`# \u00e9\n${py}`, "latin1"));
      writeRepoFile(repoDir, "plugins/legacy/lib/legacy.sh", Buffer.from(legacyCopy, "latin1"));

      git(repoDir, ["add", "."]);
      git(repoDir, ["commit", "-q", "-m", message]);
      return git(repoDir, ["rev-parse", "HEAD"]).trim();
    };
    const baseSha = commitTree("base", canonJsOld, canonPyOld);
    const headSha = commitTree("head", canonJsNew, canonPyNew);

    const rawFile = path.join(outDir, "raw.tsv");
    const numstatFile = path.join(outDir, "numstat.tsv");
    const patchFile = path.join(outDir, "pr.patch");
    const ctxDir = path.join(outDir, "ctx");

    writeFileSync(
      rawFile,
      git(repoDir, [
        "diff",
        "--raw",
        "--no-abbrev",
        "-z",
        "--find-renames",
        "--find-copies-harder",
        baseSha,
        headSha,
      ]),
      "utf8",
    );
    writeFileSync(
      numstatFile,
      git(repoDir, [
        "diff",
        "--numstat",
        "-z",
        "--find-renames",
        "--find-copies-harder",
        baseSha,
        headSha,
      ]),
      "utf8",
    );
    writeFileSync(
      patchFile,
      git(repoDir, [
        "diff",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--no-renames",
        "--unified=3",
        baseSha,
        headSha,
      ]),
      "utf8",
    );

    const res = await executeCommandAsync({
      command: "partition-pr-diff",
      workspaceDir: repoDir,
      payload: {
        rawFile,
        numstatFile,
        patchFile,
        contextOutDir: ctxDir,
        prNumber: 999,
        headSha,
        baseRef: "main",
        mergeBase: baseSha,
        requireFullPatches: true,
      },
    });

    const summary = JSON.parse(res.outputs["result-json"] ?? "{}") as {
      totalFiles: number;
      reviewableFiles: number;
    };
    assert.equal(summary.totalFiles, 9);
    assert.equal(summary.reviewableFiles, 6);

    const manifest = JSON.parse(readFileSync(path.join(ctxDir, "manifest.json"), "utf8")) as {
      required_files_reviewed: string[];
      deduped_summary: { copies_unchanged: Array<{ filename: string; old_filename: string }> };
    };

    assert.deepEqual([...manifest.required_files_reviewed].sort(compareCodeUnits), [
      "lib/legacy.sh",
      "lib/prerequisites.mjs",
      "lib/pydeps.py",
      "plugins/legacy/lib/legacy.sh",
      "plugins/sneaky/lib/prerequisites.mjs",
      "plugins/unrelated/foo/prerequisites.mjs",
    ]);

    const dedupedByFile = Object.fromEntries(
      manifest.deduped_summary.copies_unchanged.map((c) => [c.filename, c.old_filename]),
    );
    assert.deepEqual(dedupedByFile, {
      "plugins/animation/scripts/pydeps.py": "lib/pydeps.py",
      "plugins/p0/lib/prerequisites.mjs": "lib/prerequisites.mjs",
      "plugins/p1/lib/prerequisites.mjs": "lib/prerequisites.mjs",
    });
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("a copy counts only when its canonical file has the same change and patch", (t) => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), "banner-map-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  git(cwd, ["init", "-q"]);
  const blob = (content: string) => {
    writeRepoFile(cwd, "blob", content);
    return git(cwd, ["hash-object", "-w", "blob"]).trim();
  };
  const banner = "// GENERATED from lib/a.js by build\n";
  const none = "0".repeat(40);
  const [before, after, copyBefore, copyAfter] = [
    blob("a\n1\n"),
    blob("a\n2\n"),
    blob(`${banner}a\n1\n`),
    blob(`${banner}a\n2\n`),
  ];
  const change = (filename: string, oldBlob: string, newBlob: string, additions = 1) => ({
    filename,
    oldFilename: null,
    status: "modified" as const,
    oldMode: "100644",
    newMode: "100644",
    additions,
    deletions: 1,
    changes: additions + 1,
    isBinary: false,
    isSubmodule: false,
    oldBlob,
    newBlob,
  });
  const canonical = change("lib/a.js", before, after);
  const other = change("lib/other.js", before, after, 2);
  const copy = "plugins/p/a.js";
  const isVerified = (files: ReturnType<typeof change>[], withoutPatch?: string) =>
    buildVerifiedBannerCopyMap({
      files,
      patchesByPath: new Map(
        files.map(({ filename }) => [filename, filename === withoutPatch ? "" : "@@"]),
      ),
      cwd,
    }).get(copy) === "lib/a.js";

  assert.equal(isVerified([canonical, change(copy, copyBefore, copyAfter)]), true);
  assert.equal(
    isVerified([change("lib/a.js", before, none), change(copy, copyBefore, none)]),
    true,
    "both deleted",
  );
  for (const [name, files, withoutPatch] of [
    ["another size", [canonical, change(copy, copyBefore, copyAfter, 2)]],
    ["the size of another file", [canonical, other, change(copy, copyBefore, copyAfter, 2)]],
    ["no canonical file", [change(copy, copyBefore, copyAfter)]],
    ["no canonical patch", [canonical, change(copy, copyBefore, copyAfter)], "lib/a.js"],
    ["no copy patch", [canonical, change(copy, copyBefore, copyAfter)], copy],
    ["only the copy added", [canonical, change(copy, none, copyAfter)]],
    ["only the copy deleted", [canonical, change(copy, copyBefore, none)]],
    ["neither side", [canonical, change(copy, none, none)]],
    ["an unknown blob", [canonical, change(copy, "d".repeat(40), copyAfter)]],
  ] as const) {
    assert.equal(isVerified([...files], withoutPatch), false, name);
  }
});
