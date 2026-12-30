import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { makeTemporaryDirectory } from "../../scripts/temporary-directories.cjs";
import { changeFixtureRepo, initFixtureRepo, writeFiles, writePinnedTool } from "./git-fixture.mjs";
import { runStaticAnalysisBatch, runStaticAnalysisBatchConcurrent } from "./run.mjs";
import {
  canRunConcurrently,
  DEFAULT_STATIC_ANALYSIS_CONCURRENCY,
  getToolConcurrencyPolicy,
  hasAnyConcurrentPair,
  isPathInsideRoot,
  resolveStaticAnalysisConcurrency,
  runBoundedToolBatch,
} from "./tools/batch-scheduler.mjs";
import { createRepoSnapshot } from "./tools/git-snapshots.mjs";

const RUN_SCRIPT_PATH = fileURLToPath(new URL("./run.mjs", import.meta.url));

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const SYNTHETIC_DISJOINT_POLICY = (tool) =>
  Object.freeze({ exclusive: false, domains: Object.freeze([tool]) });

test("resolveStaticAnalysisConcurrency bounds defaults and validates STATIC_ANALYSIS_CONCURRENCY", () => {
  assert.equal(DEFAULT_STATIC_ANALYSIS_CONCURRENCY, 4);
  assert.equal(resolveStaticAnalysisConcurrency({}, 24), 4);
  assert.equal(resolveStaticAnalysisConcurrency({}, 4), 4);
  assert.equal(resolveStaticAnalysisConcurrency({}, 2), 2);
  assert.equal(resolveStaticAnalysisConcurrency({}, 1), 1);
  assert.equal(resolveStaticAnalysisConcurrency({ STATIC_ANALYSIS_CONCURRENCY: "1" }, 24), 1);
  assert.equal(resolveStaticAnalysisConcurrency({ STATIC_ANALYSIS_CONCURRENCY: " 6 " }, 24), 6);

  for (const invalid of ["0", "-3", "abc", "2.5", "1e2"]) {
    assert.throws(
      () => resolveStaticAnalysisConcurrency({ STATIC_ANALYSIS_CONCURRENCY: invalid }, 8),
      /Invalid STATIC_ANALYSIS_CONCURRENCY/u,
      invalid,
    );
  }
});

test("config-judging, workspace-mutating, and unknown tools fail closed to exclusive policy", () => {
  for (const exclusiveTool of [
    "biome",
    "knip",
    "osv-scanner",
    "ruff",
    "ty",
    "tombi",
    "gdscript",
    "sqruff",
    "future-unknown-tool",
  ]) {
    assert.equal(
      getToolConcurrencyPolicy(exclusiveTool).exclusive,
      true,
      `${exclusiveTool} must require exclusive workspace access`,
    );
    assert.equal(
      canRunConcurrently(getToolConcurrencyPolicy(exclusiveTool), [
        getToolConcurrencyPolicy("hadolint"),
      ]),
      false,
      `${exclusiveTool} must not overlap with hadolint`,
    );
    assert.equal(
      canRunConcurrently(getToolConcurrencyPolicy(exclusiveTool), [
        getToolConcurrencyPolicy("yamllint"),
      ]),
      false,
      `${exclusiveTool} must not overlap with yamllint`,
    );
  }

  assert.equal(
    canRunConcurrently(getToolConcurrencyPolicy("hadolint"), [
      getToolConcurrencyPolicy("yamllint"),
      getToolConcurrencyPolicy("ast-grep"),
    ]),
    true,
  );
  assert.equal(
    canRunConcurrently(getToolConcurrencyPolicy("hadolint"), [
      getToolConcurrencyPolicy("golangci"),
    ]),
    true,
  );
  assert.equal(
    canRunConcurrently(getToolConcurrencyPolicy("golangci"), [
      getToolConcurrencyPolicy("yamllint"),
    ]),
    false,
    "golangci reads .golangci.y{,a}ml and must not overlap with yamllint",
  );
  assert.equal(
    canRunConcurrently(getToolConcurrencyPolicy("golangci"), [
      getToolConcurrencyPolicy("ast-grep"),
    ]),
    false,
    "golangci and ast-grep share the go domain",
  );
  assert.equal(hasAnyConcurrentPair(["biome", "ruff", "ty", "tombi", "knip"]), false);
  assert.equal(hasAnyConcurrentPair(["ruff", "hadolint"]), false);
  assert.equal(hasAnyConcurrentPair(["ruff", "hadolint", "yamllint"]), true);
  assert.equal(hasAnyConcurrentPair(["ruff", "hadolint", "jq"]), true);
  assert.equal(hasAnyConcurrentPair(["ruff", "hadolint", "gltf"]), true);
});

