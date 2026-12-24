import {
  evaluateSemanticClassifierGate,
  validateSemanticClassifierOutput,
} from "#automation-core";
import {
  normalizeReviewedPath,
  validatePartitionReviewOutput,
} from "#automation-core/capabilities/pull-request-review";

const LINE_TOLERANCE = 10;
export const GRADERS = Object.freeze(["judge", "location"]);

function sameScore(value) {
  return Object.fromEntries(GRADERS.map((grader) => [grader, Number(value)]));
}

function matchesLocation(finding, { path, lineStart, lineEnd }) {
  return (
    normalizeReviewedPath(finding.path) === normalizeReviewedPath(path) &&
    finding.line >= lineStart - LINE_TOLERANCE &&
    finding.line <= lineEnd + LINE_TOLERANCE
  );
}

export function legFindings(legs) {
  return legs.flatMap((leg) => leg.structuredOutput?.findings ?? []);
}

function reviewLeg(lane, headSha, { legId, manifest, structuredOutput }) {
  const required = manifest.required_files_reviewed;
  const check = (data) =>
    validatePartitionReviewOutput({
      lane,
      partition: { partitionId: legId, requiredFilesReviewed: required },
      entry: { data: { ...structuredOutput, ...data } },
      headSha,
      expectedCoverageMode: manifest.coverage_mode,
    });
  const coverageAlone = check({ verdict: "pass", findings: [] });
  const verdictAlone = check({
    head_sha: headSha,
    coverage_mode: manifest.coverage_mode,
    files_reviewed: required,
  });
  return {
    blocked: verdictAlone.verdict !== "pass",
    coverageMiss: coverageAlone.ok ? [] : [coverageAlone.reason],
  };
}

function gradeReview({ lane, caseDef, legs, judgeMatches }) {
  const reviews = legs.map((leg) => reviewLeg(lane, caseDef.headSha, leg));
  const blocked = reviews.some((review) => review.blocked);
  const facts = {
    modelFailure: "",
    blocked,
    coverageMiss: reviews.flatMap((review) => review.coverageMiss),
    verdicts: legs.map((leg) => leg.structuredOutput.verdict),
    findings: legFindings(legs).length,
  };
  if (caseDef.label === "negative") {
    return { ...facts, scores: sameScore(!blocked) };
  }
  const judgeMatch = judgeMatches.some((match) => match.sameDefect);
  const locationMatch = legFindings(legs).some((finding) =>
    matchesLocation(finding, caseDef.defect),
  );
  const scores = { judge: Number(judgeMatch), location: Number(locationMatch) };
  return {
    ...facts,
    judgeMatch,
    locationMatch,
    scores,
    ...(caseDef.verdictAgreed && {
      defectBlocked: {
        judge: Number(judgeMatch && blocked),
        location: Number(locationMatch && blocked),
      },
    }),
  };
}

function gradeClassifier({ caseDef, legs }) {
  const params = { expectedHeadSha: caseDef.headSha };
  const [{ structuredOutput: rawOutput }] = legs;
  const validation = validateSemanticClassifierOutput({
    ...params,
    raw: rawOutput,
  });
  if (!validation.ok) {
    return missForBothLabels("schema-invalid", validation.reason);
  }
  const { axis, confidence, humanReviewRequired } = validation.verdict;
  const gate = evaluateSemanticClassifierGate({
    ...params,
    mode: "enforcing",
    rawOutput,
  });
  const flagged = gate.status === "hold";
  return {
    modelFailure: "",
    flagged,
    classifier: { axis, confidence, humanReviewRequired },
    scores: sameScore(flagged === (caseDef.label === "positive")),
  };
}

function missForBothLabels(failureClass, reason) {
  return { modelFailure: failureClass, reason, scores: sameScore(0) };
}

export function gradeRun({ lane, caseDef, legs, judgeMatches = [] }) {
  const failed = legs.find(({ failureClass }) => failureClass);
  if (lane === "merge-risk-classifier") {
    return failed
      ? missForBothLabels(failed.failureClass, failed.legId)
      : gradeClassifier({ caseDef, legs });
  }
  if (!failed) return gradeReview({ lane, caseDef, legs, judgeMatches });
  return {
    ...missForBothLabels(failed.failureClass, failed.legId),
    ...(caseDef.label === "positive" &&
      caseDef.verdictAgreed && { defectBlocked: sameScore(0) }),
  };
}
