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
const TAB_INDENTED = "export function b() {\n\tconsole.log(1)\n}\n";

function setUp(t, files, worktree) {
  const standardsDir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-biome-live-"));
  writeFiles(standardsDir, { "components/biome/biome.json": LIVE_RULES });
  const { dir: clone, gitEnv } = initFixtureRepo(files);
  const dir = path.join(clone, worktree ?? ".");
  if (worktree) {
    execFileSync("git", ["worktree", "add", "-q", worktree], { cwd: clone, env: gitEnv });
  }
  t.after(() => {
    fs.rmSync(clone, { recursive: true, force: true });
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
  const runFormatFix = (findings) => {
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
  };
  return { check, runFormatFix };
}

const describe = (findings) => findings.map(({ file, code }) => `${file} ${code}`).sort();

for (const prefix of ["./", ""]) {
  test(`the live standards rules win over an older synced copy that biome.jsonc extends as ${prefix}${SYNCED_COPY}`, (t) => {
    const { check, runFormatFix } = setUp(t, {
      "biome.jsonc": `{
  // the shared rules, then our own
  "extends": ["${prefix}${SYNCED_COPY}", "${prefix}config/own.json"],
  "linter": { "rules": { "suspicious": { "noConsole": "off" } } }
}
`,
      "config/own.json":
        '{ "root": false, "javascript": { "formatter": { "semicolons": "asNeeded" } } }\n',
      [SYNCED_COPY]: OLDER_COPY,
      "src/a.js": "debugger\n",
      "src/b.js": TAB_INDENTED,
    });

    const findings = check();

    assert.deepEqual(describe(findings), [
      "src/a.js lint/suspicious/noDebugger",
      "src/b.js format",
    ]);
    runFormatFix(findings);
    assert.deepEqual(describe(check()), ["src/a.js lint/suspicious/noDebugger"]);
  });
}

test("a synced copy without a live counterpart still applies", (t) => {
  const retired = ".github/standards/biome/retired.json";
  const { check, runFormatFix } = setUp(t, {
    "biome.json": JSON.stringify({
      extends: [`./${SYNCED_COPY}`, `./${retired}`],
      files: { includes: ["./src/**", "!**/it's generated.js"] },
    }),
    [SYNCED_COPY]: OLDER_COPY,
    [retired]: JSON.stringify({ root: false, ...rules("suspicious", { noDebugger: "off" }) }),
    "src/a.js": "debugger;\n",
    "src/b.js": TAB_INDENTED,
    "src/it's generated.js": TAB_INDENTED,
  });

  const findings = check();

  assert.deepEqual(describe(findings), ["src/b.js format", "src/b.js lint/suspicious/noConsole"]);
  runFormatFix(findings);
  assert.deepEqual(describe(check()), ["src/b.js lint/suspicious/noConsole"]);
});

for (const worktree of [undefined, ".claude/worktrees/task"]) {
  test(`the printed format fix works in ${worktree ? "a worktree inside the main checkout" : "a normal clone"}`, (t) => {
    const { check, runFormatFix } = setUp(
      t,
      {
        ".gitignore": ".claude/worktrees/\n",
        "biome.json": JSON.stringify({ extends: [`./${SYNCED_COPY}`] }),
        [SYNCED_COPY]: OLDER_COPY,
        "src/b.js": "export function b() {\n\treturn 1;\n}\n",
      },
      worktree,
    );

    const findings = check();

    assert.deepEqual(describe(findings), ["src/b.js format"]);
    runFormatFix(findings);
    assert.deepEqual(check(), []);
  });
}

test("a package file that the root file extends next to the synced copy still applies", (t) => {
  const { check, runFormatFix } = setUp(t, {
    "biome.json": JSON.stringify({
      extends: [`./${SYNCED_COPY}`, "@example/biome-config/biome.json"],
    }),
    [SYNCED_COPY]: OLDER_COPY,
    "node_modules/@example/biome-config/package.json": '{ "name": "@example/biome-config" }',
    "node_modules/@example/biome-config/biome.json": JSON.stringify({
      root: false,
      ...rules("suspicious", { noConsole: "off" }),
    }),
    "src/a.js": "debugger;\n",
    "src/b.js": TAB_INDENTED,
  });

  const findings = check();

  assert.deepEqual(describe(findings), ["src/a.js lint/suspicious/noDebugger", "src/b.js format"]);
  runFormatFix(findings);
  assert.deepEqual(describe(check()), ["src/a.js lint/suspicious/noDebugger"]);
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

test("a root file whose includes start with an exclusion, so that Biome reads no file, is reported", (t) => {
  const { check } = setUp(t, {
    "biome.json": JSON.stringify({ files: { includes: ["!generated"] } }),
    "src/a.js": "debugger;\n",
  });

  assert.deepEqual(describe(check()), ["biome.json lint/suspicious/noBiomeFirstException"]);
});

for (const [malformed, error] of [
  [[5, `./${SYNCED_COPY}`], /expected a string, but received a number/u],
  [`./${SYNCED_COPY}`, /`extends` field must be/u],
]) {
  test(`Biome reports the malformed extends ${JSON.stringify(malformed)}`, (t) => {
    const { check } = setUp(t, {
      "biome.json": JSON.stringify({ extends: malformed }),
      [SYNCED_COPY]: LIVE_RULES,
      "src/a.js": "debugger;\n",
    });

    assert.throws(check, error);
  });
}
