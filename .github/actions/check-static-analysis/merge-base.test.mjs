import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { runStaticAnalysisBatch, runStaticAnalysisCheck } from "./run.mjs";
import {
  createRepoSnapshot,
  resolveDiffBaseRef,
  resolveGitBaseRef,
} from "./tools/git-snapshots.mjs";
import { compareKnipConfig } from "./tools/knip.mjs";

const EMPTY_GIT_CONFIG = path.join(
  os.tmpdir(),
  `sa-merge-base-gitconfig-${String(process.pid)}`,
);

before(() => {
  fs.writeFileSync(EMPTY_GIT_CONFIG, "", "utf8");
});

after(() => {
  fs.rmSync(EMPTY_GIT_CONFIG, { force: true });
});

function gitEnv() {
  return {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: EMPTY_GIT_CONFIG,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
  };
}

function git(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    env: gitEnv(),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function writeFiles(rootDir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(rootDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
}

function createDivergedRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-merge-base-"));
  git(dir, ["init", "-q", "-b", "main"]);
  writeFiles(dir, {
    "biome.json": JSON.stringify({
      linter: { enabled: true, rules: { recommended: true } },
    }),
    "ruff.toml": '[lint]\nselect = ["F"]\n',
    "src/untouched.mjs":
      "export function legacy(x) { if (x == x) return x; debugger; }\n",
    "src/pr.mjs": "export const value = 1;\n",
    "scripts/untouched.py": "import os\n\ndef keep():\n    return 1\n",
    "scripts/pr.py": "def keep():\n    return 1\n",
  });
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "M0"]);
  const m0 = git(dir, ["rev-parse", "HEAD"]);

  git(dir, ["checkout", "-q", "-b", "pr-branch"]);
  writeFiles(dir, {
    "src/pr.mjs": "export const value = 2;\n",
    "scripts/pr.py": "def keep():\n    return 2\n",
  });
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "P1"]);
  const p1 = git(dir, ["rev-parse", "HEAD"]);

  git(dir, ["checkout", "-q", "main"]);
  writeFiles(dir, {
    "src/untouched.mjs": "export function legacy(x) { return x; }\n",
    "scripts/untouched.py": "def keep():\n    return 1\n",
  });
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "M1"]);
  const m1 = git(dir, ["rev-parse", "HEAD"]);
  git(dir, ["update-ref", "refs/remotes/origin/main", m1]);

  git(dir, ["checkout", "-q", "pr-branch"]);
  return { dir, m0, p1, m1 };
}

