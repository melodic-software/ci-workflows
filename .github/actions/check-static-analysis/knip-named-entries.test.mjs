import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { initFixtureRepo, writeFiles, writePinnedTool } from "./git-fixture.mjs";
import { runStaticAnalysisCheck } from "./run.mjs";

function countKnipRuns(t, entry) {
  const { dir, gitEnv } = initFixtureRepo({
    "package.json": "{}",
    "knip.json": JSON.stringify({ entry }),
    "src/index.mjs": "export {};\n",
  });
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "sa-knip-bin-"));
  t.after(() => {
    for (const folder of [dir, bin]) fs.rmSync(folder, { recursive: true, force: true });
  });
  const calls = path.join(bin, "calls");
  fs.writeFileSync(calls, "");
  writePinnedTool(
    bin,
    "knip",
    `#!/usr/bin/env bash\necho run >>'${calls}'\nprintf '{"issues":[]}'\n`,
  );
  writeFiles(dir, { "knip.json": JSON.stringify({ entry, project: ["src/**/*.mjs"] }) });
  const { ok } = runStaticAnalysisCheck({
    tool: "knip",
    rootDir: dir,
    mode: "auto",
    baseRef: "HEAD",
    env: { ...gitEnv, PATH: `${bin}:${gitEnv.PATH ?? ""}` },
  });
  assert.equal(ok, true);
  return fs.readFileSync(calls, "utf8").split("\n").length - 1;
}

test("knip runs once more to clear named entries only when the configuration has one", (t) => {
  const withWildcards = countKnipRuns(t, ["src/*.mjs"]);
  assert.ok(withWildcards > 0);
  assert.equal(countKnipRuns(t, ["src/index.mjs"]), withWildcards + 1);
});
