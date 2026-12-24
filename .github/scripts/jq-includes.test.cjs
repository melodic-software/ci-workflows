"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const repositoryRoot = path.join(__dirname, "..", "..");
const GAP = String.raw`(?:\s|#[^\n]*\n)*`;
const MODULE_NAME = String.raw`\\?"[^"\n]*"`;
const MODULE_DIRECTIVE = new RegExp(
  String.raw`\b(?:include${GAP}${MODULE_NAME}|import${GAP}${MODULE_NAME}${GAP}as\b${GAP}\$?\w+)${GAP}(?<metadata>;|\{[^;]*;)`,
  "gu",
);
const SEARCH_FROM_THE_PROGRAM_FILE = /^\{\s*"?search"?\s*:\s*"\.{1,2}\/[^"]*"\s*\}\s*;$/u;

function modulesOpenToTheWorkingDirectory(file, text) {
  return [...text.matchAll(MODULE_DIRECTIVE)]
    .filter(
      ({ groups }) =>
        path.extname(file) !== ".jq" || !SEARCH_FROM_THE_PROGRAM_FILE.test(groups.metadata),
    )
    .map((match) => `${file}:${text.slice(0, match.index).split("\n").length}: ${match[0]}`);
}

test("no jq program loads a module from the working directory", () => {
  const files = execFileSync("git", ["-C", repositoryRoot, "ls-files", "-z", ".github"], {
    encoding: "utf8",
  })
    .split("\0")
    .filter((file) => file !== "" && fs.existsSync(path.join(repositoryRoot, file)));
  const found = files.flatMap((file) =>
    modulesOpenToTheWorkingDirectory(
      file,
      fs.readFileSync(path.join(repositoryRoot, file), "utf8"),
    ),
  );
  assert.ok(
    found.length === 0,
    `${found.join("\n")}
Rule: a jq program names the folder of each module, relative to its own file. Without that, jq takes the module from the working directory first, so a repository under check can replace it.
Fix: put the program in a .jq file, write {"search": "./"} (or the path from that file, such as {"search": "../_shared"}) between the module name and the semicolon, and run the file with jq -f.
Not a fix: jq -L, or a relative search path in a program that is not in a .jq file; jq still reads the working directory first.`,
  );
});

test("only a search path relative to a program file is accepted", () => {
  const program = "summary.jq";
  const moduleName = '"findings"';
  const include = `include ${moduleName}`;
  const importData = `import ${moduleName} as $limits`;
  for (const [file, text] of [
    [program, `${include} {"search": "../_shared"};`],
    [program, `${include} {search: "./"};`],
    [program, `${importData} {"search": "./"};`],
    ["page.ts", `import "./page.css";`],
    ["guide.md", 'The report must include "name" and more; see the example.'],
  ]) {
    assert.deepEqual(modulesOpenToTheWorkingDirectory(file, text), [], text);
  }
  for (const [file, text] of [
    [program, `${include};`],
    [program, `${include} {"search": "shared"};`],
    [program, `${include} {"note": "./"};`],
    [program, `${include} {"note": "a;b"};`],
    [program, `include${moduleName};`],
    [program, `${importData};`],
    [program, `import${moduleName}as limits;`],
    [program, `include # the shared rows\n ${moduleName};`],
    [program, `${include} # {"search": "./"}\n ;`],
    ["scan.sh", `jq -L "$here" '${include}; rows(1)'`],
    ["scan.sh", `jq '${include} {"search": "./"}; rows(1)'`],
    ["scan.sh", `jq "${include.replaceAll('"', '\\"')}; $1"`],
  ]) {
    assert.equal(modulesOpenToTheWorkingDirectory(file, `#\n${text}`).length, 1, text);
    assert.match(modulesOpenToTheWorkingDirectory(file, `#\n${text}`)[0], /^[\w.]+:2: /u, text);
  }
});
