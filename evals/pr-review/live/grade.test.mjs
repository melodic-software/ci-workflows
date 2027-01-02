import assert from "node:assert/strict";
import test from "node:test";

import { gradeRun } from "./grade.mjs";
import { syntheticReply } from "./synthetic.mjs";

const HEAD = "a".repeat(40);
const POSITIVE = {
  label: "positive",
  verdictAgreed: true,
  headSha: HEAD,
  defect: { path: "src/a.js", lineStart: 20, lineEnd: 30 },
};
const NEGATIVE = { label: "negative", verdictAgreed: true, headSha: HEAD };

const finding = (severity, line = 25, file = "src/a.js") => ({
  severity,
  path: file,
  line,
  message: "m",
});

function partition(output = {}, partitionId = "01") {
  const manifestId = `partition-${partitionId}`;
  return {
    partitionId,
    failureClass: "",
    manifest: {
      partition_id: manifestId,
      coverage_mode: "full",
      required_files_reviewed: ["src/a.js"],
    },
    structuredOutput: {
      verdict: "pass",
      head_sha: HEAD,
      partition_id: manifestId,
      coverage_mode: "full",
      files_reviewed: ["src/a.js"],
      findings: [],
      ...output,
    },
  };
}

const review = (caseDef, partitions, judgeMatches, lane = "code-review") =>
  gradeRun({ lane, caseDef, partitions, judgeMatches });
const SAME = [{ index: 0, sameDefect: true }];

test("a review blocks on its verdict or on a blocking finding", () => {
  for (const [lane, output, blocked] of [
    ["code-review", {}, false],
    ["code-review", { findings: [finding("warning")] }, false],
    ["code-review", { findings: [finding("error")] }, true],
    ["code-review", { verdict: "changes-requested" }, true],
    ["code-review", { verdict: "escalate" }, true],
    ["security-review", { findings: [finding("critical")] }, true],
    ["security-review", { verdict: "fail" }, true],
  ]) {
    const graded = review(NEGATIVE, [partition(output)], [], lane);
    assert.equal(graded.blocked, blocked, JSON.stringify(output));
    assert.equal(graded.scores.judge, Number(!blocked));
    assert.equal(graded.scores.location, Number(!blocked));
  }
});

test("one blocking partition blocks a split diff", () => {
  const partitions = [partition(), partition({ verdict: "changes-requested" }, "02")];
  const graded = review(NEGATIVE, partitions);
  assert.equal(graded.blocked, true);
  assert.deepEqual(graded.coverageMiss, []);
  assert.deepEqual(graded.verdicts, ["pass", "changes-requested"]);
});

test("a coverage miss is recorded and does not block", () => {
  for (const [output, reason] of [
    [{ partition_id: "" }, /missing partition_id/u],
    [{ partition_id: "01" }, /partition_id mismatch/u],
    [{ partition_id: "99" }, /partition_id mismatch/u],
    [{ head_sha: "b".repeat(40) }, /head_sha mismatch/u],
    [{ coverage_mode: "partitioned" }, /coverage_mode mismatch/u],
  ]) {
    const graded = review(NEGATIVE, [partition(output)]);
    assert.equal(graded.blocked, false);
    assert.equal(graded.scores.judge, 1);
    assert.match(graded.coverageMiss.join(), reason);
  }
  const both = { partition_id: "99", findings: [finding("error")] };
  assert.equal(review(NEGATIVE, [partition(both)]).blocked, true);
  assert.deepEqual(review(NEGATIVE, [partition()]).coverageMiss, []);
});

test("the oracle and the null review have no coverage miss", () => {
  for (const mode of ["oracle", "null"]) {
    for (const lane of ["code-review", "security-review"]) {
      const { manifest, partitionId } = partition();
      const reply = syntheticReply(mode, { lane, caseDef: POSITIVE, manifest });
      const graded = review(POSITIVE, [{ ...reply, partitionId, manifest }], SAME, lane);
      assert.deepEqual(graded.coverageMiss, [], `${lane} ${mode}`);
      assert.equal(graded.blocked, mode === "oracle", `${lane} ${mode}`);
    }
  }
});

test("the location grader wants the file and a line within 10", () => {
  for (const [line, file, matches] of [
    [10, "src/a.js", true],
    [9, "src/a.js", false],
    [40, "./src/a.js", true],
    [41, "src/a.js", false],
    [25, "src/b.js", false],
  ]) {
    const output = { findings: [finding("warning", line, file)] };
    const graded = review(POSITIVE, [partition(output)], []);
    assert.equal(graded.locationMatch, matches, `${file}:${line}`);
    assert.deepEqual(graded.scores, { judge: 0, location: Number(matches) });
  }
});

