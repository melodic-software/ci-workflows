import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { writeBiomeStandards } from "./biome-fixture.mjs";
import {
  initFixtureRepo,
  runProbe,
  writeFiles,
  writePinnedTool,
  writeStandards,
} from "./git-fixture.mjs";
import { runStaticAnalysisCheck } from "./run.mjs";
import { HADOLINT } from "./tools/hadolint.mjs";
import { resolvePinnedTool, resolveUvTool } from "./tools/pinned-tool.mjs";
import { TOOL_PINS } from "./tools/tool-adapters.mjs";

const PIN = { binary: "demo-lint", version: "1.38.0" };
const PINNED_COMMAND = ["uvx", "demo-lint@1.38.0"];
const REPORTS_NOTHING = "#!/usr/bin/env bash\nprintf '[]'\n";

function makeBin(t) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "sa-pinned-bin-"));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  return bin;
}

function writeScript(bin, name, body) {
  fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
}

function captureLog(t, run) {
  const lines = [];
  const { mock } = t.mock.method(process.stderr, "write", (text) => lines.push(text));
  try {
    return { result: run(), log: lines.join("") };
  } finally {
    mock.restore();
  }
}

for (const { name, body, command, log } of [
  {
    name: "has the pinned version",
    body: "echo demo-lint 1.38.0",
    command: ["demo-lint"],
    log: "demo-lint: using 1.38.0 from PATH\n",
  },
  {
    name: "has another version",
    body: "echo demo-lint 1.37.0",
    command: PINNED_COMMAND,
    log: "demo-lint: using the pinned 1.38.0 (uvx demo-lint@1.38.0); PATH has 1.37.0\n",
  },
  {
    name: "has a longer version that starts with the pin",
    body: "echo demo-lint 1.38.0.1",
    command: PINNED_COMMAND,
    log: "demo-lint: using the pinned 1.38.0 (uvx demo-lint@1.38.0); PATH has 1.38.0.1\n",
  },
  {
    name: "has a pre-release of the pin",
    body: "echo demo-lint 1.38.0-rc.1",
    command: PINNED_COMMAND,
    log: "demo-lint: using the pinned 1.38.0 (uvx demo-lint@1.38.0); PATH has 1.38.0-rc.1\n",
  },
  {
    name: "has a later build of the pin",
    body: "echo demo-lint 1.38.0+45",
    command: PINNED_COMMAND,
    log: "demo-lint: using the pinned 1.38.0 (uvx demo-lint@1.38.0); PATH has 1.38.0+45\n",
  },
  {
    name: "has a tool that prints no version",
    body: "echo demo-lint",
    command: PINNED_COMMAND,
    log: "demo-lint: using the pinned 1.38.0 (uvx demo-lint@1.38.0); PATH has one with an unreadable version\n",
  },
  {
    name: "has no such tool",
    command: PINNED_COMMAND,
    log: "demo-lint: using the pinned 1.38.0 (uvx demo-lint@1.38.0); PATH has no such tool\n",
  },
]) {
  test(`the resolved command is ${command.join(" ")} when PATH ${name}`, (t) => {
    const bin = makeBin(t);
    writeScript(bin, "uvx", "");
    if (body) writeScript(bin, PIN.binary, body);
    const { result, log: written } = captureLog(t, () => resolveUvTool(PIN, { PATH: bin }));
    assert.deepEqual(result, command);
    assert.equal(written, log);
  });
}

test("a tool that its Python package names otherwise is run from that package", (t) => {
  const bin = makeBin(t);
  writeScript(bin, "uvx", "");
  assert.deepEqual(resolveUvTool({ ...PIN, uvPackage: "demo-kit" }, { PATH: bin }), [
    "uvx",
    "--from",
    "demo-kit==1.38.0",
    "demo-lint",
  ]);
});

test("a tool whose version command fails is not trusted for the version it prints", (t) => {
  const bin = makeBin(t);
  writeScript(bin, "uvx", "");
  writeScript(bin, PIN.binary, "echo demo-lint 1.38.0; exit 1");
  assert.deepEqual(resolveUvTool(PIN, { PATH: bin }), PINNED_COMMAND);
});

