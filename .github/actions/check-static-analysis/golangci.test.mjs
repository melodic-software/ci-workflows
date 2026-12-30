import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { initFixtureRepo, writeFiles, writePinnedTool, writeStandards } from "./git-fixture.mjs";
import { runStaticAnalysisCheck } from "./run.mjs";
import { resolveGolangciConfig } from "./tools/golangci.mjs";

const PRESET = "components/go-analysis/golangci-complexity.yml";
const REPOSITORY_PRESET = ".github/standards/go-analysis/golangci-complexity.yml";
const UNCHECKED_ERROR = "// finding errcheck Error return value is not checked\nfile.Close()";

const FAKE_GO_TOOLS = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");

const moduleDir = process.env.PWD;

function goFilesIn(packageDir) {
  return fs
    .readdirSync(packageDir)
    .filter((name) => name.endsWith(".go"))
    .map((name) => path.join(packageDir, name))
    .filter((file) => !fs.readFileSync(file, "utf8").startsWith("//go:build windows"));
}

function packageDirsUnder(dir) {
  const nested = fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !/^[._]/u.test(entry.name))
    .map((entry) => path.join(dir, entry.name))
    .filter((child) => !fs.existsSync(path.join(child, "go.mod")));
  return [
    ...(goFilesIn(dir).length > 0 ? [dir] : []),
    ...nested.flatMap(packageDirsUnder),
  ];
}

if (path.basename(process.argv[1]) === "go") {
  if (fs.existsSync(path.join(moduleDir, "go-list-fails"))) process.exit(1);
  process.stdout.write(packageDirsUnder(moduleDir).join("\\n"));
  process.exit(0);
}

const args = process.argv.slice(2);
const flag = (name, fallback) =>
  args.find((arg) => arg.startsWith(name + "="))?.slice(name.length + 1) ?? fallback;
const configDir = path.dirname(args[args.indexOf("--config") + 1]);
const packages = args.filter((arg) => arg.startsWith("./"));
fs.appendFileSync(
  process.env.FAKE_GOLANGCI_LOG,
  JSON.stringify({ moduleDir, packages }) + "\\n",
);

function capped(issues, key, limit) {
  const seen = new Map();
  return issues.filter((issue) => {
    seen.set(issue[key], (seen.get(issue[key]) ?? 0) + 1);
    return limit === 0 || seen.get(issue[key]) <= limit;
  });
}

function findingsIn(file) {
  const name = flag("--path-mode", "") === "abs" ? file : path.relative(configDir, file);
  const issues = [];
  let pending = [];
  let mapped = { name, offset: 0 };
  for (const [index, text] of fs.readFileSync(file, "utf8").split("\\n").entries()) {
    const finding = /^\\/\\/ finding (\\S+) (.+)$/u.exec(text);
    const directive = /^\\/\\/line (.+):(\\d+)$/u.exec(text);
    if (finding) {
      pending.push({ FromLinter: finding[1], Text: finding[2] });
    } else if (directive) {
      mapped = {
        name: path.resolve(path.dirname(file), directive[1]),
        offset: Number(directive[2]) - index - 2,
      };
    } else {
      const Pos = { Filename: mapped.name, Line: index + 1 + mapped.offset };
      issues.push(...pending.map((issue) => ({ ...issue, Pos, SourceLines: [text] })));
      pending = [];
    }
  }
  return issues;
}

function firstPerLine(issues) {
  const seen = new Set();
  return issues.filter(({ Pos }) => {
    const key = JSON.stringify(Pos);
    const isFirst = !seen.has(key);
    seen.add(key);
    return isFirst;
  });
}

const compiled = packages
  .flatMap((pattern) =>
    pattern === "./..." ? packageDirsUnder(moduleDir) : [path.join(moduleDir, pattern)],
  )
  .map(goFilesIn);
const found = compiled.flat().flatMap(findingsIn);
const compileErrors = found.filter(({ FromLinter }) => FromLinter === "typecheck");
const visible = compileErrors.length > 0 ? compileErrors : found;
const issues =
  flag("--uniq-by-line", "true") === "true" ? firstPerLine(visible) : visible;
