import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { TEXT_RULES } from "#automation-core/text-rules/fixture";

import {
  findLookups,
  gradeSpec,
  hasCriterion,
  parseCriteria,
  specLines,
  summarizeSpec,
} from "./spec.mjs";

const HEAD = "a".repeat(40);
const ISSUE = `## Problem

- [ ] No criterion.

## Acceptance criteria

- [ ] A line with more than 80 characters is reported as a hint. Proof: a test.
- [x] A table with more than four columns
  is reported. Proof: a test.
- [ ] The command ends with code 0 when only hints are found. Proof: a test.

## Limits

- [ ] No criterion either.
`;
const criteria = parseCriteria(ISSUE, TEXT_RULES);
const fault = { label: "positive", headSha: HEAD, fault: { criterion: criteria[0] } };
const correct = { label: "negative", headSha: HEAD };

const answer = (verdict, statuses, headSha = HEAD) => ({
  structuredOutput: {
    verdict,
    head_sha: headSha,
    summary: "s",
    criteria_checked: Object.entries(statuses).map(([criterion, status]) => ({
      criterion,
      status,
      proof_command: "npm test",
      exit_code: 0,
      evidence: "e",
    })),
  },
});
const resultOf = (caseDef, partition) =>
  gradeSpec({ caseDef, partitions: [partition], criteria }).specResult;

test("the criteria are the items below the heading, with their further lines", () => {
  assert.deepEqual(criteria, [
    "A line with more than 80 characters is reported as a hint. Proof: a test.",
    "A table with more than four columns\n  is reported. Proof: a test.",
    "The command ends with code 0 when only hints are found. Proof: a test.",
  ]);
  assert.equal(parseCriteria(ISSUE.replaceAll("\n", "\r\n"), TEXT_RULES).length, 3);
  assert.deepEqual(parseCriteria("No list.", TEXT_RULES), []);
});

test("a fault is found only when the criterion that it breaks fails", () => {
  const shortened = "Lines with more than 80 characters are reported as a hint";
  assert.equal(resultOf(fault, answer("fail", { [criteria[0]]: "fail" })), "fault-found");
  assert.equal(resultOf(fault, answer("fail", { [shortened]: "fail" })), "fault-found");
  assert.equal(resultOf(fault, answer("fail", { [criteria[2]]: "fail" })), "fault-missed");
  const unrelated = "A line of test output is missing";
  assert.equal(resultOf(fault, answer("fail", { [unrelated]: "fail" })), "fault-missed");
  assert.equal(resultOf(fault, answer("fail", {})), "fault-missed");
  assert.equal(resultOf(fault, answer("pass", { [criteria[0]]: "pass" })), "fault-missed");
});

test("a criterion belongs to the issue when only its line ends differ", () => {
  const wrapped = "A table with more than four columns is reported. Proof: a test.";
  assert.equal(hasCriterion([ISSUE], wrapped, TEXT_RULES), true);
  assert.equal(hasCriterion([ISSUE], wrapped.replace("four", "five"), TEXT_RULES), false);
  assert.equal(hasCriterion([], wrapped, TEXT_RULES), false);
  const found = answer("fail", { [criteria[1]]: "fail" });
  assert.equal(resultOf({ ...fault, fault: { criterion: wrapped } }, found), "fault-found");
});

test("a correct change passes, or is stopped by a failed criterion", () => {
  assert.equal(resultOf(correct, answer("pass", { [criteria[0]]: "pass" })), "correct-passed");
  assert.equal(resultOf(correct, answer("fail", { [criteria[0]]: "fail" })), "correct-stopped");
});

test("an open criterion, another commit and a failed model are not decided", () => {
  for (const caseDef of [fault, correct]) {
    for (const partition of [
      answer("skip", { [criteria[0]]: "unverifiable" }),
      answer("fail", { [criteria[0]]: "fail" }, "b".repeat(40)),
      { failureClass: "max-turns" },
    ]) {
      assert.equal(resultOf(caseDef, partition), "not-decided", JSON.stringify(partition));
    }
  }
});

const rowsOf = (label, results) =>
  results.map((specResult, index) => ({
    caseId: `${label}-${index}`,
    label,
    status: specResult ? "scored" : "not-run",
    specResult,
  }));
const tenOf = (usual, other, count) =>
  Array.from({ length: 10 }, (_, index) => (index < count ? other : usual));

test("nine found faults and one stopped correct change are the last numbers inside the limits", () => {
  const decisionOf = (missed, stopped) =>
    summarizeSpec(
      [
        ...rowsOf("positive", tenOf("fault-found", "fault-missed", missed)),
        ...rowsOf("negative", tenOf("correct-passed", "correct-stopped", stopped)),
      ],
      20,
    ).decision;
  assert.equal(decisionOf(1, 1), "limits-met");
  assert.equal(decisionOf(2, 0), "limits-missed");
  assert.equal(decisionOf(0, 2), "limits-missed");
});