test("without uvx, another version on PATH fails and says which version to install", (t) => {
  const bin = makeBin(t);
  writeScript(bin, PIN.binary, "echo demo-lint 1.37.0");
  assert.throws(
    () => resolveUvTool(PIN, { PATH: bin }),
    /^Error: demo-lint 1\.38\.0 is needed, but PATH has 1\.37\.0\. Fix: install demo-lint 1\.38\.0 /u,
  );
});

for (const { pin, output } of [
  {
    pin: { binary: "golangci-lint", version: "2.16.0" },
    output: "golangci-lint has version 2.16.0 built with go1.27.4 from 4142a21e",
  },
  { pin: HADOLINT, output: `Haskell Dockerfile Linter ${HADOLINT.version}` },
  { pin: HADOLINT, output: `Haskell Dockerfile Linter ${HADOLINT.version}-no-git` },
  {
    pin: { binary: "osv-scanner", version: "2.8.0" },
    output: "osv-scanner version: 2.8.0\nosv-scalibr version: 0.5.3",
  },
]) {
  test(`${JSON.stringify(output)} is the pinned ${pin.binary}`, (t) => {
    const bin = makeBin(t);
    writeScript(bin, pin.binary, `echo '${output}'`);
    assert.deepEqual(
      resolvePinnedTool(pin, { PATH: bin }, () => undefined),
      [pin.binary],
    );
  });
}

for (const [tool, { binary }] of Object.entries(TOOL_PINS)) {
  test(`${tool} does not check with another version that is on PATH`, (t) => {
    const { dir, gitEnv } = initFixtureRepo({
      Dockerfile: "FROM scratch\n",
      "a.gd": "extends Node\n",
      "a.go": "package a\n",
      "a.mjs": "export const a = 1;\n",
      "a.py": "A = 1\n",
      "a.sql": "SELECT 1;\n",
      "a.toml": "a = 1\n",
      "a.yml": "a: 1\n",
      "go.mod": "module example.com/a\n",
      "package.json": "{}\n",
      "package-lock.json": "{}\n",
    });
    const bin = makeBin(t);
    writeFiles(bin, {
      ".hadolint.yaml": "",
      ".yamllint.yaml": "",
      "components/ast-grep/sgconfig.yaml": "",
      "components/go-analysis/golangci-complexity.yml": "version: '2'\n",
      "components/ty/ty.toml": "",
    });
    writeBiomeStandards(bin);
    const calls = path.join(bin, "calls");
    writeScript(bin, binary, `echo "$*" >>'${calls}'; echo 0.0.1`);
    for (const installer of ["curl", "npm", "uvx"]) writeScript(bin, installer, "exit 1");
    const env = {
      ...gitEnv,
      AUTOMATION_SA_TOOLS_CACHE_DIR: "",
      OSV_CACHE_DIR: "",
      PATH: `${bin}:${gitEnv.PATH ?? ""}`,
      RUNNER_TEMP: bin,
    };

    assert.throws(() =>
      runStaticAnalysisCheck({ tool, rootDir: dir, mode: "enforcing", standardsDir: bin, env }),
    );
    assert.match(fs.readFileSync(calls, "utf8"), /^(?:--version\n)+$/u);
  });
}

test("hadolint with another version on PATH fails and says which version to install", (t) => {
  const { dir, gitEnv } = initFixtureRepo({ Dockerfile: "FROM scratch\n" });
  const bin = makeBin(t);
  writeStandards(bin, { ".hadolint.yaml": "" });
  const env = { ...gitEnv, PATH: `${bin}:${gitEnv.PATH ?? ""}` };
  const check = () =>
    runStaticAnalysisCheck({
      tool: "hadolint",
      rootDir: dir,
      mode: "enforcing",
      standardsDir: bin,
      env,
    });

  writeScript(bin, "hadolint", "echo Haskell Dockerfile Linter 2.0.0");
  assert.throws(
    check,
    /hadolint \S+ is needed, but PATH has 2\.0\.0\. Fix: install hadolint \S+ and put it first on PATH\. Not a fix: /u,
  );

  writePinnedTool(bin, "hadolint", REPORTS_NOTHING);
  assert.equal(check().ok, true);
});

