import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { makeBiomeStandards } from "./biome-fixture.mjs";
import { initFixtureRepo, withTool, writeFiles } from "./git-fixture.mjs";
import { runStaticAnalysisBatch, runStaticAnalysisCheck } from "./run.mjs";
import {
  createRepoSnapshot,
  resolveDiffBaseRef,
  resolveGitBaseRef,
} from "./tools/git-snapshots.mjs";
import { compareKnipConfig } from "./tools/knip.mjs";

const gitIn =
  (dir, env) =>
  (...args) =>
    execFileSync("git", args, {
      cwd: dir,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();

function openRepo(files) {
  const { dir, gitEnv } = initFixtureRepo(files);
  const git = gitIn(dir, gitEnv);
  const commitFiles = (changed, message) => {
    writeFiles(dir, changed);
    git("add", "-A");
    git("commit", "-q", "-m", message);
    return git("rev-parse", "HEAD");
  };
  return { dir, gitEnv, git, commitFiles };
}

function createDivergedRepo() {
  const { dir, gitEnv, git, commitFiles } = openRepo({
    "biome.json": JSON.stringify({ linter: { enabled: true, rules: { recommended: true } } }),
    "ruff.toml": '[lint]\nselect = ["F"]\n',
    "src/untouched.mjs": "export function legacy(x) { if (x == x) return x; debugger; }\n",
    "src/pr.mjs": "export const value = 1;\n",
    "scripts/untouched.py": "import os\n\ndef keep():\n    return 1\n",
    "scripts/pr.py": "def keep():\n    return 1\n",
  });
  const m0 = git("rev-parse", "HEAD");

  git("checkout", "-q", "-b", "pr-branch");
  commitFiles(
    { "src/pr.mjs": "export const value = 2;\n", "scripts/pr.py": "def keep():\n    return 2\n" },
    "P1",
  );

  git("checkout", "-q", "main");
  const m1 = commitFiles(
    {
      "src/untouched.mjs": "export function legacy(x) { return x; }\n",
      "scripts/untouched.py": "def keep():\n    return 1\n",
    },
    "M1",
  );
  git("update-ref", "refs/remotes/origin/main", m1);

  git("checkout", "-q", "pr-branch");
  return { dir, gitEnv, git, m0 };
}

function shallowWorkspace(origin, dir, depth) {
  fs.mkdirSync(dir, { recursive: true });
  const git = gitIn(dir, origin.gitEnv);
  const fetch = (fetchDepth, refspec) =>
    git("fetch", "-q", "--no-tags", `--depth=${fetchDepth}`, "origin", refspec);
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", `file://${origin.dir}`);
  fetch(depth, "refs/pull/1/merge:refs/remotes/pull/1/merge");
  git("checkout", "-q", "--detach", "refs/remotes/pull/1/merge");
  fetch(1, "refs/heads/main:refs/remotes/origin/main");
  return git;
}

test(
  "advancing origin/main fixes in untouched files do not fail biome or ruff on an in-flight PR",
  withTool("ruff"),
  () => {
    const { dir, gitEnv, m0 } = createDivergedRepo();
    try {
      const batch = runStaticAnalysisBatch({
        tools: ["biome", "ruff"],
        rootDir: dir,
        standardsDir: makeBiomeStandards(),
        mode: "auto",
        baseRef: "main",
        env: gitEnv,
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
  },
);

test(
  "PR regressions on modified files still block when origin/main has moved forward",
  withTool("ruff"),
  () => {
    const { dir, gitEnv, git } = createDivergedRepo();
    try {
      writeFiles(dir, {
        "src/pr.mjs": "export function regressed(x) { if (x == x) return x; debugger; }\n",
        "scripts/pr.py": "import json\n\ndef keep():\n    return 2\n",
      });
      git("add", "src/pr.mjs", "scripts/pr.py");
      const batch = runStaticAnalysisBatch({
        tools: ["biome", "ruff"],
        rootDir: dir,
        standardsDir: makeBiomeStandards(),
        mode: "auto",
        baseRef: "main",
        env: gitEnv,
      });
      assert.equal(batch.ok, false);
      assert.equal(batch.resultsByTool.biome.ok, false);
      assert.ok(batch.resultsByTool.biome.blockingFindings.length >= 1);
      assert.ok(batch.resultsByTool.biome.blockingFindings.every((f) => f.file === "src/pr.mjs"));
      assert.equal(batch.resultsByTool.ruff.ok, false);
      assert.ok(batch.resultsByTool.ruff.blockingFindings.length >= 1);
      assert.ok(batch.resultsByTool.ruff.blockingFindings.every((f) => f.file === "scripts/pr.py"));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);

test("shallow synthetic PR merge commit resolves HEAD^1 when merge-base is absent, and grafted depth-1 falls back to resolvedBaseRef", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sa-shallow-merge-"));
  const wsDepth2 = path.join(tmp, "ws-depth2");
  const wsDepth1 = path.join(tmp, "ws-depth1");
  const origin = openRepo({
    "biome.json": JSON.stringify({ linter: { enabled: true, rules: { recommended: true } } }),
    "src/untouched.mjs": "export function legacy(x) { if (x == x) return x; debugger; }\n",
    "src/pr.mjs": "export const value = 1;\n",
  });
  const { gitEnv, git, commitFiles } = origin;
  try {
    const m0 = git("rev-parse", "HEAD");

    git("checkout", "-q", "-b", "pr-branch");
    const p1 = commitFiles({ "src/pr.mjs": "export const value = 2;\n" }, "P1");

    git("checkout", "-q", "--detach", m0);
    git("merge", "-q", "--no-ff", "-m", "Merge P1 into M0", p1);
    git("update-ref", "refs/pull/1/merge", "HEAD");

    git("checkout", "-q", "main");
    commitFiles({ "src/untouched.mjs": "export function legacy(x) { return x; }\n" }, "M1");

    const gitDepth2 = shallowWorkspace(origin, wsDepth2, 2);

    assert.throws(() => gitDepth2("merge-base", "refs/remotes/origin/main", "HEAD"));
    assert.equal(resolveDiffBaseRef(wsDepth2, "refs/remotes/origin/main"), m0);
    const biomeResult = runStaticAnalysisCheck({
      tool: "biome",
      rootDir: wsDepth2,
      standardsDir: makeBiomeStandards(),
      mode: "auto",
      baseRef: "main",
      env: gitEnv,
    });
    assert.equal(biomeResult.ok, true);
    assert.deepEqual(biomeResult.blockingFindings, []);

    shallowWorkspace(origin, wsDepth1, 1);
    assert.equal(
      resolveDiffBaseRef(wsDepth1, "refs/remotes/origin/main"),
      "refs/remotes/origin/main",
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(origin.dir, { recursive: true, force: true });
  }
});

test("only a knip configuration that the branch edits is compared, and then with the tip of the base branch", () => {
  const config = (ignore) => JSON.stringify({ entry: ["src/index.mjs"], ignore });
  const manifest = (ignore) => JSON.stringify({ name: "a", knip: { ignore } });
  const { dir, git, commitFiles } = openRepo({
    "knip.json": config([]),
    "package.json": manifest([]),
    "src/index.mjs": "export const ok = 1;\n",
  });
  const listEdited = () =>
    compareKnipConfig(dir, createRepoSnapshot(dir, "main")).edited.map(({ name, content }) => [
      name,
      JSON.parse(content).knip ?? JSON.parse(content),
    ]);
  try {
    git("checkout", "-q", "-b", "pr-branch");
    commitFiles({ "src/index.mjs": "export const ok = 2;\n" }, "P1");

    git("checkout", "-q", "main");
    const m1 = commitFiles(
      { "knip.json": config(["dist/**"]), "package.json": manifest(["dist/**"]) },
      "M1",
    );
    git("update-ref", "refs/remotes/origin/main", m1);

    git("checkout", "-q", "pr-branch");
    assert.deepEqual(listEdited(), []);

    writeFiles(dir, { "knip.json": config(["src/**"]) });
    assert.deepEqual(listEdited(), [["knip.json", JSON.parse(config(["dist/**"]))]]);

    writeFiles(dir, { "knip.json": config([]), "package.json": manifest(["src/**"]) });
    assert.deepEqual(listEdited(), [["the knip field of package.json", { ignore: ["dist/**"] }]]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("merge_group refs/heads/main base-ref normalizes to origin/main in detached checkouts and probe-tools.sh", () => {
  const { dir, gitEnv, git, m0 } = createDivergedRepo();
  const output = path.join(dir, "probe-output");
  try {
    git("checkout", "-q", "--detach", "HEAD");
    git("branch", "-D", "main");
    assert.equal(resolveGitBaseRef(dir, "refs/heads/main"), "refs/remotes/origin/main");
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
        ...gitEnv,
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
