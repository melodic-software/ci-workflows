"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const TYPE_CHECK_COMMENT = "// @ts-check";
const STARTS_TYPE_CHECKED = new RegExp(`^(?:#!.*\\n)?${TYPE_CHECK_COMMENT}\\n`, "u");
const JAVASCRIPT = /\.[cm]js$/u;
const TEST_SUPPORT = /(?:\.test|-fixtures?)\.[cm]js$/u;
const MERGE_GATE_FOLDERS = [
  ".github/actions/_review-verdict",
  ".github/actions/automerge-dependabot",
  ".github/actions/check-trusted-trigger",
  ".github/actions/reconcile-auto-merge",
  ".github/actions/resolve-pr-review-trigger",
  ".github/actions/resolve-review-status",
];

const mergeGateFiles = MERGE_GATE_FOLDERS.flatMap((folder) =>
  fs
    .readdirSync(path.join(REPO_ROOT, folder))
    .filter((name) => JAVASCRIPT.test(name) && !TEST_SUPPORT.test(name))
    .map((name) => `${folder}/${name}`),
);
const isTypeChecked = (file) =>
  STARTS_TYPE_CHECKED.test(fs.readFileSync(path.join(REPO_ROOT, file), "utf8"));

test("every merge-gate file is type-checked", () => {
  assert.deepEqual(
    mergeGateFiles.filter((file) => !isTypeChecked(file)),
    [],
    `Start each merge-gate file with ${TYPE_CHECK_COMMENT}.`,
  );
});

test("the project that CI type-checks reads every merge-gate file", () => {
  const tsc = path.join(REPO_ROOT, "node_modules", ".bin", "tsc");
  const listing = execFileSync(tsc, ["--listFilesOnly", "-p", "tsconfig.json"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
  const project = new Set(
    listing.split(/\r?\n/u).map((file) => path.relative(REPO_ROOT, file).replaceAll("\\", "/")),
  );
  assert.deepEqual(
    mergeGateFiles.filter((file) => !project.has(file)),
    [],
    "Add the folder of the file to include in tsconfig.json.",
  );
});
