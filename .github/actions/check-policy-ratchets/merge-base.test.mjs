import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  engine,
  git,
  ratchetConfig,
  runPolicyRatchets,
  withRepo,
} from "./test-repo.mjs";

const TWO_PARAMS = "export function ok(a, b) { return a + b; }\n";
const FOUR_PARAMS =
  "export function tooMany(a, b, c, d) { return a + b + c + d; }\n";

function writeFiles(rootDir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(rootDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
}

function createDivergedPolicyRepo({
  m0Config = ratchetConfig({ mode: "auto", maxParams: 3 }),
  m1Config = m0Config,
  prContent = "export function ok(a, b) { return a + b + 1; }\n",
} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "policy-merge-base-"));
  git(dir, ["init", "-q", "-b", "main"]);
  writeFiles(dir, {
    "automation.json": m0Config,
    "src/untouched.mjs": FOUR_PARAMS,
    "src/pr.mjs": TWO_PARAMS,
  });
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "M0"]);
  const m0 = git(dir, ["rev-parse", "HEAD"]).trim();

  git(dir, ["checkout", "-q", "-b", "pr-branch"]);
  writeFiles(dir, { "src/pr.mjs": prContent });
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "P1"]);

  git(dir, ["checkout", "-q", "main"]);
  writeFiles(dir, {
    "automation.json": m1Config,
    "src/untouched.mjs": TWO_PARAMS,
  });
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "M1"]);
  git(dir, ["update-ref", "refs/remotes/origin/main", "HEAD"]);

  git(dir, ["checkout", "-q", "pr-branch"]);
  return { dir, m0 };
}

test("advancing origin/main fixes in untouched files do not fail check-policy-ratchets on an in-flight PR", () => {
  const { dir } = createDivergedPolicyRepo();
  try {
    const result = runPolicyRatchets({
      rootDir: dir,
      mode: "auto",
      baseRef: "main",
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.blockingFindings, []);
    assert.ok(
      result.advisoryFindings.some(
        (f) => f.rule === "max-params" && f.file === "src/untouched.mjs",
      ),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("PR regressions on modified files still block when origin/main has moved forward", () => {
  const { dir } = createDivergedPolicyRepo({ prContent: FOUR_PARAMS });
  try {
    const result = runPolicyRatchets({
      rootDir: dir,
      mode: "auto",
      baseRef: "main",
    });
    assert.equal(result.ok, false);
    assert.deepEqual(
      result.blockingFindings.map((f) => [f.rule, f.file]),
      [["max-params", "src/pr.mjs"]],
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("tightened automation.json on moving origin/main still governs PR-modified files while untouched files compare against merge-base", () => {
  const { dir } = createDivergedPolicyRepo({
    m0Config: ratchetConfig({ mode: "auto", maxParams: 5 }),
    m1Config: ratchetConfig({ mode: "auto", maxParams: 3 }),
    prContent: FOUR_PARAMS,
  });
  try {
    const result = runPolicyRatchets({
      rootDir: dir,
      mode: "auto",
      baseRef: "main",
    });
    assert.equal(result.ok, false);
    assert.equal(
      result.configSource,
      "refs/remotes/origin/main:automation.json",
    );
    assert.deepEqual(
      result.blockingFindings.map((f) => [f.rule, f.file]),
      [["max-params", "src/pr.mjs"]],
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("shallow synthetic PR merge commit resolves HEAD^1 for policy diffing while reading automation.json from origin/main", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "policy-shallow-merge-"));
  const origin = path.join(tmp, "origin");
  const ws = path.join(tmp, "ws");
  try {
    fs.mkdirSync(origin, { recursive: true });
    git(origin, ["init", "-q", "-b", "main"]);
    writeFiles(origin, {
      "automation.json": ratchetConfig({ mode: "auto", maxParams: 5 }),
      "src/untouched.mjs": FOUR_PARAMS,
      "src/pr.mjs": TWO_PARAMS,
    });
    git(origin, ["add", "-A"]);
    git(origin, ["commit", "-q", "-m", "M0"]);
    const m0 = git(origin, ["rev-parse", "HEAD"]).trim();

    git(origin, ["checkout", "-q", "-b", "pr-branch"]);
    writeFiles(origin, {
      "src/pr.mjs": "export function ok(a, b) { return a + b + 1; }\n",
    });
    git(origin, ["add", "-A"]);
    git(origin, ["commit", "-q", "-m", "P1"]);
    const p1 = git(origin, ["rev-parse", "HEAD"]).trim();

    git(origin, ["checkout", "-q", "--detach", m0]);
    git(origin, ["merge", "-q", "--no-ff", "-m", "Merge P1 into M0", p1]);
    const mergeSha = git(origin, ["rev-parse", "HEAD"]).trim();
    git(origin, ["update-ref", "refs/pull/1/merge", mergeSha]);

    git(origin, ["checkout", "-q", "main"]);
    writeFiles(origin, {
      "automation.json": ratchetConfig({ mode: "auto", maxParams: 3 }),
      "src/untouched.mjs": TWO_PARAMS,
    });
    git(origin, ["add", "-A"]);
    git(origin, ["commit", "-q", "-m", "M1"]);

    fs.mkdirSync(ws, { recursive: true });
    git(ws, ["init", "-q", "-b", "main"]);
    git(ws, ["remote", "add", "origin", `file://${origin}`]);
    git(ws, [
      "fetch",
      "-q",
      "--no-tags",
      "--depth=2",
      "origin",
      "refs/pull/1/merge:refs/remotes/pull/1/merge",
    ]);
    git(ws, ["checkout", "-q", "--detach", "refs/remotes/pull/1/merge"]);
    git(ws, [
      "fetch",
      "-q",
      "--no-tags",
      "--depth=1",
      "origin",
      "refs/heads/main:refs/remotes/origin/main",
    ]);

    assert.throws(() =>
      git(ws, ["merge-base", "refs/remotes/origin/main", "HEAD"]),
    );
    const cleanPr = runPolicyRatchets({
      rootDir: ws,
      mode: "auto",
      baseRef: "main",
    });
    assert.equal(cleanPr.ok, true);
    assert.deepEqual(cleanPr.blockingFindings, []);
    assert.equal(
      cleanPr.configSource,
      "refs/remotes/origin/main:automation.json",
    );

    writeFiles(ws, { "src/pr.mjs": FOUR_PARAMS });
    git(ws, ["add", "src/pr.mjs"]);
    const regressedUnderM1 = runPolicyRatchets({
      rootDir: ws,
      mode: "auto",
      baseRef: "main",
    });
    assert.equal(regressedUnderM1.ok, false);
    assert.deepEqual(
      regressedUnderM1.blockingFindings.map((f) => [f.rule, f.file]),
      [["max-params", "src/pr.mjs"]],
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("the base snapshot holds the old text of each changed file, whatever its extension", () => {
  const base = {
    "docs/page.md": "old\n",
    "init.lua": "old\n",
    LICENSE: "old\n",
  };
  const head = {
    "docs/page.md": "new\n",
    "init.lua": "new\n",
    "new.md": "new\n",
  };
  let baseFiles = [];
  withRepo(base, head, (rootDir) => {
    runPolicyRatchets({
      rootDir,
      baseRef: "main",
      engine: {
        ...engine,
        evaluatePolicyRatchets: (input) => {
          baseFiles = input.baseFiles;
          return engine.evaluatePolicyRatchets(input);
        },
      },
    });
  });
  assert.deepEqual(
    Object.fromEntries(baseFiles.map((file) => [file.path, file.content])),
    base,
  );
});