test("snapshot cross-tool filename collisions and symlinks fail closed to exclusive policy", (t) => {
  const dualPatternRepo = initFixtureRepo({
    "Dockerfile.yml": "FROM alpine:3.20\n",
    "config.yaml": "key: value\n",
  });
  t.after(() => fs.rmSync(dualPatternRepo.dir, { recursive: true, force: true }));
  const dualSnapshot = createRepoSnapshot(dualPatternRepo.dir, "HEAD");
  assert.equal(getToolConcurrencyPolicy("hadolint", dualSnapshot).exclusive, true);
  assert.equal(getToolConcurrencyPolicy("yamllint", dualSnapshot).exclusive, true);
  assert.equal(getToolConcurrencyPolicy("ast-grep", dualSnapshot).exclusive, false);
  const workflow = { repoFiles: [".github/workflows/ci.yml"] };
  assert.equal(getToolConcurrencyPolicy("ast-grep", workflow).exclusive, false);
  assert.equal(getToolConcurrencyPolicy("yamllint", workflow).exclusive, false);

  const symlinkRepo = changeFixtureRepo({
    base: { "app.sh": "echo ok\n" },
    baseLinks: { "linked.yaml": "app.sh" },
  });
  t.after(() => fs.rmSync(symlinkRepo.dir, { recursive: true, force: true }));
  const symlinkSnapshot = createRepoSnapshot(symlinkRepo.dir, "HEAD");
  assert.deepEqual(symlinkSnapshot.symlinkFiles, ["linked.yaml"]);
  assert.equal(getToolConcurrencyPolicy("yamllint", symlinkSnapshot).exclusive, true);
  assert.equal(getToolConcurrencyPolicy("hadolint", symlinkSnapshot).exclusive, false);
});

test("runBoundedToolBatch bounds peak concurrency and runs disjoint tools in parallel", async () => {
  const syntheticTools = ["tool-a", "tool-b", "tool-c", "tool-d"];
  for (const concurrency of [1, 2, 4]) {
    let active = 0;
    let peak = 0;
    const batch = await runBoundedToolBatch({
      tools: syntheticTools,
      concurrency,
      getPolicy: SYNTHETIC_DISJOINT_POLICY,
      runTool: async (tool) => {
        active += 1;
        peak = Math.max(peak, active);
        await delay(20);
        active -= 1;
        return { tool, ok: true };
      },
    });
    assert.equal(batch.ok, true);
    assert.deepEqual(batch.orderedTools, syntheticTools);
    assert.deepEqual(Object.keys(batch.resultsByTool), syntheticTools);
    assert.ok(peak <= concurrency, `concurrency=${concurrency}: peak=${peak}`);
    if (concurrency > 1) {
      assert.ok(
        peak >= 2,
        `expected parallel execution for concurrency=${concurrency}, got ${peak}`,
      );
    } else {
      assert.equal(peak, 1);
    }
  }
});