const reported = capped(
  capped(issues, "Text", Number(flag("--max-same-issues", "3"))),
  "FromLinter",
  Number(flag("--max-issues-per-linter", "50")),
);
process.stdout.write(JSON.stringify({ Issues: reported }));
if (reported.length > 0) process.exit(1);
process.exit(compiled.some((files) => files.length === 0) ? 7 : 0);
`;

let fakeBin = "";
let standards = "";

before(() => {
  fakeBin = fs.mkdtempSync(path.join(os.tmpdir(), "sa-golangci-bin-"));
  fs.writeFileSync(path.join(fakeBin, "go"), FAKE_GO_TOOLS, { mode: 0o755 });
  writePinnedTool(fakeBin, "golangci", FAKE_GO_TOOLS);
  standards = fs.mkdtempSync(path.join(os.tmpdir(), "sa-go-std-"));
  writeStandards(standards, { [PRESET]: "version: '2'\n" });
});

after(() => {
  fs.rmSync(fakeBin, { recursive: true, force: true });
  fs.rmSync(standards, { recursive: true, force: true });
});

function applyChange(dir, gitEnv, changedFiles) {
  for (const [file, content] of Object.entries(changedFiles)) {
    if (content === null) fs.rmSync(path.join(dir, file));
    else writeFiles(dir, { [file]: content });
  }
  execFileSync("git", ["add", "-A"], { cwd: dir, env: gitEnv });
}

function golangciRun(baseFiles, changedFiles, rootOf = (dir) => dir) {
  const log = path.join(fakeBin, "scans.jsonl");
  fs.writeFileSync(log, "");
  const { dir, gitEnv } = initFixtureRepo(baseFiles);
  try {
    applyChange(dir, gitEnv, changedFiles);
    const rootDir = rootOf(dir);
    const result = runStaticAnalysisCheck({
      tool: "golangci",
      rootDir,
      mode: "auto",
      baseRef: "HEAD",
      standardsDir: standards,
      env: { ...gitEnv, FAKE_GOLANGCI_LOG: log, PATH: `${fakeBin}:${gitEnv.PATH || ""}` },
    });
    const baseScans = fs
      .readFileSync(log, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter(({ moduleDir }) => !moduleDir.startsWith(rootDir))
      .map(({ packages }) => packages);
    return { result, baseScans };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const golangciAfter = (...change) => golangciRun(...change).result;

const complexFunction = (complexity, name = "Step") =>
  `// finding gocyclo cyclomatic complexity ${String(complexity)} of func \`${name}\` is high (> 15)\nfunc ${name}() {}`;
const UNUSED = "// finding unused func Step is unused";
const GO_MOD = { "go.mod": "module example.com/demo\n" };

const blockedPaths = (result) => result.blockingFindings.map(({ file, code }) => [file, code]);

