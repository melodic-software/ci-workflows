import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { initFixtureRepo, writeFiles } from "./git-fixture.mjs";
import { runStaticAnalysisCheck } from "./run.mjs";
import { resolveBiomeInvocation } from "./tools/biome.mjs";

const rules = (group, settings) => ({ linter: { rules: { [group]: settings } } });

const UNFORMATTED_JSON = { json: { formatter: { enabled: false } } };
const LIVE_RULES = JSON.stringify({
  root: false,
  ...rules("suspicious", { noConsole: "error", noDebugger: "error" }),
  formatter: { indentStyle: "space" },
  ...UNFORMATTED_JSON,
});
const OLDER_COPY = JSON.stringify({
  root: false,
  ...rules("suspicious", { noConsole: "off", noDebugger: "off" }),
  formatter: { indentStyle: "tab" },
  ...UNFORMATTED_JSON,
});
const SYNCED_COPY = ".github/standards/biome/biome.json";

function setUp(t, files) {
  const standardsDir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-biome-live-"));
  writeFiles(standardsDir, { "components/biome/biome.json": LIVE_RULES });
  const { dir, gitEnv } = initFixtureRepo(files);
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(standardsDir, { recursive: true, force: true });
  });
  const check = () =>
    runStaticAnalysisCheck({
      tool: "biome",
      rootDir: dir,
      mode: "enforcing",
      standardsDir,
      env: gitEnv,
    }).blockingFindings;
  return { dir, gitEnv, standardsDir, check };
}

const describe = (findings) => findings.map(({ file, code }) => `${file} ${code}`).sort();

for (const entry of [`./${SYNCED_COPY}`, SYNCED_COPY]) {
  test(`the live standards rules win over an older synced copy that biome.jsonc extends as ${entry}`, (t) => {
    const { dir, gitEnv, standardsDir, check } = setUp(t, {
      "biome.jsonc": `{
  // the shared rules, then our own
  "extends": ["${entry}", "./config/own.json"],
  "linter": { "rules": { "suspicious": { "noConsole": "off" } } }
}
`,
      "config/own.json":
        '{ "root": false, "javascript": { "formatter": { "semicolons": "asNeeded" } } }\n',
      [SYNCED_COPY]: OLDER_COPY,
      "src/a.js": "debugger\n",
      "src/b.js": "export function b() {\n\tconsole.log(1)\n}\n",
    });

    const findings = check();

    assert.deepEqual(describe(findings), [
      "src/a.js lint/suspicious/noDebugger",
      "src/b.js format",
    ]);

    const [biome] = resolveBiomeInvocation(dir, standardsDir, gitEnv).cmd;
    const [, fix] = /`(.*)`/u.exec(findings.find(({ code }) => code === "format")?.message) ?? [];
    execFileSync("bash", ["-ec", fix], {
      cwd: dir,
      env: {
        ...gitEnv,
        PATH: [path.dirname(biome), gitEnv.PATH].join(path.delimiter),
        STANDARDS_DIR: standardsDir,
      },
    });
    assert.deepEqual(describe(check()), ["src/a.js lint/suspicious/noDebugger"]);
  });
}

test("a synced copy without a live counterpart still applies", (t) => {
  const retired = ".github/standards/biome/retired.json";
  const { check } = setUp(t, {
    "biome.json": JSON.stringify({
      extends: [`./${SYNCED_COPY}`, `./${retired}`],
    }),
    [SYNCED_COPY]: OLDER_COPY,
    [retired]: JSON.stringify({ root: false, ...rules("suspicious", { noDebugger: "off" }) }),
    "src/a.js": "debugger;\nconsole.log(1);\n",
  });

  assert.deepEqual(describe(check()), ["src/a.js lint/suspicious/noConsole"]);
});

test("a root file may extend the synced copy and start its includes with **", (t) => {
  const { check } = setUp(t, {
    "biome.json": JSON.stringify({
      extends: [`./${SYNCED_COPY}`],
      files: { includes: ["**", "!generated"] },
      overrides: [{ includes: ["scripts/**"], ...rules("suspicious", { noConsole: "off" }) }],
    }),
    [SYNCED_COPY]: LIVE_RULES,
    "generated/a.js": "debugger;\n",
    "scripts/a.js": "console.log(1);\n",
    "src/a.js": "debugger;\n",
  });

  assert.deepEqual(describe(check()), ["src/a.js lint/suspicious/noDebugger"]);
});