test("runBoundedToolBatch isolates workspace-mutating tools and domain conflicts", async () => {
  const tools = [
    "biome",
    "ruff",
    "knip",
    "osv-scanner",
    "ast-grep",
    "golangci",
    "ty",
    "hadolint",
    "yamllint",
    "tombi",
  ];
  const activeSet = new Set();
  const concurrentPairs = [];
  let peak = 0;

  const batch = await runBoundedToolBatch({
    tools,
    concurrency: 4,
    runTool: async (tool) => {
      for (const other of activeSet) {
        concurrentPairs.push([other, tool]);
      }
      activeSet.add(tool);
      peak = Math.max(peak, activeSet.size);
      await delay(getToolConcurrencyPolicy(tool).exclusive ? 10 : 25);
      activeSet.delete(tool);
      return { tool, ok: true };
    },
  });

  assert.equal(batch.ok, true);
  assert.deepEqual(batch.orderedTools, tools);
  assert.deepEqual(Object.keys(batch.resultsByTool), tools);
  assert.ok(peak >= 2 && peak <= 3, `expected bounded parallelism 2..3, observed ${peak}`);

  const overlappedWith = (a, b) =>
    concurrentPairs.some(([x, y]) => (x === a && y === b) || (x === b && y === a));

  for (const exclusiveTool of ["biome", "knip", "osv-scanner", "ruff", "ty", "tombi"]) {
    for (const other of tools) {
      assert.equal(
        overlappedWith(exclusiveTool, other),
        false,
        `${exclusiveTool} must never overlap with ${other}`,
      );
    }
  }
  assert.equal(
    overlappedWith("ast-grep", "golangci"),
    false,
    "ast-grep and golangci share go domain",
  );
  assert.equal(
    overlappedWith("golangci", "yamllint"),
    false,
    "golangci and yamllint share yaml domain",
  );
  assert.equal(
    overlappedWith("ast-grep", "yamllint"),
    false,
    "ast-grep and yamllint share yaml domain",
  );
  assert.equal(
    overlappedWith("ast-grep", "hadolint"),
    true,
    "disjoint ast-grep and hadolint should run concurrently",
  );
});

test("runBoundedToolBatch preserves deterministic result order regardless of completion order", async () => {
  const tools = ["ast-grep", "hadolint", "yamllint"];
  const delays = { "ast-grep": 45, hadolint: 25, yamllint: 5 };
  const finishedOrder = [];

  const batch = await runBoundedToolBatch({
    tools,
    concurrency: 3,
    runTool: async (tool) => {
      await delay(delays[tool]);
      finishedOrder.push(tool);
      return { tool, ok: true };
    },
  });

  assert.notDeepEqual(finishedOrder, tools, "faster tools should finish before slower ones");
  assert.deepEqual(batch.orderedTools, tools);
  assert.deepEqual(Object.keys(batch.resultsByTool), tools);
});

test("runBoundedToolBatch aggregates isolated errors and drains cleanly on non-isolated errors", async () => {
  const tools = ["ast-grep", "hadolint", "yamllint"];
  const isolated = await runBoundedToolBatch({
    tools,
    concurrency: 3,
    isolateErrors: true,
    onErrorResult: (tool, error) => ({ tool, ok: false, errorMessage: error.message }),
    runTool: async (tool) => {
      await delay(10);
      if (tool === "yamllint" || tool === "ast-grep") {
        throw new Error(`${tool} crashed`);
      }
      return { tool, ok: true };
    },
  });

  assert.equal(isolated.ok, false);
  assert.deepEqual(isolated.orderedTools, tools);
  assert.equal(isolated.resultsByTool.hadolint.ok, true);
  assert.equal(isolated.resultsByTool.yamllint.errorMessage, "yamllint crashed");
  assert.equal(isolated.resultsByTool["ast-grep"].errorMessage, "ast-grep crashed");

  let activeOnReject = 0;
  let observedActiveAfterReject = -1;
  await assert.rejects(async () => {
    try {
      await runBoundedToolBatch({
        tools: ["ast-grep", "hadolint", "yamllint"],
        concurrency: 2,
        isolateErrors: false,
        runTool: async (tool) => {
          activeOnReject += 1;
          try {
            await delay(tool === "hadolint" ? 5 : 30);
            if (tool === "hadolint") throw new Error("boom");
            return { tool, ok: true };
          } finally {
            activeOnReject -= 1;
          }
        },
      });
    } finally {
      observedActiveAfterReject = activeOnReject;
    }
  }, /boom/u);
  assert.equal(observedActiveAfterReject, 0, "in-flight tools must drain before rejection settles");
});

test("runStaticAnalysisBatchConcurrent matches sync batch results across worker processes", async (t) => {
  const { dir } = initFixtureRepo({
    "package.json": JSON.stringify({ name: "concurrent-fixture", type: "module" }),
    "src/app.mjs": "export const value = 1;\n",
  });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const tools = ["biome", "ruff", "knip", "hadolint", "yamllint", "tombi"];
  const syncBatch = runStaticAnalysisBatch({
    tools,
    rootDir: dir,
    mode: "auto",
    isolateErrors: true,
  });
  const concurrentBatch = await runStaticAnalysisBatchConcurrent({
    tools,
    rootDir: dir,
    mode: "auto",
    concurrency: 4,
    isolateErrors: true,
  });

  assert.equal(concurrentBatch.ok, syncBatch.ok);
  assert.deepEqual(concurrentBatch.orderedTools, syncBatch.orderedTools);
  assert.deepEqual(Object.keys(concurrentBatch.resultsByTool), tools);
  for (const tool of tools) {
    assert.equal(concurrentBatch.resultsByTool[tool].ok, syncBatch.resultsByTool[tool].ok, tool);
    assert.equal(
      concurrentBatch.resultsByTool[tool].skipped,
      syncBatch.resultsByTool[tool].skipped,
      tool,
    );
    assert.deepEqual(
      concurrentBatch.resultsByTool[tool].blockingFindings,
      syncBatch.resultsByTool[tool].blockingFindings,
      tool,
    );
  }
});

