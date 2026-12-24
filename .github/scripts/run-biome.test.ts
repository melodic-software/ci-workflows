import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { writePinnedTool } from "../actions/check-static-analysis/git-fixture.mjs";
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
  for (const file of ["kept.ts", "left-out.ts", "data.json", "package-lock.json", "notes.md"]) {
    fs.writeFileSync(path.join(rootDir, file), "");
  }
  writePinnedTool(
    bin,
    "biome",
    `#!${process.execPath}\nconst fs = require("node:fs");\nconst args = process.argv.slice(2);\nconst config = args.find((arg) => arg.startsWith("--config-path=")).slice(14);\nfs.writeFileSync(process.env.CALL, JSON.stringify({ args: args.filter((arg) => !arg.startsWith("--config-path=")), extends: JSON.parse(fs.readFileSync(config, "utf8")).extends }));\nprocess.exit(3);\n`,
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
  const args = ["check", "--write", "--", ":(exclude)left-out.ts"];
  assert.equal(runBiome({ rootDir, standardsDir, env, args }), 3);
  assert.deepEqual(readCall(), {
    args: ["check", "--write", "data.json", "kept.ts"],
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
  assert.deepEqual(readCall().args, ["format", "--write", "--max-diagnostics=5", "kept.ts"]);
});

test("refuses a pathspec that selects no file for Biome, and a separator with nothing after it", (t) => {
  const { rootDir, standardsDir, env, readCall } = repository(t, { "biome.json": {} });
  const run = (...args: string[]) => runBiome({ rootDir, standardsDir, env, args });
  const refusal = (...pathspecs: string[]) => ({
    message: new RegExp(`: no tracked file .* matches ${pathspecs.join(" ")}\\. Fix: `, "u"),
  });
  fs.writeFileSync(path.join(rootDir, "new.ts"), "");
  for (const unmatched of ["kep.ts", "new.ts", "notes.md", "biome.json", "package-lock.json"]) {
    assert.throws(() => run("lint", "--", "kept.ts", unmatched), refusal(`"${unmatched}"`));
  }
  assert.throws(
    () => run("lint", "--", "kept.ts", ":!kept.ts"),
    refusal('"kept.ts"', '":!kept.ts"'),
  );
  assert.throws(() => run("format", "--write", "--"), /nothing stands after "--"\. Fix: /u);
  assert.throws(readCall, { code: "ENOENT" });
  execFileSync("git", ["add", "new.ts"], { cwd: rootDir });
  assert.equal(run("lint", "--", "new.ts"), 3);
  assert.deepEqual(readCall().args, ["lint", "new.ts"]);
});

test("lets Biome fail on ignored files only when a pathspec chose them", (t) => {
  const { rootDir, standardsDir, env, readCall } = repository(t, { "biome.json": {} });
  runBiome({ rootDir, standardsDir, env, args: ["lint"] });
  assert.ok(readCall().args.includes("--no-errors-on-unmatched"));
  runBiome({ rootDir, standardsDir, env, args: ["lint", "--", "data.json"] });
  assert.ok(!readCall().args.includes("--no-errors-on-unmatched"));
});
