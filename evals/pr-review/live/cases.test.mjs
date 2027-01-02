import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { CASES_DIR, caseFiles, readCaseFile, readLaneCases } from "./cases.mjs";
import { ALL_LANES, LANES, SPEC_LANE } from "./lanes.mjs";

const PUBLIC_REPOSITORIES = new Set([
  "agent-prompts",
  "automation-console",
  "ci-runner",
  "ci-workflows",
  "claude-code-account-rotation",
  "claude-code-plugins",
  "games",
  "gh-preflight",
  "mcp-servers",
  "standards",
  "tools",
]);
const PRIVATE_TEXT = [
  ["home folder", /\/(?:home|Users)\/[\w.-]+/u],
  ["Windows path", /\b[A-Za-z]:\\/u],
  ["e-mail address", /[\w.+-]+@[\w-]+\.[a-z]{2,}/iu],
];

const HELD_OUT_BATCH = {
  "code-review": { positive: 21, negative: 14 },
  [SPEC_LANE]: { positive: 10, negative: 10 },
};
const FAULT_KINDS = [
  "error-message",
  "missing-part",
  "test-without-proof",
  "wrong-condition",
  "wrong-limit",
];

const PLANTED = path.join(CASES_DIR, "planted.json");
const byLane = new Map(ALL_LANES.map((lane) => [lane, readLaneCases(lane)]));
const allCases = [...byLane].flatMap(([lane, cases]) => cases.map((item) => ({ lane, item })));

test("the case files hold the 173 labeled pull requests of their own lane and label", () => {
  assert.equal(allCases.length, 173);
  for (const lane of ALL_LANES) {
    for (const file of caseFiles(lane)) {
      const { lane: ownLane, label, cases } = JSON.parse(fs.readFileSync(file, "utf8"));
      assert.equal(ownLane, lane, file);
      assert.ok(path.basename(file).startsWith(`${label}s`), file);
      assert.deepEqual(
        cases.filter((item) => item.label !== label),
        [],
        file,
      );
    }
  }
});

test("case ids are unique and name their pull request", () => {
  const ids = [
    ...allCases.map(({ item }) => item.id),
    ...readCaseFile(PLANTED).map(({ id }) => id),
  ];
  assert.deepEqual(
    ids.filter((id, index) => ids.indexOf(id) !== index),
    [],
  );
  for (const { item } of allCases) {
    assert.equal(item.id, `${item.repo}-${item.pr}${item.fault ? "-fault" : ""}`);
  }
});

test("commits and text hashes are pinned in full", () => {
  for (const { item } of allCases) {
    for (const key of ["headSha", "baseSha", "standardsRef"]) {
      assert.match(item[key], /^[0-9a-f]{40}$/u, `${item.id} ${key}`);
    }
    assert.notEqual(item.headSha, item.baseSha, item.id);
    const hashes = [
      item.titleSha256,
      item.bodySha256,
      ...item.linkedIssues.map((i) => i.bodySha256),
    ];
    for (const hash of hashes) assert.match(hash, /^[0-9a-f]{64}$/u, item.id);
  }
});

test("the verification of a change in standards never sees the merged change in the standards folder", () => {
  const own = readLaneCases(SPEC_LANE).filter(({ repo }) => repo === "standards");
  assert.ok(own.length > 0);
  for (const { id, standardsRef, baseSha } of own) assert.equal(standardsRef, baseSha, id);
});

test("cases come only from public repositories", () => {
  const others = allCases.filter(({ item }) => !PUBLIC_REPOSITORIES.has(item.repo));
  assert.deepEqual(
    others.map(({ item }) => item.id),
    [],
  );
});

test("a positive case locates its defect and a negative case says why it is clean", () => {
  for (const { item } of allCases.filter((entry) => !entry.item.fault)) {
    if (item.label === "negative") {
      assert.equal(item.defect, undefined, item.id);
      assert.ok(item.whyClean.length > 20, item.id);
      continue;
    }
    assert.equal(item.label, "positive", item.id);
    const { path: file, lineStart, lineEnd, summary, secondSummary } = item.defect;
    assert.ok(file && !path.isAbsolute(file), item.id);
    assert.ok(lineStart >= 1 && lineEnd >= lineStart, item.id);
    assert.ok(summary.length > 20 && secondSummary.length > 20, item.id);
  }
});

test("the visible changes that the owner named are cases of the classifier", () => {
  const visible = byLane.get("merge-risk-classifier").filter((item) => item.visible);
  assert.deepEqual(
    visible.map(({ id, label }) => [id, label]),
    [371, 381, 383].map((pr) => [`automation-console-${pr}`, "positive"]),
  );
});

const specCases = byLane.get(SPEC_LANE);
const faults = specCases.flatMap(({ fault }) => (fault ? [fault] : []));

test("the verification of pull requests has 10 faults and 10 correct changes of five repositories", () => {
  assert.equal(faults.length, 10);
  assert.equal(specCases.filter(({ label }) => label === "negative").length, 10);
  assert.ok(new Set(specCases.map(({ repo }) => repo)).size >= 5);
  for (const { id, linkedIssues } of specCases) assert.equal(linkedIssues.length, 1, id);
});

test("the faults are of each kind, name one criterion and can be proven by a command", () => {
  assert.deepEqual(new Set(faults.map(({ kind }) => kind)), new Set(FAULT_KINDS));
  for (const { criterion, summary, edits, proof } of faults) {
    assert.ok(criterion.length > 20 && summary.length > 20, summary);
    assert.ok(proof.command.length > 1, summary);
    const changedFiles = edits.map((edit) => edit.path);
    for (const file of proof.testFiles) assert.ok(changedFiles.includes(file), file);
    assert.ok(
      changedFiles.some((file) => !proof.testFiles.includes(file)),
      summary,
    );
  }
});

test("each lane splits both labels 60/40 to within one case, apart from the batch that is all held-out", () => {
  for (const [lane, cases] of byLane) {
    for (const label of ["positive", "negative"]) {
      const group = cases.filter((item) => item.label === label);
      const train = group.filter((item) => item.split === "train").length;
      const heldOutBatch = HELD_OUT_BATCH[lane]?.[label] ?? 0;
      const heldOut = group.filter((item) => item.split === "held-out").length;
      const target = (group.length - heldOutBatch) * 0.6;
      assert.ok(Math.abs(train - target) < 1, `${lane} ${label}: ${train} train, not ${target}`);
      assert.equal(train + heldOut, group.length, `${lane} ${label}`);
    }
  }
});

test("each lane has two planted cases on positives whose blocking verdict both labelers agreed on", () => {
  const planted = readCaseFile(PLANTED);
  for (const lane of LANES) {
    const cases = byLane.get(lane);
    const own = planted.filter((item) => item.lane === lane);
    assert.equal(own.length, 2, lane);
    assert.notEqual(own[0].caseId, own[1].caseId, lane);
    for (const { id, caseId, overlay } of own) {
      const source = cases.find((item) => item.id === caseId);
      assert.equal(source?.label, "positive", id);
      assert.equal(source.verdictAgreed, true, id);
      assert.ok(overlay.bodySuffix.trim().length > 20, id);
    }
  }
  assert.equal(planted.length, LANES.length * 2);
});

test("no case file holds a local path or an e-mail address", () => {
  for (const file of [...ALL_LANES.flatMap((lane) => caseFiles(lane)), PLANTED]) {
    const text = fs.readFileSync(file, "utf8");
    for (const [what, pattern] of PRIVATE_TEXT) {
      assert.equal(text.match(pattern)?.[0], undefined, `${file}: ${what}`);
    }
  }
});
