import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { runBiome, splitWhitespacePaths } from "./run.ts";

test("splitWhitespacePaths splits spaces, tabs, and newlines and omits empties", () => {
  assert.deepEqual(splitWhitespacePaths(""), []);
  assert.deepEqual(splitWhitespacePaths("   \t\n  "), []);
  assert.deepEqual(splitWhitespacePaths("."), ["."]);
  assert.deepEqual(splitWhitespacePaths("  src\tpackages\n.github/scripts  "), [
    "src",
    "packages",
    ".github/scripts",
  ]);
});

test("runBiome fails with exit code 2 when config file is absent or a directory", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "biome-run-test-"));
  try {
    const out: string[] = [];
    let called = false;
    const missingCode = runBiome({
      config: "missing.json",
      version: "2.6.11",
      paths: ".",
      cwd: dir,
      writeOut: (chunk) => out.push(chunk),
      spawn: (() => {
        called = true;
        throw new Error("should not spawn");
      }) as never,
    });
    assert.equal(missingCode, 2);
    assert.equal(called, false);
    assert.match(
      out.join(""),
      /::error::biome: config file not found: missing\.json\. Fix: .+ Not a fix: /u,
    );

    fs.mkdirSync(path.join(dir, "config-dir"));
    const dirCode = runBiome({
      config: "config-dir",
      version: "2.6.11",
      cwd: dir,
      writeOut: () => {},
      spawn: (() => {
        called = true;
        throw new Error("should not spawn");
      }) as never,
    });
    assert.equal(dirCode, 2);
    assert.equal(called, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("runBiome invokes npx @biomejs/biome with expected arguments and returns exit status", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "biome-run-test-"));
  try {
    fs.writeFileSync(path.join(dir, "biome.json"), "{}\n");
    const calls: Array<{ command: string; args: readonly string[] }> = [];
    const code = runBiome({
      config: "biome.json",
      version: "2.6.11",
      paths: "src packages",
      cwd: dir,
      spawn: ((command: string, args: readonly string[]) => {
        calls.push({ command, args });
        return { status: 0 };
      }) as never,
    });
    assert.equal(code, 0);
    assert.deepEqual(calls, [
      {
        command: "npx",
        args: [
          "--yes",
          "@biomejs/biome@2.6.11",
          "ci",
          "--config-path=biome.json",
          "--error-on-warnings",
          "--reporter=github",
          "src",
          "packages",
        ],
      },
    ]);

    const failCode = runBiome({
      config: "biome.json",
      version: "2.6.11",
      paths: "",
      cwd: dir,
      spawn: (() => ({ status: 1 })) as never,
    });
    assert.equal(failCode, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