test("advancing origin/main fixes in untouched files do not fail biome or ruff on an in-flight PR", () => {
  const { dir, m0 } = createDivergedRepo();
  try {
    const batch = runStaticAnalysisBatch({
      tools: ["biome", "ruff"],
      rootDir: dir,
      mode: "auto",
      baseRef: "main",
      env: gitEnv(),
    });
    assert.equal(batch.snapshot?.resolvedBaseRef, "refs/remotes/origin/main");
    assert.equal(batch.snapshot?.diffBaseRef, m0);
    assert.equal(batch.resultsByTool.biome.ok, true);
    assert.deepEqual(batch.resultsByTool.biome.blockingFindings, []);
    assert.equal(batch.resultsByTool.ruff.ok, true);
    assert.deepEqual(batch.resultsByTool.ruff.blockingFindings, []);
    assert.equal(batch.ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("PR regressions on modified files still block when origin/main has moved forward", () => {
  const { dir } = createDivergedRepo();
  try {
    writeFiles(dir, {
      "src/pr.mjs":
        "export function regressed(x) { if (x == x) return x; debugger; }\n",
      "scripts/pr.py": "import json\n\ndef keep():\n    return 2\n",
    });
    git(dir, ["add", "src/pr.mjs", "scripts/pr.py"]);
    const batch = runStaticAnalysisBatch({
      tools: ["biome", "ruff"],
      rootDir: dir,
      mode: "auto",
      baseRef: "main",
      env: gitEnv(),
    });
    assert.equal(batch.ok, false);
    assert.equal(batch.resultsByTool.biome.ok, false);
    assert.ok(batch.resultsByTool.biome.blockingFindings.length >= 1);
    assert.ok(
      batch.resultsByTool.biome.blockingFindings.every(
        (f) => f.file === "src/pr.mjs",
      ),
    );
    assert.equal(batch.resultsByTool.ruff.ok, false);
    assert.ok(batch.resultsByTool.ruff.blockingFindings.length >= 1);
    assert.ok(
      batch.resultsByTool.ruff.blockingFindings.every(
        (f) => f.file === "scripts/pr.py",
      ),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("shallow synthetic PR merge commit resolves HEAD^1 when merge-base is absent, and grafted depth-1 falls back to resolvedBaseRef", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sa-shallow-merge-"));
  const origin = path.join(tmp, "origin");
  const wsDepth2 = path.join(tmp, "ws-depth2");
  const wsDepth1 = path.join(tmp, "ws-depth1");
  try {
    fs.mkdirSync(origin, { recursive: true });
    git(origin, ["init", "-q", "-b", "main"]);
    writeFiles(origin, {
      "biome.json": JSON.stringify({
        linter: { enabled: true, rules: { recommended: true } },
      }),
      "src/untouched.mjs":
        "export function legacy(x) { if (x == x) return x; debugger; }\n",
      "src/pr.mjs": "export const value = 1;\n",
    });
    git(origin, ["add", "-A"]);
    git(origin, ["commit", "-q", "-m", "M0"]);
    const m0 = git(origin, ["rev-parse", "HEAD"]);

    git(origin, ["checkout", "-q", "-b", "pr-branch"]);
    writeFiles(origin, { "src/pr.mjs": "export const value = 2;\n" });
    git(origin, ["add", "-A"]);
    git(origin, ["commit", "-q", "-m", "P1"]);
    const p1 = git(origin, ["rev-parse", "HEAD"]);

    git(origin, ["checkout", "-q", "--detach", m0]);
    git(origin, ["merge", "-q", "--no-ff", "-m", "Merge P1 into M0", p1]);
    const mergeSha = git(origin, ["rev-parse", "HEAD"]);
    git(origin, ["update-ref", "refs/pull/1/merge", mergeSha]);

    git(origin, ["checkout", "-q", "main"]);
    writeFiles(origin, {
      "src/untouched.mjs": "export function legacy(x) { return x; }\n",
    });
    git(origin, ["add", "-A"]);
    git(origin, ["commit", "-q", "-m", "M1"]);

    fs.mkdirSync(wsDepth2, { recursive: true });
    git(wsDepth2, ["init", "-q", "-b", "main"]);
    git(wsDepth2, ["remote", "add", "origin", `file://${origin}`]);
    git(wsDepth2, [
      "fetch",
      "-q",
      "--no-tags",
      "--depth=2",
      "origin",
      "refs/pull/1/merge:refs/remotes/pull/1/merge",
    ]);
    git(wsDepth2, ["checkout", "-q", "--detach", "refs/remotes/pull/1/merge"]);
    git(wsDepth2, [
      "fetch",
      "-q",
      "--no-tags",
      "--depth=1",
      "origin",
      "refs/heads/main:refs/remotes/origin/main",
    ]);

    assert.throws(() =>
      git(wsDepth2, ["merge-base", "refs/remotes/origin/main", "HEAD"]),
    );
    assert.equal(resolveDiffBaseRef(wsDepth2, "refs/remotes/origin/main"), m0);
    const biomeResult = runStaticAnalysisCheck({
      tool: "biome",
      rootDir: wsDepth2,
      mode: "auto",
      baseRef: "main",
      env: gitEnv(),
    });
    assert.equal(biomeResult.ok, true);
    assert.deepEqual(biomeResult.blockingFindings, []);

    fs.mkdirSync(wsDepth1, { recursive: true });
    git(wsDepth1, ["init", "-q", "-b", "main"]);
    git(wsDepth1, ["remote", "add", "origin", `file://${origin}`]);
    git(wsDepth1, [
      "fetch",
      "-q",
      "--no-tags",
      "--depth=1",
      "origin",
      "refs/pull/1/merge:refs/remotes/pull/1/merge",
    ]);
    git(wsDepth1, ["checkout", "-q", "--detach", "refs/remotes/pull/1/merge"]);
    git(wsDepth1, [
      "fetch",
      "-q",
      "--no-tags",
      "--depth=1",
      "origin",
      "refs/heads/main:refs/remotes/origin/main",
    ]);
    assert.equal(
      resolveDiffBaseRef(wsDepth1, "refs/remotes/origin/main"),
      "refs/remotes/origin/main",
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("compareKnipConfig compares with moving refs/remotes/origin/main rather than merge-base", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-knip-moving-base-"));
  try {
    git(dir, ["init", "-q", "-b", "main"]);
    writeFiles(dir, {
      "package.json": JSON.stringify({ name: "knip-fixture", type: "module" }),
      "knip.json": JSON.stringify({ entry: ["src/index.mjs"] }),
      "src/index.mjs": "export const ok = 1;\n",
    });
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "M0"]);

    git(dir, ["checkout", "-q", "-b", "pr-branch"]);
    writeFiles(dir, { "src/index.mjs": "export const ok = 2;\n" });
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "P1"]);

    git(dir, ["checkout", "-q", "main"]);
    writeFiles(dir, {
      "knip.json": JSON.stringify({
        entry: ["src/index.mjs"],
        ignore: ["dist/**"],
      }),
    });
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "M1"]);
    git(dir, ["update-ref", "refs/remotes/origin/main", "HEAD"]);

    git(dir, ["checkout", "-q", "pr-branch"]);
    const snapshot = createRepoSnapshot(dir, "main");
    assert.equal(snapshot.resolvedBaseRef, "refs/remotes/origin/main");
    assert.deepEqual(
      compareKnipConfig(dir, snapshot).edited.map(({ name }) => name),
      ["knip.json"],
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("merge_group refs/heads/main base-ref normalizes to origin/main in detached checkouts and probe-tools.sh", () => {
  const { dir, m0 } = createDivergedRepo();
  const output = path.join(dir, "probe-output");
  try {
    git(dir, ["checkout", "-q", "--detach", "HEAD"]);
    git(dir, ["branch", "-D", "main"]);
    assert.equal(
      resolveGitBaseRef(dir, "refs/heads/main"),
      "refs/remotes/origin/main",
    );
    const snapshot = createRepoSnapshot(dir, "refs/heads/main");
    assert.equal(snapshot.baseRef, "main");
    assert.equal(snapshot.resolvedBaseRef, "refs/remotes/origin/main");
    assert.equal(snapshot.diffBaseRef, m0);

    fs.writeFileSync(output, "", "utf8");
    const probeScript = path.join(
      path.dirname(new URL(import.meta.url).pathname),
      "probe-tools.sh",
    );
    execFileSync("bash", [probeScript], {
      cwd: dir,
      env: {
        ...gitEnv(),
        GITHUB_OUTPUT: output,
        TOOLS_LIST: "biome",
        BASE_REF: "refs/heads/main",
        OPT_DEFAULT_BASE_REF: "refs/heads/main",
        OPTIONS_JSON: "{}",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const probeOut = fs.readFileSync(output, "utf8");
    assert.match(probeOut, /^base-ref=main$/mu);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
