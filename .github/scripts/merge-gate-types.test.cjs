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
];
const NOT_CHECKED_YET = [
  ".github/actions/_review-verdict/gh-client.mjs",
  ".github/actions/_review-verdict/merge-group-exit.mjs",
  ".github/actions/_review-verdict/merge-queue.mjs",
  ".github/actions/_review-verdict/pass-file.mjs",
  ".github/actions/_review-verdict/review-wait.mjs",
  ".github/actions/_review-verdict/review-walkback.mjs",
  ".github/actions/_review-verdict/verdict-schema.mjs",
  ".github/actions/_review-verdict/verify-verdict.mjs",
  ".github/actions/automerge-dependabot/changed-files.cjs",
  ".github/actions/automerge-dependabot/gate.cjs",
  ".github/actions/automerge-dependabot/queue.cjs",
  ".github/actions/check-trusted-trigger/actor-gate.mjs",
  ".github/actions/check-trusted-trigger/app-field.mjs",
  ".github/actions/check-trusted-trigger/check-trusted-trigger.mjs",
  ".github/actions/check-trusted-trigger/github-client.mjs",
  ".github/actions/check-trusted-trigger/print-line.mjs",
  ".github/actions/check-trusted-trigger/pull-checks.mjs",
  ".github/actions/check-trusted-trigger/trusted-actors.mjs",
  ".github/actions/check-trusted-trigger/trusted-workflow-run.mjs",
  ".github/actions/reconcile-auto-merge/dependabot.mjs",
  ".github/actions/reconcile-auto-merge/reconcile.mjs",
  ".github/actions/reconcile-auto-merge/stale-hold-diagnostic.mjs",
  ".github/actions/resolve-pr-review-trigger/dependabot-review.mjs",
  ".github/actions/resolve-pr-review-trigger/eligibility.mjs",
  ".github/actions/resolve-pr-review-trigger/passed-review.mjs",
  ".github/actions/resolve-pr-review-trigger/resolve.mjs",
  ".github/actions/resolve-pr-review-trigger/standards-sync-review.mjs",
  ".github/actions/resolve-pr-review-trigger/workflow-run-review.mjs",
];

const mergeGateFiles = MERGE_GATE_FOLDERS.flatMap((folder) =>
  fs
    .readdirSync(path.join(REPO_ROOT, folder))
    .filter((name) => JAVASCRIPT.test(name) && !TEST_SUPPORT.test(name))
    .map((name) => `${folder}/${name}`),
);
const isTypeChecked = (file) =>
  STARTS_TYPE_CHECKED.test(fs.readFileSync(path.join(REPO_ROOT, file), "utf8"));

test("every merge-gate file is type-checked or named as not checked yet", () => {
  assert.deepEqual(
    mergeGateFiles.filter((file) => !isTypeChecked(file)),
    NOT_CHECKED_YET,
    `A new merge-gate file starts with ${TYPE_CHECK_COMMENT}, and a file that gets it leaves NOT_CHECKED_YET.`,
  );
});

test("the project that CI type-checks reads every checked merge-gate file", () => {
  const tsc = path.join(REPO_ROOT, "node_modules", ".bin", "tsc");
  const listing = execFileSync(tsc, ["--listFilesOnly", "-p", "tsconfig.json"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  const project = new Set(
    listing.split(/\r?\n/u).map((file) => path.relative(REPO_ROOT, file).replaceAll("\\", "/")),
  );
  assert.deepEqual(
    mergeGateFiles.filter((file) => isTypeChecked(file) && !project.has(file)),
    [],
    "Add the folder of the file to include in tsconfig.json.",
  );
});
