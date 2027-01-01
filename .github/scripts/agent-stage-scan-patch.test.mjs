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
const STAGES = [
  DRAFT,
  "work-implementation",
  "pull-request-unblocking",
  "code-tidying",
  "code-simplification",
];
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
  const { "patch-rejected-reason": reason, ...rest } = outputs;
  assert.deepEqual(rest, { "patch-kind": "rejected" });
  assert.notEqual(reason, "", log);
  assert.ok(!reason.includes(PLANTED_TOKEN));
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

test("a link whose own name holds a secret is refused without that name", () => {
  const change = startWithChange({});
  fs.symlinkSync("notes.txt", path.join(change.repo, `link-${PLANTED_TOKEN}`));
  assertNothingStored(exportPatch(change, { stage: DRAFT, standardsDir }));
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

test("a clean change is stored", () => {
  const change = startWithChange({ "notes.txt": "clean\n" });
  const { log, outputs, patch } = exportPatch(change, { stage: DRAFT, standardsDir });
  assert.equal(outputs["patch-kind"], "final", log);
  assert.equal(outputs["patch-rejected-reason"], undefined);
  assert.match(patch, /^\+clean$/mu);
});

test("every stage that exports a change gets the same scan and the same reason", () => {
  const reasons = STAGES.map((stage) => {
    const change = startWithChange({ "notes.txt": `value=${PLANTED_TOKEN}\n` });
    const refused = exportPatch(change, { stage, standardsDir });
    assertNothingStored(refused);
    return refused.outputs["patch-rejected-reason"];
  });
  assert.match(reasons[0], /notes\.txt:1: .*GitHub PAT/u);
  assert.deepEqual(new Set(reasons), new Set([reasons[0]]));
});
