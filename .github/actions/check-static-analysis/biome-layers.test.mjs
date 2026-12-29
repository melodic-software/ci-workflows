import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { makeBiomeStandards, runPrintedBiomeFix } from "./biome-fixture.mjs";
import { locate } from "./check-fixture.mjs";
import { initFixtureRepo } from "./git-fixture.mjs";
import { runStaticAnalysisCheck } from "./run.mjs";

const RULES = JSON.stringify({
  root: false,
  formatter: { indentStyle: "space" },
  json: { formatter: { enabled: false } },
});

function setUp(t, files, worktree) {
  const standardsDir = makeBiomeStandards({ rules: RULES });
  const { dir: clone, gitEnv } = initFixtureRepo(files);
  const dir = path.join(clone, worktree ?? ".");
  if (worktree) {
    execFileSync("git", ["worktree", "add", "-q", worktree], { cwd: clone, env: gitEnv });
  }
  t.after(() => fs.rmSync(clone, { recursive: true, force: true }));
  const check = () =>
    runStaticAnalysisCheck({
      tool: "biome",
      rootDir: dir,
      mode: "enforcing",
      standardsDir,
      env: gitEnv,
    }).blockingFindings;
  const runFormatFix = ([finding]) => runPrintedBiomeFix({ dir, standardsDir, gitEnv }, finding);
  return { check, runFormatFix };
}

for (const worktree of [undefined, ".claude/worktrees/task"]) {
  test(`the printed format fix works in ${worktree ? "a worktree inside the main checkout" : "a normal clone"}`, (t) => {
    const { check, runFormatFix } = setUp(
      t,
      {
        ".gitignore": ".claude/worktrees/\n",
        "biome.json": '{ "javascript": { "formatter": { "semicolons": "asNeeded" } } }',
        "src/it's b.js": "export function b() {\n\treturn 1;\n}\n",
      },
      worktree,
    );

    const findings = check();

    assert.deepEqual(locate(findings), ["src/it's b.js format"]);
    runFormatFix(findings);
    assert.deepEqual(check(), []);
  });
}

test("a configuration that Biome rejects fails the check with Biome's error", (t) => {
  const { check } = setUp(t, {
    "biome.json": '{ "extends": [5] }',
    "src/a.js": "debugger;\n",
  });

  assert.throws(check, /expected a string, but received a number/u);
});
