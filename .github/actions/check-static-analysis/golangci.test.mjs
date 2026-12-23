import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { initFixtureRepo, writeFiles } from "./git-fixture.mjs";
import { runStaticAnalysisCheck } from "./run.mjs";
import { resolveGolangciConfig } from "./tools/golangci.mjs";

const SYNCED_CONFIG = ".github/standards/go-analysis/golangci-complexity.yml";
const UNCHECKED_ERROR =
  "// finding errcheck Error return value is not checked\nfile.Close()";

const FAKE_GOLANGCI = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");

const args = process.argv.slice(2);
const flag = (name, fallback) =>
  args.find((arg) => arg.startsWith(name + "="))?.slice(name.length + 1) ?? fallback;
const configDir = path.dirname(args[args.indexOf("--config") + 1]);

function goFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      return fs.existsSync(path.join(full, "go.mod")) ? [] : goFiles(full);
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

const found = goFiles(process.env.PWD).flatMap(findingsIn);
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

function applyChange(dir, gitEnv, changedFiles) {
  for (const [file, content] of Object.entries(changedFiles)) {
    if (content === null) fs.rmSync(path.join(dir, file));
    else writeFiles(dir, { [file]: content });
  }
  execFileSync("git", ["add", "-A"], { cwd: dir, env: gitEnv });
}

function golangciAfter(baseFiles, changedFiles, rootOf = (dir) => dir) {
  const { dir, gitEnv } = initFixtureRepo({
    [SYNCED_CONFIG]: "version: '2'\n",
    ...baseFiles,
  });
  try {
    applyChange(dir, gitEnv, changedFiles);
    return runStaticAnalysisCheck({
      tool: "golangci",
      rootDir: rootOf(dir),
      mode: "auto",
      baseRef: "HEAD",
      env: { ...gitEnv, PATH: `${fakeBin}:${gitEnv.PATH || ""}` },
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const complexFunction = (complexity, name = "Step") =>
  `// finding gocyclo cyclomatic complexity ${String(complexity)} of func \`${name}\` is high (> 15)\nfunc ${name}() {}`;
const UNUSED = "// finding unused func Step is unused";
const GO_MOD = { "go.mod": "module example.com/demo\n" };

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

  const worse = golangciAfter(
    { ...GO_MOD, "main.go": complex },
    { "main.go": complexAndUnused },
  );
  assert.deepEqual(blockedPaths(worse), [["main.go", "unused"]]);

  const better = golangciAfter(
    { ...GO_MOD, "main.go": complexAndUnused },
    { "main.go": unused },
  );
  assert.equal(better.ok, true, better.remedy.join("\n"));
});

const FILLER = Array.from(
  { length: 30 },
  (_, i) => `const n${i} = ${i}\n`,
).join("");

test("golangci passes a renamed file and blocks what the rename adds", () => {
  const original = `package main\n${FILLER}${complexFunction(30)}\n`;
  const base = { ...GO_MOD, "old.go": original };

  const renamed = golangciAfter(base, { "old.go": null, "new.go": original });
  assert.equal(renamed.ok, true, renamed.remedy.join("\n"));

  const worse = golangciAfter(base, {
    "old.go": null,
    "new.go": `${original}${complexFunction(17, "Added")}\n`,
  });
  assert.ok(
    worse.remedy.includes("  new.go [gocyclo]: 1 before, 2 now"),
    worse.remedy.join("\n"),
  );
});

test("golangci passes a function moved unchanged to its own file and blocks what is added beside it", () => {
  const base = {
    ...GO_MOD,
    "big.go": `package main\n${FILLER}${complexFunction(30, "Moved")}\n`,
  };
  const moved = {
    "part.go": `package main\n${complexFunction(30, "Moved")}\n`,
  };

  const split = golangciAfter(base, {
    "big.go": `package main\n${FILLER}`,
    ...moved,
  });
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
        {
          "main.go": `package main\n//line ../other.go:1\n${complexFunction(21)}\n`,
        },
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
    {
      "main.go": "package main\n\n",
      "fixtures/bad.go": `package bad\n${complexFunction(21)}\n`,
    },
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