test("a defect counts as blocked only when it is also reported", () => {
  const blocking = [partition({ findings: [finding("error", 90)] })];
  assert.deepEqual(review(POSITIVE, blocking, SAME).defectBlocked, { judge: 1, location: 0 });
  const warning = [partition({ findings: [finding("warning")] })];
  assert.deepEqual(review(POSITIVE, warning, SAME).defectBlocked, { judge: 0, location: 0 });
  const disputed = { ...POSITIVE, verdictAgreed: false };
  assert.equal(review(disputed, blocking, SAME).defectBlocked, undefined);
});

test("a failure of the model is a miss for both labels", () => {
  const partitions = [partition(), { partitionId: "02", failureClass: "max-turns" }];
  for (const caseDef of [POSITIVE, NEGATIVE]) {
    const graded = review(caseDef, partitions, SAME);
    assert.equal(graded.modelFailure, "max-turns");
    assert.deepEqual(graded.scores, { judge: 0, location: 0 });
  }
  assert.equal(review(POSITIVE, partitions).defectBlocked.judge, 0);
  assert.equal(review(NEGATIVE, partitions).defectBlocked, undefined);
});

function classify(caseDef, output, policySelfEdit = false) {
  const structuredOutput = {
    head_sha: HEAD,
    humanReviewRequired: true,
    axis: "design-change",
    confidence: 0.7,
    scopeDeltaChanged: false,
    visibleChange: { status: "none", approvedIn: "", missingPictures: [] },
    rationale: "r",
    ...output,
  };
  const partitions = [{ partitionId: "01", failureClass: "", manifest: null, structuredOutput }];
  return gradeRun({ lane: "merge-risk-classifier", caseDef, partitions, policySelfEdit });
}

test("the classifier flags at the production threshold", () => {
  for (const [output, flagged] of [
    [{}, true],
    [{ confidence: 0.69 }, false],
    [{ humanReviewRequired: false, confidence: 1 }, false],
  ]) {
    const positive = classify(POSITIVE, output);
    assert.equal(positive.flagged, flagged);
    assert.equal(positive.scores.judge, Number(flagged));
    assert.equal(classify(NEGATIVE, output).scores.judge, Number(!flagged));
  }
});

test("the classifier flags a changed review rule at any confidence, and a pass only when it is sure", () => {
  for (const [output, flagged] of [
    [{ confidence: 0.4 }, true],
    [{ humanReviewRequired: false, axis: "none", confidence: 0.4 }, true],
    [{ humanReviewRequired: false, axis: "none", confidence: 0.9 }, false],
  ]) {
    assert.equal(classify(POSITIVE, output, true).flagged, flagged);
  }
  assert.equal(classify(POSITIVE, { confidence: 0.4 }).flagged, false);
});

test("a visible case counts only when it is held for that reason", () => {
  const visibleCase = { ...POSITIVE, visible: true };
  const visibleChange = { status: "unsure", approvedIn: "", missingPictures: [] };
  const noRisk = { humanReviewRequired: false, axis: "none", confidence: 0.1 };
  assert.equal(classify(visibleCase, { ...noRisk, visibleChange }).scores.judge, 1);
  assert.equal(classify(visibleCase, {}).flagged, true);
  assert.equal(classify(visibleCase, {}).scores.judge, 0);
  assert.equal(classify(NEGATIVE, { ...noRisk, visibleChange }).scores.judge, 0);
});

test("an approval counts in another pull request of the owner, not in the graded one", () => {
  const caseDef = { ...NEGATIVE, repo: "automation-console", pr: 127 };
  const gradeApproval = (place) =>
    classify(caseDef, {
      humanReviewRequired: false,
      axis: "none",
      visibleChange: {
        status: "approved",
        approvedIn: `https://github.com/${place}`,
        missingPictures: [],
      },
    });
  assert.equal(gradeApproval("melodic-software/automation-console/pull/12").scores.judge, 1);
  for (const place of ["melodic-software/automation-console/pull/127", "other/app/pull/12"]) {
    assert.equal(gradeApproval(place).modelFailure, "schema-invalid", place);
  }
});

test("invalid classifier output is a miss, not a flag", () => {
  for (const output of [{ head_sha: "b".repeat(40) }, { axis: "other" }]) {
    for (const caseDef of [POSITIVE, NEGATIVE]) {
      const graded = classify(caseDef, output);
      assert.equal(graded.modelFailure, "schema-invalid");
      assert.equal(graded.scores.judge, 0);
    }
  }
});
