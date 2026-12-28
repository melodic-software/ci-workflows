"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { ResolveError, resolveNpmToolVersion } = require("./resolve-npm-tool-version.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");

function writePackage(manifest) {
  const file = path.join(makeTemporaryDirectory("resolve-npm-"), "package.json");
  fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return file;
}

function resolve(options) {
  return resolveNpmToolVersion({
    versionInput: "",
    fallbackVersion: "2.5.6",
    packageName: "@biomejs/biome",
    ...options,
  });
}

test("explicit exact input wins over package.json and fallback", () => {
  const packageJsonPath = writePackage({
    devDependencies: { "@biomejs/biome": "2.5.6" },
  });
  assert.deepEqual(resolve({ versionInput: "2.4.0", packageJsonPath }), {
    version: "2.4.0",
    source: "input",
  });
});

test("exact package.json pin wins over fallback", () => {
  const packageJsonPath = writePackage({
    dependencies: { "@biomejs/biome": "2.5.6" },
  });
  assert.deepEqual(resolve({ fallbackVersion: "2.5.4", packageJsonPath }), {
    version: "2.5.6",
    source: "package.json",
  });
});

test("absent package.json uses fallback", () => {
  assert.deepEqual(
    resolve({
      versionInput: "  ",
      packageJsonPath: path.join(os.tmpdir(), "resolve-npm-missing-package.json"),
    }),
    { version: "2.5.6", source: "fallback" },
  );
});

test("absent package entry uses fallback", () => {
  const packageJsonPath = writePackage({
    devDependencies: { typescript: "5.9.3" },
  });
  assert.deepEqual(resolve({ packageJsonPath }), {
    version: "2.5.6",
    source: "fallback",
  });
});

test("ranged package.json pin fails closed", () => {
  const packageJsonPath = writePackage({
    devDependencies: { "@biomejs/biome": "^2.5.6" },
  });
  assert.throws(
    () => resolve({ packageJsonPath }),
    (error) =>
      error instanceof ResolveError && /not an exact major\.minor\.patch/u.test(error.message),
  );
});

test("conflicting dependency section pins fail closed", () => {
  const packageJsonPath = writePackage({
    dependencies: { "@biomejs/biome": "2.5.4" },
    devDependencies: { "@biomejs/biome": "2.5.6" },
  });
  assert.throws(
    () => resolve({ packageJsonPath }),
    (error) => error instanceof ResolveError && /conflicting/u.test(error.message),
  );
});

test("ranged version input fails closed", () => {
  assert.throws(
    () => resolve({ versionInput: "^2.5.6" }),
    (error) =>
      error instanceof ResolveError && /version input must be an exact/u.test(error.message),
  );
});
