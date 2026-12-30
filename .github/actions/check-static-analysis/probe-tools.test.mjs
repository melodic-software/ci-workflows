import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { initFixtureRepo, runProbe, writeFiles, writePinnedTool } from "./git-fixture.mjs";

const RUN = path.join(import.meta.dirname, "run.mjs");
const PROBE = path.join(import.meta.dirname, "probe-tools.sh");
const DISABLED = JSON.stringify({
  checks: { staticAnalysis: { tools: { ty: { enabled: false } } } },
});

function inventories(dir, tools, options = {}) {
  const resolve = (flag) => {
    const result = spawnSync(process.execPath, [RUN, flag, "--tools", tools], {
      cwd: dir,
      env: { PATH: dir, ...options },
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  const active = resolve("--resolve-active");
  const unpinned = resolve("--resolve-unpinned");
  assert.ok(resolve("--resolve-probe").startsWith(`${active}${unpinned}needs-standards=`));
  return { active, unpinned };
}

test("the probe lists missing pins in request order and checks only active tools", () => {
  const { dir } = initFixtureRepo({ "automation.json": DISABLED });
  writePinnedTool(dir, "hadolint", "#!/bin/bash\nexit 1\n");
  writeFiles(dir, { ty: "#!/bin/sh\necho unexpected > checked-ty\n" });
  fs.chmodSync(path.join(dir, "ty"), 0o755);
  const lists = inventories(dir, "ty,ruff,hadolint,jq,sqruff,ruff,biome", {
    DETECT_RESULTS: JSON.stringify({ biome: false }),
  });
  assert.deepEqual(lists, { active: "ruff,hadolint,jq,sqruff\n", unpinned: "ruff,sqruff\n" });
  assert.equal(fs.existsSync(path.join(dir, "checked-ty")), false);
});

test("a missing config keeps the defaults and an empty inventory keeps both lines", () => {
  const { dir } = initFixtureRepo({ "a.py": "" });
  assert.deepEqual(inventories(dir, "ruff"), { active: "ruff\n", unpinned: "ruff\n" });
  const empty = { active: "\n", unpinned: "\n" };
  assert.deepEqual(inventories(dir, "ruff", { STATIC_ANALYSIS_ENABLED_RUFF: "false" }), empty);
  assert.deepEqual(inventories(dir, "unknown"), empty);
});

test("the shell starts Node once and reads the configuration once, including options-json", () => {
  const { dir } = initFixtureRepo({ "automation.json": DISABLED, "a.py": "", Dockerfile: "" });
  writeFiles(dir, {
    "trace.cjs": `const fs = require("node:fs");
fs.appendFileSync("calls", "node\\n");
const config = require("node:path").resolve("automation.json");
const read = fs.readFileSync;
fs.readFileSync = (file, ...args) => {
  if (file === config) fs.appendFileSync("calls", "config\\n");
  return read(file, ...args);
};`,
    ruff: "#!/bin/sh\necho ruff 0.0.1\n",
  });
  fs.chmodSync(path.join(dir, "ruff"), 0o755);
  writePinnedTool(dir, "hadolint", "#!/bin/bash\nexit 1\n");
  const output = runProbe(dir, {
    PATH: `${dir}${path.delimiter}${process.env.PATH}`,
    NODE_OPTIONS: "--require=./trace.cjs",
    BASE_REF: "refs/heads/main",
    OPT_DEFAULT_BASE_REF: "refs/heads/main",
    OPTIONS_JSON: JSON.stringify({ tools: "ty,ruff,hadolint", "base-ref": "refs/heads/release" }),
  });
  assert.equal(fs.readFileSync(path.join(dir, "calls"), "utf8"), "node\nconfig\n");
  assert.equal(
    output,
    "needs-standards=true\nneeds-uv=true\nbase-ref=release\nneeds-go=false\ngo-mod-path=\n" +
      "needs-golangci=false\nneeds-hadolint=false\nneeds-sqruff=false\n",
  );
});

test("the probe asks for the standards checkout for a tool with a shared setting, and for no other", () => {
  const { dir, gitEnv } = initFixtureRepo({ "a.sql": "\n" });
  const needsStandards = (tool) =>
    /^needs-standards=(.*)$/mu.exec(runProbe(dir, { ...gitEnv, TOOLS_LIST: tool }))?.[1];
  assert.deepEqual(["sqruff", "yamllint", "jq"].map(needsStandards), ["true", "true", "false"]);
});

test("the probe stops before publishing outputs on invalid configuration or options", () => {
  const { dir } = initFixtureRepo({ "automation.json": "{" });
  const output = path.join(dir, "probe-output");
  for (const [options, status, message] of [
    ["{}", 1, /automation\.json/u],
    ["{", 2, /options-json must be valid JSON/u],
    ['{"token":"forbidden"}', 2, /Secret input "token"/u],
    [JSON.stringify({ "base-ref": "main\nneeds-go=true" }), 2, /base-ref must be a single line/u],
  ]) {
    const result = spawnSync("bash", [PROBE], {
      cwd: dir,
      env: {
        PATH: process.env.PATH,
        TOOLS_LIST: "ruff",
        OPTIONS_JSON: options,
        GITHUB_OUTPUT: output,
      },
      encoding: "utf8",
    });
    assert.equal(result.status, status, result.stderr);
    assert.match(result.stderr, message);
    assert.equal(fs.existsSync(output), false);
  }
});