function makeProbe(t, { files, tools }) {
  const { dir, gitEnv } = initFixtureRepo(files);
  const bin = makeBin(t);
  const env = { ...gitEnv, PATH: `${bin}:${gitEnv.PATH ?? ""}`, TOOLS_LIST: tools };
  const probe = () => runProbe(dir, env).match(/^needs-(?:uv|hadolint|sqruff)=.*$/gmu);
  return { bin, probe };
}

test("the probe asks for uv, hadolint and sqruff when PATH has other versions of the tools", (t) => {
  const { bin, probe } = makeProbe(t, {
    files: { Dockerfile: "FROM scratch\n", "a.gd": "\n", "a.sql": "\n" },
    tools: "gdscript,hadolint,sqruff",
  });

  writeScript(bin, "hadolint", "echo Haskell Dockerfile Linter 2.0.0");
  writeScript(bin, "gdlint", "echo gdlint 1.0.0");
  writeScript(bin, "sqruff", "echo sqruff 0.1.0");
  assert.deepEqual(probe(), ["needs-uv=true", "needs-hadolint=true", "needs-sqruff=true"]);

  writePinnedTool(bin, "hadolint", REPORTS_NOTHING);
  writePinnedTool(bin, "gdscript", REPORTS_NOTHING);
  writePinnedTool(bin, "sqruff", REPORTS_NOTHING);
  assert.deepEqual(probe(), ["needs-uv=false", "needs-hadolint=false", "needs-sqruff=false"]);
});

test("the probe asks for uv for every kind of file that a Python tool judges, and for no other", (t) => {
  const uvToolsByFile = {
    "nested/a.py": ["ruff", "ty"],
    "nested/a.pyi": ["ruff", "ty"],
    "nested/a.ipynb": ["ruff"],
  };
  for (const [file, uvTools] of Object.entries(uvToolsByFile)) {
    for (const tool of ["ruff", "ty"]) {
      const { bin, probe } = makeProbe(t, { files: { [file]: "\n" }, tools: tool });
      writeScript(bin, tool, `echo ${tool} 0.0.1`);
      assert.equal(
        probe()[0],
        `needs-uv=${String(uvTools.includes(tool))}`,
        `${tool} with ${file}`,
      );
    }
  }
});

test("an npm tool in node_modules/.bin is recognized by its package, without starting it", (t) => {
  const installed = path.join(makeBin(t), "node_modules");
  const bin = path.join(installed, ".bin");
  const pin = { ...PIN, npmPackage: "@demo/lint" };
  const install = (version) =>
    writeFiles(installed, { "@demo/lint/package.json": JSON.stringify({ version }) });
  fs.mkdirSync(bin, { recursive: true });
  writeScript(bin, "demo-lint", "echo started >&2; exit 1");
  const resolve = () => resolvePinnedTool(pin, { PATH: bin }, () => PINNED_COMMAND);
  install("1.38.0");
  assert.deepEqual(captureLog(t, resolve).result, ["demo-lint"]);
  install("1.37.0");
  assert.deepEqual(captureLog(t, resolve).result, PINNED_COMMAND);
});

function describePlannedTest(t, { tool, installed }) {
  const bin = makeBin(t);
  if (installed) writePinnedTool(bin, tool, `#!${process.execPath}\n`);
  const { CI: _ci, ...env } = process.env;
  const fixture = JSON.stringify(path.join(import.meta.dirname, "git-fixture.mjs"));
  const script = `import { withTool } from ${fixture}; console.log(JSON.stringify(withTool("${tool}")));`;
  const { stdout, stderr } = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8",
    env: { ...env, PATH: bin },
  });
  assert.notEqual(stdout, "", stderr);
  return JSON.parse(stdout);
}

test("a test of a real tool is skipped only where neither the pinned tool nor uvx runs", (t) => {
  assert.deepEqual(describePlannedTest(t, { tool: "tombi", installed: false }), {
    skip: `this computer cannot run tombi ${TOOL_PINS.tombi.version}`,
  });
  assert.deepEqual(describePlannedTest(t, { tool: "tombi", installed: true }), { skip: false });
  assert.deepEqual(describePlannedTest(t, { tool: "biome", installed: false }), {});
});
