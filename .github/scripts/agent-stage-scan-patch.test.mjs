import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import gitFixtures from "#scripts/git-fixtures.cjs";
import temporaryDirectories from "#scripts/temporary-directories.cjs";

import { downloadStandards, exportPatch } from "./agent-stage-export-fixture.mjs";

const { commitFiles, git, writeFiles } = gitFixtures;
const PLANTED_TOKEN = ["gh", "p_", "a1B2c3".repeat(6)].join("");
const ALLOW_MARKER = ["gitleaks", "allow"].join(":");
const DRAFT = "ad-hoc-draft";
const standardsDir = downloadStandards();

function startWithChange(files) {
  const root = temporaryDirectories.makeTemporaryDirectory("scan-patch-");
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "--quiet");
  const baseSha = commitFiles(repo, { "notes.txt": "first line\n" });
  writeFiles(repo, files);
  return { root, repo, baseSha };
}

function assertNothingStored({ status, log, outputs, storedPatches }) {
  assert.equal(status, 0, log);
  assert.deepEqual(outputs, { "patch-kind": "rejected" });
  assert.deepEqual(storedPatches, []);
  assert.ok(!log.includes(PLANTED_TOKEN));
}

test("a draft with a secret stores no patch and names only the place", () => {
  for (const [name, content] of [
    ["notes.txt", `first line\nvalue=${PLANTED_TOKEN}\n`],
    ["image.bin", `\0\0${PLANTED_TOKEN}\n`],
    ["tests/fixtures/config.txt", `value=${PLANTED_TOKEN} # ${ALLOW_MARKER}\n`],
  ]) {
    const run = exportPatch(startWithChange({ [name]: content }), { stage: DRAFT, standardsDir });
    assertNothingStored(run);
    assert.match(run.log, new RegExp(`^::error .*${name}:\\d: .*GitHub PAT`, "mu"));
  }
});

test("a draft with a link stores no patch, because the scan does not read its target", () => {
  const change = startWithChange({});
  fs.symlinkSync(`/x/${PLANTED_TOKEN}`, path.join(change.repo, "link"));
  const run = exportPatch(change, { stage: DRAFT, standardsDir });
  assertNothingStored(run);
  assert.match(run.log, /^::error .*symlink mode 120000 \(link\)/mu);
});

test("a draft with a file over the size limit of the scan stores no patch and names the file", () => {
  const overLimit = 1024 * 1024 + 1;
  for (const [name, content] of [
    ["image.bin", `\0${"x".repeat(overLimit)}`],
    ["table.txt", "clean line\n".repeat(overLimit / 10)],
  ]) {
    const run = exportPatch(startWithChange({ [name]: content }), { stage: DRAFT, standardsDir });
    assertNothingStored(run);
    assert.match(run.log, new RegExp(`^::error .*did not read the whole patch: .*${name}`, "mu"));
  }
});

test("a draft that cannot be scanned stores no patch", () => {
  const run = exportPatch(startWithChange({ "notes.txt": "clean\n" }), { stage: DRAFT });
  assertNothingStored(run);
  assert.match(run.log, /^::error .*content scan did not run/mu);
});

test("a clean draft is stored, and another stage is stored as before without a scan", () => {
  for (const options of [{ stage: DRAFT, standardsDir }, { stage: "work-implementation" }]) {
    const run = exportPatch(startWithChange({ "notes.txt": "clean\n" }), options);
    assert.equal(run.outputs["patch-kind"], "final", run.log);
    assert.match(run.patch, /^\+clean$/mu);
  }
});