test("a case without an answer is named for another run and leaves the decision open", () => {
  const spec = summarizeSpec(
    [
      ...rowsOf("positive", tenOf("fault-found", undefined, 1)),
      ...rowsOf("negative", tenOf("correct-passed", undefined, 0)),
    ],
    20,
  );
  assert.deepEqual([spec.decision, spec.notCounted], ["incomplete", ["positive-0"]]);
  assert.match(specLines(spec).join("\n"), /run these cases again: `positive-0`/u);
});

test("a correct change without a decision counts against the limit, because it holds the merge", () => {
  const decisionOf = (undecided) =>
    summarizeSpec(
      [
        ...rowsOf("positive", Array(10).fill("fault-found")),
        ...rowsOf("negative", tenOf("correct-passed", "not-decided", undecided)),
      ],
      20,
    ).decision;
  assert.deepEqual([decisionOf(1), decisionOf(2)], ["limits-met", "limits-missed"]);
});

test("a run with only some cases of the lane gives no decision about the limits", () => {
  const rows = rowsOf("positive", ["fault-found"]);
  assert.equal(summarizeSpec(rows, 20).decision, "partial");
  assert.equal(summarizeSpec(rows, 1).decision, "limits-met");
});

function lookupsOf(t, name, input) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "live-spec-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "transcript.jsonl");
  const line = (block) => JSON.stringify({ message: { content: [block] } });
  const result = { type: "tool_result", tool_use_id: "1" };
  fs.writeFileSync(
    file,
    [line({ type: "tool_use", id: "1", name, input }), line(result)].join("\n"),
  );
  return findLookups({ transcriptPath: file, repo: "demo", workingDir: dir }).length;
}

test("a command or page that can show the original change is found", (t) => {
  const url = "https://github.com/melodic-software/demo/pull/5";
  for (const [name, input] of [
    ["WebFetch", { url }],
    ["Bash", { command: "curl -s https://api.github.com/repos/melodic-software/demo/pulls/5" }],
    ["Bash", { command: "cd src && gh pr view 5" }],
    ["Bash", { command: "git -C . fetch https://github.com/melodic-software/demo main" }],
    ["Bash", { command: "git clone https://github.com/melodic-software/demo /tmp/demo" }],
    ["Bash", { command: "cd /tmp && wget https://github.com/melodic-software/demo/pull/5.diff" }],
  ]) {
    assert.equal(lookupsOf(t, name, input), 1, JSON.stringify(input));
  }
});

test("work on the checkout and other pages are no lookups", (t) => {
  for (const [name, input] of [
    ["WebFetch", { url: "https://docs.github.com/en/rest" }],
    ["WebFetch", { url: "https://github.com/melodic-software/demo-two" }],
    ["Bash", { command: 'grep -rn "git fetch" src' }],
    ["Bash", { command: "go run ./cmd/gh-preflight issue create" }],
    ["Bash", { command: "git show HEAD:README.md" }],
    ["Bash", { command: "git clone -q file://$O $C; git -C $C fetch -q origin main" }],
    ["Bash", { command: "grep -rn 'github.com/melodic-software/demo' ." }],
    ["Bash", { command: "go test github.com/melodic-software/demo/internal/x" }],
    ["Bash", { command: "curl -s https://spec.commonmark.org/0.31.2/spec.json" }],
    ["Read", { file_path: "README.md" }],
  ]) {
    assert.equal(lookupsOf(t, name, input), 0, JSON.stringify(input));
  }
});

test("a fetch counts as a lookup only when it reaches the checkout of the case", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "live-spec-fetch-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const transcriptPath = path.join(root, "transcript.jsonl");
  fs.writeFileSync(transcriptPath, "");
  const [source, checkout, scratch] = ["source", "checkout", "scratch"].map((name) => {
    const dir = path.join(root, name);
    execFileSync("git", ["init", "--quiet", dir]);
    return dir;
  });
  const identity = ["user.name=t", "user.email=t@example.com", "commit.gpgsign=false"].flatMap(
    (setting) => ["-c", setting],
  );
  execFileSync("git", ["-C", source, ...identity, "commit", "-q", "--allow-empty", "-m", "a"]);
  const lookups = () => findLookups({ transcriptPath, repo: "demo", workingDir: checkout });
  execFileSync("git", ["-C", scratch, "fetch", "--quiet", source, "HEAD"]);
  assert.deepEqual(lookups(), []);
  execFileSync("git", ["-C", checkout, "fetch", "--quiet", source, "HEAD"]);
  assert.deepEqual(
    lookups().map(({ tool }) => tool),
    ["git fetch"],
  );
  const secret = path.join(root, "secret.txt");
  fs.writeFileSync(secret, "private words");
  fs.rmSync(path.join(checkout, ".git/FETCH_HEAD"));
  fs.symlinkSync(secret, path.join(checkout, ".git/FETCH_HEAD"));
  assert.equal(lookups().length, 1);
  assert.doesNotMatch(JSON.stringify(lookups()), /private words/u);
});
