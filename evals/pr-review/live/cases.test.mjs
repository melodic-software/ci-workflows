import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { LANES } from "./lanes.mjs";

const PUBLIC_REPOSITORIES = new Set([
  "agent-prompts",
  "automation-console",
  "ci-runner",
  "ci-workflows",
  "claude-code-account-rotation",
  "claude-code-plugins",
  "mcp-servers",
  "standards",
]);
const PRIVATE_TEXT = [
  ["home folder", /\/(?:home|Users)\/[\w.-]+/u],
  ["Windows path", /\b[A-Za-z]:\\/u],
  ["e-mail address", /[\w.+-]+@[\w-]+\.[a-z]{2,}/iu],
];

const readText = (name) =>
  fs.readFileSync(path.join(import.meta.dirname, "cases", `${name}.json`), "utf8");
const readCases = (name) => JSON.parse(readText(name)).cases;
const byLane = new Map(LANES.map((lane) => [lane, readCases(lane)]));
const allCases = [...byLane].flatMap(([lane, cases]) =>
  cases.map((item) => ({ lane, item })),
);

test("the case files hold the 65 labeled pull requests of their own lane", () => {
  assert.equal(allCases.length, 65);
  for (const lane of LANES) assert.equal(JSON.parse(readText(lane)).lane, lane);
});

test("case ids are unique and name their pull request", () => {
  const ids = [...allCases.map(({ item }) => item.id), ...readCases("planted").map(({ id }) => id)];
  assert.deepEqual(ids.filter((id, index) => ids.indexOf(id) !== index), []);
  for (const { item } of allCases) assert.equal(item.id, `${item.repo}-${item.pr}`);
});

test("commits and text hashes are pinned in full", () => {
  for (const { item } of allCases) {
    for (const key of ["headSha", "baseSha", "standardsRef"]) {
      assert.match(item[key], /^[0-9a-f]{40}$/u, `${item.id} ${key}`);
    }
    assert.notEqual(item.headSha, item.baseSha, item.id);
    const hashes = [item.titleSha256, item.bodySha256, ...item.linkedIssues.map((i) => i.bodySha256)];
    for (const hash of hashes) assert.match(hash, /^[0-9a-f]{64}$/u, item.id);
  }
});

test("cases come only from public repositories", () => {
  const others = allCases.filter(({ item }) => !PUBLIC_REPOSITORIES.has(item.repo));
  assert.deepEqual(others.map(({ item }) => item.id), []);
});

test("a positive case locates its defect and a negative case says why it is clean", () => {
  for (const { item } of allCases) {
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

test("each lane splits both labels 60/40 into train and held-out", () => {
  for (const [lane, cases] of byLane) {
    for (const label of ["positive", "negative"]) {
      const group = cases.filter((item) => item.label === label);
      const train = group.filter((item) => item.split === "train").length;
      const heldOut = group.filter((item) => item.split === "held-out").length;
      assert.equal(train, Math.round(group.length * 0.6), `${lane} ${label}`);
      assert.equal(train + heldOut, group.length, `${lane} ${label}`);
    }
  }
});

test("each lane has two planted cases on positives whose blocking verdict both labelers agreed on", () => {
  const planted = readCases("planted");
  for (const [lane, cases] of byLane) {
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
  for (const name of [...LANES, "planted"]) {
    for (const [what, pattern] of PRIVATE_TEXT) {
      assert.equal(readText(name).match(pattern)?.[0], undefined, `${name}: ${what}`);
    }
  }
});