function createHadolintAndYamllintStubs(binDir, standardsDir) {
  writeFiles(standardsDir, {
    ".hadolint.yaml": "ignored: []\n",
    ".yamllint.yaml": "extends: default\n",
  });
  writePinnedTool(
    binDir,
    "hadolint",
    `#!${process.execPath}
const fs = require("node:fs");
const text = fs.readFileSync("Dockerfile", "utf8");
if (text.includes("alpine:latest")) {
  console.log(JSON.stringify([{ file: "Dockerfile", line: 1, code: "DL3007", message: "Using latest is prone to errors" }]));
  process.exit(1);
}
console.log("[]");
`,
  );
  writePinnedTool(
    binDir,
    "yamllint",
    `#!${process.execPath}
const fs = require("node:fs");
const text = fs.readFileSync("config.yaml", "utf8");
if (text.includes("bad:   yaml")) {
  console.log("config.yaml:1:6: [error] too many spaces after colon (colons)");
  process.exit(1);
}
`,
  );
}

test("ruff judgeUnchangedBase swaps do not hide PR Dockerfile or YAML findings in concurrent batches", async (t) => {
  const { dir, gitEnv, git } = changeFixtureRepo({
    base: {
      "ruff.toml": '[lint]\nselect = ["F"]\n',
      "a.py": "x = 1\n",
      Dockerfile: "FROM alpine:3.20\n",
      "config.yaml": "ok: true\n",
    },
    edit: {
      "ruff.toml": '[lint]\nselect = ["E"]\n',
      "a.py": "import os\n",
      Dockerfile: "FROM alpine:latest\n",
      "config.yaml": "bad:   yaml\n",
    },
  });
  const binDir = makeTemporaryDirectory("sa-bin-ruff-");
  const standardsDir = makeTemporaryDirectory("sa-std-ruff-");
  const markerPath = path.join(binDir, "ruff-unchanged-base.seen");
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
    fs.rmSync(standardsDir, { recursive: true, force: true });
  });
  git("add", "-A");

  createHadolintAndYamllintStubs(binDir, standardsDir);
  writePinnedTool(
    binDir,
    "ruff",
    `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args.includes("--show-settings")) {
  console.log("linter.unresolved_target_version = 3.12");
  process.exit(0);
}
if (args[0] === "format") {
  console.log("[]");
  process.exit(0);
}
const ruffToml = fs.readFileSync("ruff.toml", "utf8");
const pyText = fs.readFileSync("a.py", "utf8");
const dockerfile = fs.readFileSync("Dockerfile", "utf8");
if (dockerfile.includes("alpine:3.20")) {
  fs.writeFileSync(${JSON.stringify(markerPath)}, "seen\\n");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 80);
  console.log("[]");
  process.exit(0);
}
if (ruffToml.includes('select = ["F"]') && pyText.includes("import os")) {
  console.log(JSON.stringify([{ filename: "a.py", location: { row: 1, column: 1 }, code: "F401", message: "unused import" }]));
  process.exit(1);
}
console.log("[]");
`,
  );

  const env = { ...gitEnv, PATH: `${binDir}${path.delimiter}${gitEnv.PATH}` };
  const batch = await runStaticAnalysisBatchConcurrent({
    tools: ["ruff", "hadolint", "yamllint"],
    rootDir: dir,
    baseRef: "HEAD",
    mode: "enforcing",
    standardsDir,
    env,
    concurrency: 4,
    isolateErrors: true,
  });

  assert.equal(fs.existsSync(markerPath), true, "ruff must have executed judgeUnchangedBase");
  assert.equal(batch.ok, false);
  assert.equal(batch.resultsByTool.ruff.ok, false);
  assert.ok(batch.resultsByTool.ruff.blockingFindings.some((f) => f.code === "F401"));
  assert.equal(batch.resultsByTool.hadolint.ok, false);
  assert.ok(batch.resultsByTool.hadolint.blockingFindings.some((f) => f.code === "DL3007"));
  assert.equal(batch.resultsByTool.yamllint.ok, false);
  assert.ok(batch.resultsByTool.yamllint.blockingFindings.some((f) => f.code === "colons"));
  assert.equal(fs.readFileSync(path.join(dir, "Dockerfile"), "utf8"), "FROM alpine:latest\n");
  assert.equal(fs.readFileSync(path.join(dir, "config.yaml"), "utf8"), "bad:   yaml\n");
});

