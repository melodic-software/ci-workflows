import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { writePinnedTool } from "../actions/check-static-analysis/git-fixture.mjs";
import { BIOME_PATTERN } from "../actions/check-static-analysis/tools/biome.mjs";
import { runBiome } from "./run-biome.ts";

function repository(t: TestContext, standards: Readonly<Record<string, object>>) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "run-biome-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const rootDir = path.join(root, "repository");
  const standardsDir = path.join(root, "standards");
  const bin = path.join(root, "bin");
  const rules = path.join(standardsDir, "components", "biome");
  for (const dir of [rootDir, rules, bin]) fs.mkdirSync(dir, { recursive: true });
  for (const [file, content] of Object.entries(standards)) {
    fs.writeFileSync(path.join(rules, file), JSON.stringify(content));
  }
  fs.writeFileSync(path.join(rootDir, "biome.json"), JSON.stringify({ root: true }));
  for (const file of [
    "kept.ts",
    "left-out.ts",
    "ignored.ts",
    "data.json",
    "package-lock.json",
    "notes.md",
  ]) {
    fs.writeFileSync(path.join(rootDir, file), "");
  }
  writePinnedTool(
    bin,
    "biome",
    `#!${process.execPath}\nconst fs = require("node:fs");\nconst args = process.argv.slice(2);\nif (args.includes("--verbose")) {\n  if (process.env.CONFIG_ERROR) process.exit(console.error("unknown key"));\n  const files = args.filter((arg) => /^[^-].*[.]/u.test(arg) && !arg.startsWith("ignored"));\n  console.log(["  i Files processed:", "  ", ...files.map((file) => "  - " + file), "  ", "  i Files fixed:"].join("\\n"));\n  process.exit(1);\n}\nconst config = args.find((arg) => arg.startsWith("--config-path=")).slice(14);\nfs.writeFileSync(process.env.CALL, JSON.stringify({ args: args.filter((arg) => !arg.startsWith("--config-path=")), extends: JSON.parse(fs.readFileSync(config, "utf8")).extends }));\nprocess.exit(3);\n`,
  );
  const call = path.join(root, "call.json");
  const env = {
    ...process.env,
    PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
    CALL: call,
  };
  execFileSync("git", ["init", "-q"], { cwd: rootDir });
  execFileSync("git", ["add", "."], { cwd: rootDir });
  return {
    rootDir,
    standardsDir,
    rules,
    env,
    readCall: () => JSON.parse(fs.readFileSync(call, "utf8")),
  };
}

test("layers the rules as CI does, passes the chosen files that CI checks and returns Biome's status", (t) => {
  const { rootDir, standardsDir, rules, env, readCall } = repository(t, {
    "biome.json": {},
    "biome-complexity.json": {},
  });
  const args = ["check", "--write", "--", ":(exclude)left-out.ts", ":!ignored.ts"];
  assert.equal(runBiome({ rootDir, standardsDir, env, args }), 3);
  assert.deepEqual(readCall(), {
    args: ["check", "--write", "--no-errors-on-unmatched", "data.json", "kept.ts"],
    extends: [
      path.join(rules, "biome.json"),
      path.join(rootDir, "biome.json"),
      path.join(rules, "biome-complexity.json"),
    ],
  });
  assert.deepEqual(
    fs.readdirSync(path.join(rootDir, ".git")).filter((name) => name.includes("biome")),
    [],
  );
});

test("refuses to run without the standards rules or a command", (t) => {
  const { rootDir, standardsDir, env } = repository(t, {});
  assert.throws(
    () => runBiome({ rootDir, standardsDir, env, args: ["check"] }),
    /set STANDARDS_DIR/u,
  );
  assert.throws(() => runBiome({ rootDir, standardsDir, env, args: [] }), /^Error: Usage:/u);
});

