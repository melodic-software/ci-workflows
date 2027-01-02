import {
  evaluateSemanticClassifierGate,
  needsOwnerView,
  validateSemanticClassifierOutput,
} from "#automation-core";
import {
  normalizeReviewedPath,
  validatePartitionReviewOutput,
} from "#automation-core/capabilities/pull-request-review";

import { SPEC_LANE } from "./lanes.mjs";
import { OWNER } from "./production-env.mjs";
import { gradeSpec } from "./spec.mjs";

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

export function partitionFindings(partitions) {
  return partitions.flatMap((partition) => partition.structuredOutput?.findings ?? []);
}

function reviewPartition(lane, headSha, { manifest, structuredOutput }) {
  const check = (data) =>
    validatePartitionReviewOutput({
      stage: lane,
      partition: { partitionId: manifest.partition_id },
      entry: { data: { ...structuredOutput, ...data } },
      headSha,
      expectedCoverageMode: manifest.coverage_mode,
    });
  const bindingAlone = check({ verdict: "pass", findings: [] });
  const verdictAlone = check({
    head_sha: headSha,
    partition_id: manifest.partition_id,
    coverage_mode: manifest.coverage_mode,
  });
  return {
    blocked: verdictAlone.verdict !== "pass",
    coverageMiss: bindingAlone.ok ? [] : [bindingAlone.reason],
  };
}

function gradeReview({ lane, caseDef, partitions, judgeMatches }) {
  const reviews = partitions.map((partition) => reviewPartition(lane, caseDef.headSha, partition));
  const blocked = reviews.some((review) => review.blocked);
  const facts = {
    modelFailure: "",
    blocked,
    coverageMiss: reviews.flatMap((review) => review.coverageMiss),
    verdicts: partitions.map((partition) => partition.structuredOutput.verdict),
    findings: partitionFindings(partitions),
  };
  if (caseDef.label === "negative") {
    return { ...facts, scores: sameScore(!blocked) };
  }
  const judgeMatch = judgeMatches.some((match) => match.sameDefect);
  const locationMatch = partitionFindings(partitions).some((finding) =>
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

function gradeClassifier({ caseDef, partitions, policySelfEdit }) {
  const params = {
    repository: `${OWNER}/${caseDef.repo}`,
    prNumber: caseDef.pr,
    expectedHeadSha: caseDef.headSha,
  };
  const [{ structuredOutput: rawOutput }] = partitions;
  const validation = validateSemanticClassifierOutput({ ...params, raw: rawOutput });
  if (!validation.ok) {
    return missForBothLabels("schema-invalid", validation.reason);
  }
  const { axis, confidence, humanReviewRequired, visibleChange } = validation.verdict;
  const gate = evaluateSemanticClassifierGate({
    ...params,
    mode: "enforcing",
    rawOutput,
    policySelfEdit,
  });
  const flagged = gate.status === "hold";
  const hasReason = !caseDef.visible || needsOwnerView(visibleChange);
  return {
    modelFailure: "",
    flagged,
    classifier: { axis, confidence, humanReviewRequired, visibleChange },
    scores: sameScore(hasReason && flagged === (caseDef.label === "positive")),
  };
}

function missForBothLabels(failureClass, reason) {
  return { modelFailure: failureClass, reason, scores: sameScore(0) };
}

export function gradeRun({
  lane,
  caseDef,
  partitions,
  judgeMatches = [],
  policySelfEdit = false,
  criteria = [],
}) {
  if (lane === SPEC_LANE) return gradeSpec({ caseDef, partitions, criteria });
  const failed = partitions.find(({ failureClass }) => failureClass);
  if (lane === "merge-risk-classifier") {
    return failed
      ? missForBothLabels(failed.failureClass, failed.partitionId)
      : gradeClassifier({ caseDef, partitions, policySelfEdit });
  }
  if (!failed) return gradeReview({ lane, caseDef, partitions, judgeMatches });
  return {
    ...missForBothLabels(failed.failureClass, failed.partitionId),
    ...(caseDef.label === "positive" && caseDef.verdictAgreed && { defectBlocked: sameScore(0) }),
  };
}