for (const [layout, moduleDir] of [
  ["a root module", ""],
  ["a nested module", "tools/statusline/"],
]) {
  test(`golangci blocks a new complex function in ${layout}`, () => {
    const file = `${moduleDir}internal/step.go`;
    const result = golangciAfter(
      { [`${moduleDir}go.mod`]: "module example.com/demo\n", [file]: "package internal\n" },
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

const withFunctions = (...functions) => `package main\n${functions.join("\n")}\n`;

for (const [change, current, before, now, risen] of [
  [
    "grew",
    withFunctions(complexFunction(31), complexFunction(20, "Other")),
    "Step was 30",
    "Step is 31",
    3,
  ],
  [
    "was renamed and grew",
    withFunctions(complexFunction(20, "Other"), complexFunction(31, "Renamed")),
    "Step was 30",
    "Renamed is 31",
    5,
  ],
  [
    "grew over the limit while another was simplified",
    withFunctions(complexFunction(30), complexFunction(21, "Third")),
    "Other was 20",
    "Third is 21",
    5,
  ],
]) {
  test(`golangci blocks only the old function that ${change}`, () => {
    const result = golangciAfter(
      { ...GO_MOD, "main.go": withFunctions(complexFunction(30), complexFunction(20, "Other")) },
      { "main.go": current },
    );
    assert.deepEqual(
      result.blockingFindings.map(({ line }) => line),
      [risen],
    );
    assert.ok(
      result.remedy.includes(`  main.go:${String(risen)} [gocyclo]: ${before} before, ${now} now`),
      result.remedy.join("\n"),
    );
  });
}

test("golangci passes old functions that swapped places, kept their value under a new name or got simpler", () => {
  const result = golangciAfter(
    { ...GO_MOD, "main.go": withFunctions(complexFunction(30), complexFunction(20, "Other")) },
    { "main.go": withFunctions(complexFunction(19, "Other"), complexFunction(30, "Renamed")) },
  );
  assert.equal(result.ok, true, result.remedy.join("\n"));
});

test("golangci blocks an old function that grew while it moved to another file", () => {
  const result = golangciAfter(
    { ...GO_MOD, "main.go": withFunctions(complexFunction(30)) },
    { "main.go": "package main\n", "part.go": withFunctions(complexFunction(31)) },
  );
  assert.ok(
    result.remedy.includes("  part.go:3 [gocyclo]: Step was 30 before, Step is 31 now"),
    result.remedy.join("\n"),
  );
});

test("golangci compares the cognitive complexity of a function with the base branch", () => {
  const withComplexity = (complexity) =>
    withFunctions(
      `// finding gocognit cognitive complexity ${String(complexity)} of func \`(*Tree).Walk\` is high (> 15)`,
    );
  const changeFrom30To = (complexity) =>
    golangciAfter(
      { ...GO_MOD, "main.go": withComplexity(30) },
      { "main.go": withComplexity(complexity) },
    );
  assert.equal(changeFrom30To(29).ok, true);
  assert.ok(
    changeFrom30To(31).remedy.includes(
      "  main.go:3 [gocognit]: (*Tree).Walk was 30 before, (*Tree).Walk is 31 now",
    ),
  );
});

for (const linter of ["gocyclo", "gocognit"]) {
  test(`golangci fails on a ${linter} finding whose value it cannot read`, () => {
    assert.throws(
      () =>
        golangciAfter(
          { ...GO_MOD, "main.go": "package main\n" },
          { "main.go": `package main\n// finding ${linter} Step is too complex\nfunc Step() {}\n` },
        ),
      /cannot read the function and its complexity.*Fix: .*Not a fix: /u,
    );
  });
}

test("golangci blocks the fourth identical finding in a file", () => {
  const withErrors = (count) => `package main\n${`${UNCHECKED_ERROR}\n`.repeat(count)}`;
  const result = golangciAfter(
    { "go.mod": "module example.com/demo\n", "main.go": withErrors(3) },
    { "main.go": withErrors(4) },
  );
  assert.equal(result.ok, false);
  assert.equal(result.blockingFindings.length, 4);
});

test("golangci passes more old findings than golangci-lint reports by default", () => {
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
  assert.equal(result.advisoryFindings.length, 60);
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

test("golangci counts every finding on a line that has several", () => {
  const complex = `package main\n${complexFunction(17)}\n`;
  const complexAndUnused = `package main\n${complexFunction(17).replace("\nfunc", `\n${UNUSED}\nfunc`)}\n`;
  const unused = `package main\n${UNUSED}\nfunc Step() {}\n`;

  const worse = golangciAfter({ ...GO_MOD, "main.go": complex }, { "main.go": complexAndUnused });
  assert.deepEqual(blockedPaths(worse), [["main.go", "unused"]]);

  const better = golangciAfter({ ...GO_MOD, "main.go": complexAndUnused }, { "main.go": unused });
  assert.equal(better.ok, true, better.remedy.join("\n"));
});

const EVERY_PACKAGE = ["./..."];

test("golangci does not scan the base branch when the head has no findings", () => {
  const { result, baseScans } = golangciRun(
    { ...GO_MOD, "main.go": `package main\n${complexFunction(21)}\n` },
    { "main.go": "package main\n" },
  );
  assert.equal(result.ok, true);
  assert.deepEqual(baseScans, []);
});

test("golangci scans only the changed packages and those with findings on the base branch", () => {
  const { result, baseScans } = golangciRun(
    {
      ...GO_MOD,
      "changed/a.go": "package changed\n",
      "clean/a.go": "package clean\n",
      "old/a.go": `package old\n${complexFunction(21)}\n`,
      "tools/go.mod": "module example.com/tools\n",
      "tools/a.go": "package tools\n",
    },
    { "changed/a.go": "package changed\n\n", "added/a.go": "package added\n" },
  );
  assert.equal(result.ok, true);
  assert.deepEqual(baseScans, [["./changed", "./old"]]);
});

test("golangci scans the whole base module before it blocks", () => {
  const { result, baseScans } = golangciRun(
    { ...GO_MOD, "a/a.go": `package a\n${complexFunction(21)}\n`, "b/b.go": "package b\n" },
    { "a/a.go": `package a\n${complexFunction(21)}\n${complexFunction(17)}\n` },
  );
  assert.deepEqual(blockedPaths(result), [
    ["a/a.go", "gocyclo"],
    ["a/a.go", "gocyclo"],
  ]);
  assert.deepEqual(baseScans, [["./a"], EVERY_PACKAGE]);
});

for (const [change, apply] of [
  ["edits", `package old\n\n`],
  ["deletes", null],
]) {
  test(`golangci blocks a new complex function when the change also ${change} a broken file that Go ignores`, () => {
    const file = "a/a.go";
    const old = `package a\n${complexFunction(21)}\n`;
    for (const ignored of ["_old/x.go", ".github/tools/x.go"]) {
      const result = golangciAfter(
        {
          ...GO_MOD,
          [file]: old,
          [ignored]: "package old\n// finding typecheck undefined: x\nvar broken = x\n",
        },
        { [file]: `${old}${complexFunction(17, "Added")}\n`, [ignored]: apply },
      );
      assert.deepEqual(blockedPaths(result), [
        [file, "gocyclo"],
        [file, "gocyclo"],
      ]);
    }
  });
}

test("golangci blocks a complex function moved out of a directory that Go ignores", () => {
  const content = `package a\n${complexFunction(21)}\n`;
  const result = golangciAfter(
    { ...GO_MOD, "a/a.go": "package a\n", "_old/x.go": content },
    { "_old/x.go": null, "a/x.go": content },
  );
  assert.deepEqual(blockedPaths(result), [["a/x.go", "gocyclo"]]);
});

test("golangci scans the whole base module when no compared package exists there for this platform", () => {
  const { result, baseScans } = golangciRun(
    {
      ...GO_MOD,
      "gen/a.go": `package gen\n//line ../old.tmpl:1\n${complexFunction(21)}\n`,
      "win/a.go": "//go:build windows\npackage win\n",
    },
    { "win/a.go": "//go:build windows\npackage win\n\n" },
  );
  assert.equal(result.ok, true, result.remedy.join("\n"));
  assert.deepEqual(baseScans, [EVERY_PACKAGE]);
});

test("golangci scans the whole base module when its packages cannot be listed", () => {
  const { result, baseScans } = golangciRun(
    { ...GO_MOD, "go-list-fails": "", "main.go": `package main\n${complexFunction(21)}\n` },
    { "main.go": `package main\n\n${complexFunction(21)}\n` },
  );
  assert.equal(result.ok, true);
  assert.deepEqual(baseScans, [EVERY_PACKAGE]);
});

const FILLER = Array.from({ length: 30 }, (_, i) => `const n${i} = ${i}\n`).join("");

test("golangci passes a renamed file and blocks what the rename adds", () => {
  const original = `package main\n${FILLER}${complexFunction(30)}\n`;
  const base = { ...GO_MOD, "old.go": original };

  const renamed = golangciAfter(base, { "old.go": null, "new.go": original });
  assert.equal(renamed.ok, true, renamed.remedy.join("\n"));

  const worse = golangciAfter(base, {
    "old.go": null,
    "new.go": `${original}${complexFunction(17, "Added")}\n`,
  });
  assert.ok(worse.remedy.includes("  new.go [gocyclo]: 1 before, 2 now"), worse.remedy.join("\n"));
});

test("golangci passes a function moved unchanged to its own file and blocks what is added beside it", () => {
  const base = { ...GO_MOD, "big.go": `package main\n${FILLER}${complexFunction(30, "Moved")}\n` };
  const moved = { "part.go": `package main\n${complexFunction(30, "Moved")}\n` };

  const split = golangciAfter(base, { "big.go": `package main\n${FILLER}`, ...moved });
  assert.equal(split.ok, true, split.remedy.join("\n"));

  const swapped = golangciAfter(base, {
    "big.go": `package main\n${FILLER}${complexFunction(17, "Added")}\n`,
    ...moved,
  });
  assert.deepEqual(blockedPaths(swapped), [["big.go", "gocyclo"]]);
});

test("golangci blocks a finding that the change causes in an unchanged file", () => {
  const result = golangciAfter(
    { ...GO_MOD, "gen.go": "package main\n", "main.go": "package main\n" },
    { "main.go": `package main\n//line gen.go:1\n${complexFunction(21)}\n` },
  );
  assert.deepEqual(blockedPaths(result), [["gen.go", "gocyclo"]]);
});

test("golangci fails on a finding outside its module", () => {
  assert.throws(
    () =>
      golangciAfter(
        { ...GO_MOD, "main.go": "package main\n" },
        { "main.go": `package main\n//line ../other.go:1\n${complexFunction(21)}\n` },
      ),
    /golangci reported .*other\.go, which is outside the module in \./u,
  );
});

test("golangci does not block a change that makes the base branch compile", () => {
  const broken = "// finding typecheck undefined: x\nvar broken = x\n";
  const old = `package main\n${complexFunction(21)}\n`;
  const base = { ...GO_MOD, "main.go": `${old}${broken}` };
  assert.equal(golangciAfter(base, { "main.go": old }).ok, true);

  const worse = golangciAfter(base, { "main.go": `${old}${broken}${broken}` });
  assert.deepEqual(
    new Set(blockedPaths(worse).flat()),
    new Set(["main.go", "typecheck/undefined"]),
  );
});

test("golangci keeps a finding in a fixtures directory advisory", () => {
  const result = golangciAfter(
    { ...GO_MOD, "main.go": "package main\n" },
    { "main.go": "package main\n\n", "fixtures/bad.go": `package bad\n${complexFunction(21)}\n` },
  );
  assert.equal(result.ok, true);
  assert.equal(result.advisoryFindings.length, 1);
});

test("golangci names files relative to a root reached through a symbolic link", () => {
  const linkParent = fs.mkdtempSync(path.join(os.tmpdir(), "sa-go-link-"));
  try {
    const result = golangciAfter(
      { ...GO_MOD, "main.go": "package main\n" },
      { "main.go": `package main\n${complexFunction(21)}\n` },
      (dir) => {
        const link = path.join(linkParent, "root");
        fs.symlinkSync(dir, link);
        return link;
      },
    );
    assert.deepEqual(blockedPaths(result), [["main.go", "gocyclo"]]);
  } finally {
    fs.rmSync(linkParent, { recursive: true, force: true });
  }
});

test("golangci takes its preset from standards, not from a copy in the repository", () => {
  const { dir } = initFixtureRepo({
    [REPOSITORY_PRESET]: "version: '2'\nlinters:\n  default: none\n",
    ".golangci.yml": "version: '2'\n",
  });
  try {
    assert.equal(resolveGolangciConfig(dir, standards), path.join(standards, PRESET));
    assert.equal(resolveGolangciConfig(dir, ""), path.join(dir, ".golangci.yml"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("golangci fails when standardsDir is given without its shared preset, and falls back to the repository when omitted", (t) => {
  const { dir } = initFixtureRepo({ ".golangci.yaml": "" });
  const presetless = fs.mkdtempSync(path.join(os.tmpdir(), "sa-presetless-"));
  t.after(() => {
    for (const folder of [dir, presetless]) fs.rmSync(folder, { recursive: true, force: true });
  });
  writeFiles(presetless, { ".golangci.yml": "" });
  assert.throws(
    () => resolveGolangciConfig(dir, presetless),
    /components\/go-analysis\/golangci-complexity\.yml/u,
  );
  assert.equal(resolveGolangciConfig(dir, ""), path.join(dir, ".golangci.yaml"));
  fs.rmSync(path.join(dir, ".golangci.yaml"));
  assert.equal(resolveGolangciConfig(dir, ""), "");
});