test("refuses a path or a spaced option value before the separator instead of running on every file", (t) => {
  const { rootDir, standardsDir, env, readCall } = repository(t, { "biome.json": {} });
  const run = (...args: string[]) => runBiome({ rootDir, standardsDir, env, args });
  assert.throws(() => run("format", "--write", "kept.ts"), /"kept\.ts" stands before "--"/u);
  assert.throws(() => run("format", "kept.ts"), /npm run biome -- .* \[-- <git pathspec>/u);
  assert.throws(() => run("search", "`a`", "--", "kept.ts"), /such as search, .* biome itself/u);
  assert.throws(() => run("format", "left-out.ts", "--", "kept.ts"), /"left-out\.ts"/u);
  assert.throws(() => run("check", "--max-diagnostics", "5"), /--option=value/u);
  assert.throws(readCall, { code: "ENOENT" });
  assert.equal(run("format", "--write", "--max-diagnostics=5", "--", "kept.ts"), 3);
  assert.deepEqual(readCall().args, [
    "format",
    "--write",
    "--max-diagnostics=5",
    "--no-errors-on-unmatched",
    "kept.ts",
  ]);
});

test("refuses the options that make Biome choose the files itself", (t) => {
  const { rootDir, standardsDir, env, readCall } = repository(t, { "biome.json": {} });
  for (const option of ["--staged", "--changed"]) {
    for (const paths of [[], ["--", "kept.ts"]]) {
      assert.throws(
        () => runBiome({ rootDir, standardsDir, env, args: ["lint", option, ...paths] }),
        new RegExp(
          `did not start Biome: ${option} .* Fix: .* leave out .* any other file\\. Not a fix: `,
          "u",
        ),
      );
    }
  }
  assert.throws(readCall, { code: "ENOENT" });
});

test("refuses a pathspec that selects no file for Biome, and a separator with nothing after it", (t) => {
  const { rootDir, standardsDir, env, readCall } = repository(t, { "biome.json": {} });
  const run = (...args: string[]) => runBiome({ rootDir, standardsDir, env, args });
  const refusal = (pathspec: string) => ({
    message: new RegExp(`: no tracked file .* matches "${pathspec}"\\. Fix: `, "u"),
  });
  fs.writeFileSync(path.join(rootDir, "new.ts"), "");
  for (const unmatched of ["kep.ts", "new.ts", "notes.md", "biome.json", "package-lock.json"]) {
    assert.throws(() => run("lint", "--", "kept.ts", unmatched), refusal(unmatched));
  }
  for (const unmatched of [":!kep.ts", ":(top,exclude)notes.md", ":/^new.ts"]) {
    assert.throws(
      () => run("lint", "--", ".", unmatched),
      ({ message }: Error) => message.includes(`matches ${JSON.stringify(unmatched)}. Fix: `),
    );
  }
  assert.throws(
    () => run("lint", "--", "kept.ts", ":!kept.ts"),
    /"kept\.ts" ":!kept\.ts" together select no file, .* Fix: correct or remove that exclude/u,
  );
  for (const empty of [["--"], ["--", ""], ["--", "kept.ts", ""]]) {
    assert.throws(() => run("format", "--write", ...empty), /empty argument, .* "--"\. Fix: /u);
  }
  assert.throws(readCall, { code: "ENOENT" });
  execFileSync("git", ["add", "new.ts"], { cwd: rootDir });
  assert.equal(run("lint", "--", "new.ts"), 3);
  assert.deepEqual(readCall().args, ["lint", "--no-errors-on-unmatched", "new.ts"]);
});

test("refuses a pathspec whose every file Biome ignores, even next to one that it checks", (t) => {
  const { rootDir, standardsDir, env, readCall } = repository(t, { "biome.json": {} });
  const run = (...args: string[]) => runBiome({ rootDir, standardsDir, env, args });
  const refusal = /: Biome skips every file selected by "ignored\.ts"/u;
  assert.throws(() => run("format", "--write", "--", "kept.ts", "ignored.ts"), refusal);
  assert.throws(() => run("lint", "--", "ignored.ts", "kept.ts", ":!kept.ts"), refusal);
  assert.throws(readCall, { code: "ENOENT" });
  assert.equal(run("lint", "--", "."), 3);
  assert.equal(run("lint"), 3);
});

test("passes on Biome's error when Biome lists no files", (t) => {
  const { rootDir, standardsDir, env } = repository(t, { "biome.json": {} });
  const args = ["lint", "--", "kept.ts"];
  assert.throws(
    () => runBiome({ rootDir, standardsDir, env: { ...env, CONFIG_ERROR: "1" }, args }),
    /did not list the files .*\nunknown key/su,
  );
});

test("Biome's files are chosen by extension in any letter case", () => {
  const extensions = "js cjs mjs jsx ts cts mts tsx css htm html json jsonc".split(" ");
  const files = extensions.flatMap((extension) => [
    `src/app.${extension}`,
    `src/app.${extension.toUpperCase()}`,
  ]);
  const left = ["package-lock.json", "biome.json", "src/app.md", "src/app.json5"];
  assert.deepEqual(
    [...files, ...left].filter((file) => BIOME_PATTERN.test(file)),
    files,
  );
});
