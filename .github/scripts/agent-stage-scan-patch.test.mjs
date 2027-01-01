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
const OVER_LIMIT = 1024 * 1024 + 1;
const LARGE_TEXT = "clean line\n".repeat(OVER_LIMIT / 10);
const standardsDir = downloadStandards();

function startWithChange(files, baseFiles = {}) {
  const root = temporaryDirectories.makeTemporaryDirectory("scan-patch-");
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "--quiet");
  const baseSha = commitFiles(repo, { "notes.txt": "first line\n", ...baseFiles });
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
  for (const [name, content] of [
    ["image.bin", `\0${"x".repeat(OVER_LIMIT)}`],
    ["table.txt", LARGE_TEXT],
  ]) {
    const run = exportPatch(startWithChange({ [name]: content }), { stage: DRAFT, standardsDir });
    assertNothingStored(run);
    assert.match(run.log, new RegExp(`^::error .*did not read the whole patch: .*${name}`, "mu"));
  }
});

test("only a file over the size limit of the scan is left out, and the reason names it, its size and the limit", () => {
  const image = `\0${"x".repeat(OVER_LIMIT)}`;
  for (const [files, baseFiles, reasons] of [
    [
      { "image.bin": image },
      {},
      [/image\.bin \(1048578 bytes\) is over 1048576 bytes and not text/u],
    ],
    [{ "image.bin": image }, { "image.bin": "\0small" }, [/image\.bin \(1048578 bytes\)/u]],
    [{ "a/[b]*.txt": LARGE_TEXT, "a/b.txt": "kept\n" }, {}, [/a\/\[b\]\*\.txt \(\d+ bytes\)/u]],
    [
      { "image.bin": image, "table.txt": `${LARGE_TEXT}${PLANTED_TOKEN}\n` },
      {},
      [
        /image\.bin \(1048578 bytes\)/u,
        /table\.txt \(\d+ bytes\) is over 1048576 bytes in its added/u,
      ],
    ],
  ]) {
    const change = startWithChange({ ...files, "notes.txt": "clean\n" }, baseFiles);
    const { log, outputs, patch } = exportPatch(change, { stage: DRAFT, standardsDir });
    assert.equal(outputs["patch-kind"], "final", log);
    assert.deepEqual(
      [...patch.matchAll(/^diff --git a\/(.*) b\//gmu)].map(([, name]) => name),
      [...("a/b.txt" in files ? ["a/b.txt"] : []), "notes.txt"],
    );
    for (const reason of reasons) {
      assert.match(outputs["patch-rejected-reason"], reason);
      assert.match(log, new RegExp(`^::warning .*${reason.source}`, "mu"));
    }
    assert.ok(!`${log}${patch}`.includes(PLANTED_TOKEN));
  }
});

function moveFile([oldContent, newContent], files, baseFiles = {}) {
  const change = startWithChange(files, { "old/a.bin": oldContent, ...baseFiles });
  fs.rmSync(path.join(change.repo, "old/a.bin"));
  writeFiles(change.repo, { "new/[b] c.bin": newContent });
  return change;
}

test("a moved file that the scan did not read stays at its old path, and the reason names both paths", () => {
  const image = `\0${"x\n".repeat(OVER_LIMIT / 2)}`;
  const longText = LARGE_TEXT.repeat(2);
  for (const [contents, baseFiles] of [
    [[image, image], {}],
    [[image, `${image}more\n`], {}],
    [[longText, `${longText}${"added line\n".repeat(OVER_LIMIT / 10)}`], {}],
    [[image, image], { "new/[b] c.bin": `\0${"small\n".repeat(200)}` }],
  ]) {
    const change = moveFile(
      contents,
      { "notes.txt": "clean\n" },
      { "gone.txt": "unwanted\n", ...baseFiles },
    );
    fs.rmSync(path.join(change.repo, "gone.txt"));
    const { log, outputs, patch } = exportPatch(change, { stage: DRAFT, standardsDir });
    assert.equal(outputs["patch-kind"], "final", log);
    assert.deepEqual(
      [...patch.matchAll(/^diff --git a\/(.*) b\//gmu)].map(([, name]) => name),
      ["gone.txt", "notes.txt"],
    );
    for (const text of [outputs["patch-rejected-reason"], log]) {
      assert.match(text, /new\/\[b\] c\.bin \(\d+ bytes\) is over .*old\/a\.bin stays/u);
      assert.doesNotMatch(text, /gone\.txt/u);
    }
  }
  assertNothingStored(exportPatch(moveFile([image, image], {}), { stage: DRAFT, standardsDir }));
});

test("a moved large text that the scan read is stored as a move", () => {
  const change = moveFile([LARGE_TEXT, `${LARGE_TEXT}more\n`], {});
  const { log, outputs, patch } = exportPatch(change, { stage: DRAFT, standardsDir });
  assert.equal(outputs["patch-kind"], "final", log);
  assert.equal(outputs["patch-rejected-reason"], undefined);
  assert.match(patch, /^rename from old\/a\.bin$/mu);
});

test("every stage stores a change without the file that the scan did not read and gives the reason", () => {
  for (const stage of STAGES.slice(1)) {
    const change = startWithChange({ "table.txt": LARGE_TEXT, "notes.txt": "clean\n" });
    const { log, outputs, patch } = exportPatch(change, { stage, standardsDir });
    assert.equal(outputs["patch-kind"], "final", log);
    assert.match(outputs["patch-rejected-reason"], /table\.txt \(\d+ bytes\)/u);
    assert.doesNotMatch(patch, /table\.txt/u);
  }
});

test("a secret or a link beside a file over the size limit of the scan stores no patch", () => {
  const secret = startWithChange({ "table.txt": LARGE_TEXT, "notes.txt": `${PLANTED_TOKEN}\n` });
  const withSecret = exportPatch(secret, { stage: DRAFT, standardsDir });
  assertNothingStored(withSecret);
  assert.match(withSecret.log, /^::error .*notes\.txt:1: .*GitHub PAT/mu);
  const link = startWithChange({ "table.txt": LARGE_TEXT });
  fs.symlinkSync("notes.txt", path.join(link.repo, "link"));
  const withLink = exportPatch(link, { stage: DRAFT, standardsDir });
  assertNothingStored(withLink);
  assert.match(withLink.log, /^::error .*symlink mode 120000 \(link\)/mu);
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