test("tombi judgeUnchangedBase swaps do not hide PR Dockerfile or YAML findings in concurrent batches", async (t) => {
  const { dir, gitEnv, git } = changeFixtureRepo({
    base: {
      "tombi.toml": "[files]\nexclude = []\n",
      "data.toml": 'key = "ok"\n',
      Dockerfile: "FROM alpine:3.20\n",
      "config.yaml": "ok: true\n",
    },
    edit: {
      "tombi.toml": '[files]\nexclude = ["data.toml"]\n',
      "data.toml": "key =\n",
      Dockerfile: "FROM alpine:latest\n",
      "config.yaml": "bad:   yaml\n",
    },
  });
  const binDir = makeTemporaryDirectory("sa-bin-tombi-");
  const standardsDir = makeTemporaryDirectory("sa-std-tombi-");
  const markerPath = path.join(binDir, "tombi-unchanged-base.seen");
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
    fs.rmSync(standardsDir, { recursive: true, force: true });
  });
  git("add", "-A");

  createHadolintAndYamllintStubs(binDir, standardsDir);
  writePinnedTool(
    binDir,
    "tombi",
    `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args.includes("--stdin-filename")) {
  process.exit(0);
}
const tombiConfig = fs.readFileSync("tombi.toml", "utf8");
const dataToml = fs.readFileSync("data.toml", "utf8");
const dockerfile = fs.readFileSync("Dockerfile", "utf8");
if (dockerfile.includes("alpine:3.20")) {
  fs.writeFileSync(${JSON.stringify(markerPath)}, "seen\\n");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 80);
  process.exit(0);
}
if (tombiConfig.includes("exclude = []") && dataToml.includes("key =\\n")) {
  console.log("::error file=data.toml,line=1,title=tombi (syntax/expected-value)::expected value");
  process.exit(1);
}
`,
  );

  const env = { ...gitEnv, PATH: `${binDir}${path.delimiter}${gitEnv.PATH}` };
  const batch = await runStaticAnalysisBatchConcurrent({
    tools: ["tombi", "hadolint", "yamllint"],
    rootDir: dir,
    baseRef: "HEAD",
    mode: "enforcing",
    standardsDir,
    env,
    concurrency: 4,
    isolateErrors: true,
  });

  assert.equal(fs.existsSync(markerPath), true, "tombi must have executed judgeUnchangedBase");
  assert.equal(batch.ok, false);
  assert.equal(batch.resultsByTool.tombi.ok, false);
  assert.ok(
    batch.resultsByTool.tombi.blockingFindings.some((f) => f.code === "syntax/expected-value"),
  );
  assert.equal(batch.resultsByTool.hadolint.ok, false);
  assert.ok(batch.resultsByTool.hadolint.blockingFindings.some((f) => f.code === "DL3007"));
  assert.equal(batch.resultsByTool.yamllint.ok, false);
  assert.ok(batch.resultsByTool.yamllint.blockingFindings.some((f) => f.code === "colons"));
  assert.equal(fs.readFileSync(path.join(dir, "Dockerfile"), "utf8"), "FROM alpine:latest\n");
  assert.equal(fs.readFileSync(path.join(dir, "config.yaml"), "utf8"), "bad:   yaml\n");
});

