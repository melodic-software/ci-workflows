import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { initFixtureRepo, writeFiles } from "./git-fixture.mjs";
import { runStaticAnalysisCheck } from "./run.mjs";
import { resolveGolangciConfig } from "./tools/golangci.mjs";

const SYNCED_CONFIG = ".github/standards/go-analysis/golangci-complexity.yml";
const UNCHECKED_ERROR = "// finding errcheck Error return value is not checked";

const FAKE_GOLANGCI = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");

const args = process.argv.slice(2);
const flag = (name, fallback) =>
  args.find((arg) => arg.startsWith(name + "="))?.slice(name.length + 1) ?? fallback;
const configDir = path.dirname(args[args.indexOf("--config") + 1]);
const targets = args.filter((arg) => arg === "." || arg.startsWith("./"));

function goFiles(dir, recursive) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const nestedModule = fs.existsSync(path.join(full, "go.mod"));
      return recursive && !nestedModule ? goFiles(full, true) : [];
    }
    return entry.name.endsWith(".go") ? [full] : [];
  });
}

function capped(issues, key, limit) {
  const seen = new Map();
  return issues.filter((issue) => {
    seen.set(issue[key], (seen.get(issue[key]) ?? 0) + 1);
    return limit === 0 || seen.get(issue[key]) <= limit;
  });
}

const issues = targets
  .flatMap((target) =>
    target === "./..." ? goFiles(process.cwd(), true) : goFiles(path.resolve(target), false),
  )
  .flatMap((file) =>
    fs.readFileSync(file, "utf8").split("\\n").flatMap((text, index) => {
      const match = /^\\/\\/ finding (\\S+) (.+)$/u.exec(text);
      if (!match) return [];
      const name =
        flag("--path-mode", "") === "abs" ? file : path.relative(configDir, file);
      return [{ FromLinter: match[1], Text: match[2], Pos: { Filename: name, Line: index + 1 } }];
    }),
  );
const reported = capped(
  capped(issues, "Text", Number(flag("--max-same-issues", "3"))),
  "FromLinter",
  Number(flag("--max-issues-per-linter", "50")),
);
process.stdout.write(JSON.stringify({ Issues: reported }));
process.exit(reported.length > 0 ? 1 : 0);
`;

let fakeBin = "";

before(() => {
  fakeBin = fs.mkdtempSync(path.join(os.tmpdir(), "sa-golangci-bin-"));
  fs.writeFileSync(path.join(fakeBin, "golangci-lint"), FAKE_GOLANGCI, {
    mode: 0o755,
  });
});

after(() => {
  fs.rmSync(fakeBin, { recursive: true, force: true });
});

function golangciAfter(baseFiles, changedFiles) {
  const { dir, gitEnv } = initFixtureRepo({
    [SYNCED_CONFIG]: "version: '2'\n",
    ...baseFiles,
  });
  try {
    writeFiles(dir, changedFiles);
    return runStaticAnalysisCheck({
      tool: "golangci",
      rootDir: dir,
      mode: "auto",
      baseRef: "HEAD",
      env: { ...gitEnv, PATH: `${fakeBin}:${gitEnv.PATH || ""}` },
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const complexFunction = (complexity) =>
  `// finding gocyclo cyclomatic complexity ${String(complexity)} of func \`Step\` is high (> 15)`;

const blockedPaths = (result) =>
  result.blockingFindings.map(({ file, code }) => [file, code]);

for (const [layout, moduleDir] of [
  ["a root module", ""],
  ["a nested module", "tools/statusline/"],
]) {
  test(`golangci blocks a new complex function in ${layout}`, () => {
    const file = `${moduleDir}internal/step.go`;
    const result = golangciAfter(
      {
        [`${moduleDir}go.mod`]: "module example.com/demo\n",
        [file]: "package internal\n",
      },
      { [file]: `package internal\n${complexFunction(17)}\n` },
    );
    assert.equal(result.ok, false);
    assert.deepEqual(blockedPaths(result), [[file, "gocyclo"]]);
    assert.ok(
      result.remedy.includes(`  ${file} [gocyclo]: 0 before, 1 now`),
      result.remedy.join("\n"),
    );
  });

  test(`golangci passes ${layout} whose old finding moved and changed its measured value`, () => {
    const file = `${moduleDir}internal/step.go`;
    const result = golangciAfter(
      {
        [`${moduleDir}go.mod`]: "module example.com/demo\n",
        [file]: `package internal\n${complexFunction(30)}\n`,
      },
      { [file]: `package internal\n\n\n${complexFunction(20)}\n` },
    );
    assert.equal(result.ok, true);
    assert.equal(result.advisoryFindings.length, 1);
  });
}

test("golangci blocks the fourth identical finding in a file", () => {
  const withErrors = (count) =>
    `package main\n${`${UNCHECKED_ERROR}\n`.repeat(count)}`;
  const result = golangciAfter(
    { "go.mod": "module example.com/demo\n", "main.go": withErrors(3) },
    { "main.go": withErrors(4) },
  );
  assert.equal(result.ok, false);
  assert.equal(result.blockingFindings.length, 4);
});

test("golangci passes old findings in one touched package of many", () => {
  const packages = Object.fromEntries(
    Array.from({ length: 60 }, (_, index) => [
      `pkg${String(index).padStart(2, "0")}/a.go`,
      `package a\n${UNCHECKED_ERROR}\n`,
    ]),
  );
  const result = golangciAfter(
    { "go.mod": "module example.com/demo\n", ...packages },
    { "pkg59/a.go": `package a\n\n${UNCHECKED_ERROR}\n` },
  );
  assert.equal(result.ok, true);
  assert.equal(result.advisoryFindings.length, 1);
});

test("golangci scans a changed file only in its nearest module", () => {
  const result = golangciAfter(
    {
      "go.mod": "module example.com/demo\n",
      "main.go": "package main\n",
      "a/go.mod": "module example.com/demo/a\n",
      "a/a.go": "package a\n",
    },
    { "a/a.go": `package a\n${complexFunction(17)}\n` },
  );
  assert.deepEqual(blockedPaths(result), [["a/a.go", "gocyclo"]]);
});

test("golangci prefers the synced complexity config over the downloaded standards copy", () => {
  const { dir } = initFixtureRepo({ [SYNCED_CONFIG]: "version: '2'\n" });
  const standardsDir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-go-std-"));
  const standardsConfig = "components/go-analysis/golangci-complexity.yml";
  try {
    writeFiles(standardsDir, { [standardsConfig]: "version: '2'\n" });
    assert.equal(
      resolveGolangciConfig(dir, standardsDir),
      path.join(dir, SYNCED_CONFIG),
    );
    fs.rmSync(path.join(dir, SYNCED_CONFIG));
    assert.equal(
      resolveGolangciConfig(dir, standardsDir),
      path.join(standardsDir, standardsConfig),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(standardsDir, { recursive: true, force: true });
  }
});
