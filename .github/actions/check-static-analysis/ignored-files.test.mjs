import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { makeBiomeStandards } from "./biome-fixture.mjs";
import { initFixtureRepo, writeFiles, writePinnedTool } from "./git-fixture.mjs";
import { runStaticAnalysisCheck } from "./run.mjs";

const REPORTED = ["obj/restored.json", "src/a.js"];

const FAKE_BIOME = `#!/usr/bin/env node
const diagnostics = ${JSON.stringify(REPORTED)}.map((file) => ({
  category: "format",
  severity: "error",
  description: "format",
  location: { path: { file }, span: null },
}));
process.stdout.write(JSON.stringify({ diagnostics }));
process.exitCode = 1;
`;

test("a finding in a file that git ignores is left out, and a tracked file under an ignored folder is itself a finding", (t) => {
  const { dir, gitEnv } = initFixtureRepo({
    "src/a.js": "a\n",
    "obj/tracked.json": "{}\n",
    ":/obj/restored.json": "{}\n",
  });
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "sa-ignored-bin-"));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(bin, { recursive: true, force: true });
  });
  writePinnedTool(bin, "biome", FAKE_BIOME);
  writeFiles(dir, { ".gitignore": "obj/\n", "obj/restored.json": "{}" });

  const result = runStaticAnalysisCheck({
    tool: "biome",
    rootDir: dir,
    mode: "enforcing",
    standardsDir: makeBiomeStandards(),
    env: { ...gitEnv, PATH: `${bin}:${gitEnv.PATH ?? ""}` },
  });

  assert.deepEqual(result.blockingFindings.map(({ file }) => file).sort(), [
    ":/obj/restored.json",
    "obj/tracked.json",
    "src/a.js",
  ]);
});
