import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { executeCommandAsync } from "./cli.ts";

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

function writeRepoFile(
  repoDir: string,
  relPath: string,
  content: string,
): void {
  const abs = path.join(repoDir, relPath);
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, content, "utf8");
}

test("partition-pr-diff verifies full git blobs outside generated banners and keeps off-hunk diverged or unrelated files reviewable", async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "pr-diff-banner-"));
  const repoDir = path.join(tmpDir, "repo");
  const outDir = path.join(tmpDir, "out");
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });

  try {
    git(repoDir, ["init", "-q", "-b", "main"]);

    const fillerLines = Array.from(
      { length: 20 },
      (_, i) => `const line${i} = ${i};`,
    ).join("\n");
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

    writeRepoFile(repoDir, "lib/prerequisites.mjs", canonJsOld);
    writeRepoFile(
      repoDir,
      "plugins/p0/lib/prerequisites.mjs",
      `${jsBanner}\n${canonJsOld}`,
    );
    writeRepoFile(
      repoDir,
      "plugins/p1/lib/prerequisites.mjs",
      `${jsBanner}\n${canonJsOld}`,
    );
    writeRepoFile(
      repoDir,
      "plugins/sneaky/lib/prerequisites.mjs",
      `${jsBanner}\n${canonJsOld.replace('header = "ok"', 'header = "tampered"')}`,
    );
    writeRepoFile(
      repoDir,
      "plugins/unrelated/foo/prerequisites.mjs",
      `// unrelated comment 1\n// unrelated comment 2\n${canonJsOld}`,
    );
    writeRepoFile(repoDir, "lib/pydeps.py", canonPyOld);
    writeRepoFile(
      repoDir,
      "plugins/animation/scripts/pydeps.py",
      `#!/usr/bin/env python3\n${pyBanner}\n${canonPyOld.slice("#!/usr/bin/env python3\n".length)}`,
    );

    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-q", "-m", "base"]);
    const baseSha = git(repoDir, ["rev-parse", "HEAD"]).trim();

    writeRepoFile(repoDir, "lib/prerequisites.mjs", canonJsNew);
    writeRepoFile(
      repoDir,
      "plugins/p0/lib/prerequisites.mjs",
      `${jsBanner}\n${canonJsNew}`,
    );
    writeRepoFile(
      repoDir,
      "plugins/p1/lib/prerequisites.mjs",
      `${jsBanner}\n${canonJsNew}`,
    );
    writeRepoFile(
      repoDir,
      "plugins/sneaky/lib/prerequisites.mjs",
      `${jsBanner}\n${canonJsNew.replace('header = "ok"', 'header = "tampered"')}`,
    );
    writeRepoFile(
      repoDir,
      "plugins/unrelated/foo/prerequisites.mjs",
      `// unrelated comment 1\n// unrelated comment 2\n${canonJsNew}`,
    );
    writeRepoFile(repoDir, "lib/pydeps.py", canonPyNew);
    writeRepoFile(
      repoDir,
      "plugins/animation/scripts/pydeps.py",
      `#!/usr/bin/env python3\n${pyBanner}\n${canonPyNew.slice("#!/usr/bin/env python3\n".length)}`,
    );

    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-q", "-m", "head"]);
    const headSha = git(repoDir, ["rev-parse", "HEAD"]).trim();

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
    assert.equal(summary.totalFiles, 7);
    assert.equal(summary.reviewableFiles, 4);

    const manifest = JSON.parse(
      readFileSync(path.join(ctxDir, "manifest.json"), "utf8"),
    ) as {
      required_files_reviewed: string[];
      deduped_summary: {
        copies_unchanged: Array<{ filename: string; old_filename: string }>;
      };
    };

    assert.deepEqual([...manifest.required_files_reviewed].sort(), [
      "lib/prerequisites.mjs",
      "lib/pydeps.py",
      "plugins/sneaky/lib/prerequisites.mjs",
      "plugins/unrelated/foo/prerequisites.mjs",
    ]);

    const dedupedByFile = Object.fromEntries(
      manifest.deduped_summary.copies_unchanged.map((c) => [
        c.filename,
        c.old_filename,
      ]),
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
