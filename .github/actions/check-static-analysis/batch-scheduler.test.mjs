import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";

import { initFixtureRepo } from "./git-fixture.mjs";
import { runStaticAnalysisBatch, runStaticAnalysisBatchConcurrent } from "./run.mjs";
import {
  canRunConcurrently,
  DEFAULT_STATIC_ANALYSIS_CONCURRENCY,
  getToolConcurrencyPolicy,
  resolveStaticAnalysisConcurrency,
  runBoundedToolBatch,
} from "./tools/batch-scheduler.mjs";

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

test("unknown tools fail closed to exclusive workspace policy", () => {
  assert.equal(getToolConcurrencyPolicy("biome").exclusive, true);
  assert.equal(getToolConcurrencyPolicy("knip").exclusive, true);
  assert.equal(getToolConcurrencyPolicy("osv-scanner").exclusive, true);
  assert.equal(getToolConcurrencyPolicy("future-unknown-tool").exclusive, true);
  assert.equal(
    canRunConcurrently(getToolConcurrencyPolicy("hadolint"), [
      getToolConcurrencyPolicy("yamllint"),
      getToolConcurrencyPolicy("golangci"),
      getToolConcurrencyPolicy("tombi"),
    ]),
    true,
  );
  assert.equal(
    canRunConcurrently(getToolConcurrencyPolicy("ty"), [getToolConcurrencyPolicy("ruff")]),
    false,
  );
  assert.equal(
    canRunConcurrently(getToolConcurrencyPolicy("tombi"), [getToolConcurrencyPolicy("ruff")]),
    false,
  );
  assert.equal(
    canRunConcurrently(getToolConcurrencyPolicy("biome"), [getToolConcurrencyPolicy("yamllint")]),
    false,
  );
});

test("runBoundedToolBatch bounds peak concurrency and runs disjoint tools in parallel", async () => {
  const tools = ["hadolint", "yamllint", "golangci", "tombi"];
  for (const concurrency of [1, 2, 4]) {
    let active = 0;
    let peak = 0;
    const batch = await runBoundedToolBatch({
      tools,
      concurrency,
      runTool: async (tool) => {
        active += 1;
        peak = Math.max(peak, active);
        await delay(20);
        active -= 1;
        return { tool, ok: true };
      },
    });
    assert.equal(batch.ok, true);
    assert.deepEqual(batch.orderedTools, tools);
    assert.deepEqual(Object.keys(batch.resultsByTool), tools);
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
      await delay(tool === "biome" || tool === "knip" ? 15 : 25);
      activeSet.delete(tool);
      return { tool, ok: true };
    },
  });

  assert.equal(batch.ok, true);
  assert.deepEqual(batch.orderedTools, tools);
  assert.deepEqual(Object.keys(batch.resultsByTool), tools);
  assert.ok(peak >= 2 && peak <= 4, `expected bounded parallelism 2..4, observed ${peak}`);

  const overlappedWith = (a, b) =>
    concurrentPairs.some(([x, y]) => (x === a && y === b) || (x === b && y === a));

  for (const exclusiveTool of ["biome", "knip"]) {
    for (const other of tools) {
      assert.equal(
        overlappedWith(exclusiveTool, other),
        false,
        `${exclusiveTool} must never overlap with ${other}`,
      );
    }
  }
  assert.equal(overlappedWith("ruff", "ty"), false, "ruff and ty share python/toml domains");
  assert.equal(overlappedWith("ruff", "tombi"), false, "ruff and tombi share toml domain");
  assert.equal(overlappedWith("ty", "tombi"), false, "ty and tombi share toml domain");
  assert.equal(overlappedWith("ast-grep", "ruff"), false, "ast-grep and ruff share python domain");
  assert.equal(
    overlappedWith("ast-grep", "golangci"),
    false,
    "ast-grep and golangci share go domain",
  );
});

test("runBoundedToolBatch preserves deterministic result order regardless of completion order", async () => {
  const tools = ["hadolint", "yamllint", "golangci", "tombi"];
  const delays = { hadolint: 45, yamllint: 30, golangci: 15, tombi: 5 };
  const finishedOrder = [];

  const batch = await runBoundedToolBatch({
    tools,
    concurrency: 4,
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
  const tools = ["hadolint", "yamllint", "golangci", "tombi"];
  const isolated = await runBoundedToolBatch({
    tools,
    concurrency: 4,
    isolateErrors: true,
    onErrorResult: (tool, error) => ({ tool, ok: false, errorMessage: error.message }),
    runTool: async (tool) => {
      await delay(10);
      if (tool === "yamllint" || tool === "tombi") {
        throw new Error(`${tool} crashed`);
      }
      return { tool, ok: true };
    },
  });

  assert.equal(isolated.ok, false);
  assert.deepEqual(isolated.orderedTools, tools);
  assert.equal(isolated.resultsByTool.hadolint.ok, true);
  assert.equal(isolated.resultsByTool.golangci.ok, true);
  assert.equal(isolated.resultsByTool.yamllint.errorMessage, "yamllint crashed");
  assert.equal(isolated.resultsByTool.tombi.errorMessage, "tombi crashed");

  let activeOnReject = 0;
  let observedActiveAfterReject = -1;
  await assert.rejects(async () => {
    try {
      await runBoundedToolBatch({
        tools: ["hadolint", "yamllint", "golangci", "tombi"],
        concurrency: 2,
        isolateErrors: false,
        runTool: async (tool) => {
          activeOnReject += 1;
          try {
            await delay(tool === "yamllint" ? 5 : 30);
            if (tool === "yamllint") throw new Error("boom");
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

test("runStaticAnalysisBatchConcurrent matches sync batch results across worker processes", async () => {
  const { dir } = initFixtureRepo({
    "package.json": JSON.stringify({ name: "concurrent-fixture", type: "module" }),
    "src/app.mjs": "export const value = 1;\n",
  });
  try {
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
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