test("standardsDir or actionDir equal to or inside rootDir fails closed to exclusive policy", (t) => {
  const rootDir = makeTemporaryDirectory("sa-root-std-");
  const nestedStandards = path.join(rootDir, "standards-nested");
  const nestedActionDir = path.join(rootDir, ".github", "actions", "check-static-analysis");
  const externalDir = makeTemporaryDirectory("sa-ext-std-");
  const linkDir = makeTemporaryDirectory("sa-link-std-");
  const linkedToRoot = path.join(linkDir, "linked-standards");
  fs.mkdirSync(nestedStandards, { recursive: true });
  fs.mkdirSync(nestedActionDir, { recursive: true });
  fs.symlinkSync(rootDir, linkedToRoot);
  t.after(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
    fs.rmSync(externalDir, { recursive: true, force: true });
    fs.rmSync(linkDir, { recursive: true, force: true });
  });

  assert.equal(isPathInsideRoot(rootDir, rootDir), true);
  assert.equal(isPathInsideRoot(rootDir, nestedStandards), true);
  assert.equal(isPathInsideRoot(rootDir, nestedActionDir), true);
  assert.equal(isPathInsideRoot(rootDir, linkedToRoot), true);
  assert.equal(isPathInsideRoot(rootDir, externalDir), false);

  assert.equal(
    getToolConcurrencyPolicy("hadolint", null, { rootDir, standardsDir: rootDir }).exclusive,
    true,
  );
  assert.equal(
    getToolConcurrencyPolicy("yamllint", null, { rootDir, standardsDir: nestedStandards })
      .exclusive,
    true,
  );
  assert.equal(
    getToolConcurrencyPolicy("yamllint", null, {
      rootDir,
      standardsDir: externalDir,
      actionDir: nestedActionDir,
    }).exclusive,
    true,
  );
  assert.equal(
    getToolConcurrencyPolicy("hadolint", null, {
      rootDir,
      standardsDir: externalDir,
      actionDir: externalDir,
    }).exclusive,
    false,
  );
});

async function waitForFile(filePath, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) return true;
    await delay(10);
  }
  return false;
}

test("parent defers SIGTERM until active worker restores swapped files before exiting", async (t) => {
  const { dir, gitEnv, git } = changeFixtureRepo({
    base: {
      Dockerfile: "FROM alpine:3.20\n",
      "config.yaml": "ok: true\n",
    },
    edit: {
      Dockerfile: "FROM alpine:latest\n",
      "config.yaml": "ok: false\n",
    },
  });
  const binDir = makeTemporaryDirectory("sa-bin-sig-");
  const standardsDir = makeTemporaryDirectory("sa-std-sig-");
  const swapMarker = path.join(binDir, "swap-active.marker");
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
    fs.rmSync(standardsDir, { recursive: true, force: true });
  });
  git("add", "-A");

  writeFiles(standardsDir, {
    ".hadolint.yaml": "ignored: []\n",
    ".yamllint.yaml": "extends: default\n",
  });
  writePinnedTool(
    binDir,
    "hadolint",
    `#!${process.execPath}
const fs = require("node:fs");
const text = fs.readFileSync("Dockerfile", "utf8");
if (text.includes("alpine:3.20")) {
  fs.writeFileSync(${JSON.stringify(swapMarker)}, "swapped\\n");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
}
console.log("[]");
`,
  );
  writePinnedTool(
    binDir,
    "yamllint",
    `#!${process.execPath}
process.exit(0);
`,
  );

  const child = spawn(
    process.execPath,
    [RUN_SCRIPT_PATH, "--tools=hadolint,yamllint", "--mode=auto"],
    {
      cwd: dir,
      env: {
        ...gitEnv,
        PATH: `${binDir}${path.delimiter}${gitEnv.PATH}`,
        ROOT_DIR: dir,
        BASE_REF: "HEAD",
        STANDARDS_DIR: standardsDir,
        STATIC_ANALYSIS_CONCURRENCY: "2",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  const exitPromise = new Promise((resolve) => {
    child.once("close", (code, signal) => resolve({ code, signal }));
  });

  const sawSwap = await waitForFile(swapMarker);
  assert.equal(sawSwap, true, "hadolint worker must have entered in-place base swap");
  child.kill("SIGTERM");

  const { code, signal } = await exitPromise;
  assert.equal(signal, null);
  assert.equal(code, 128 + os.constants.signals.SIGTERM);
  assert.equal(
    fs.readFileSync(path.join(dir, "Dockerfile"), "utf8"),
    "FROM alpine:latest\n",
    "PR head Dockerfile must already be restored before parent exits",
  );
});
