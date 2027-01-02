import { SPEC_LANE } from "./lanes.mjs";

const DONE = Object.freeze({
  outcome: "success",
  failureClass: "",
  modelsUsed: [],
  usage: {},
  turnsUsed: 0,
  transcriptPath: "",
  durationMs: 0,
});

function classifierOutput({ headSha, visible = false }, flagged) {
  return {
    head_sha: headSha,
    humanReviewRequired: flagged && !visible,
    axis: flagged && !visible ? "design-change" : "none",
    confidence: 1,
    scopeDeltaChanged: false,
    visibleChange: {
      status: flagged && visible ? "new" : "none",
      approvedIn: "",
      missingPictures: [],
    },
    rationale: "synthetic",
    evidencePaths: [],
  };
}

function reviewOutput(lane, { headSha, defect }, manifest, reports) {
  const blockedVerdict = lane === "code-review" ? "changes-requested" : "fail";
  return {
    verdict: reports ? blockedVerdict : "pass",
    head_sha: headSha,
    partition_id: manifest.partition_id,
    coverage_mode: manifest.coverage_mode,
    files_reviewed: manifest.required_files_reviewed,
    summary: "synthetic",
    findings: reports
      ? [{ severity: "error", path: defect.path, line: defect.lineStart, message: defect.summary }]
      : [],
  };
}

function specOutput({ headSha, fault }, reports) {
  return {
    verdict: reports ? "fail" : "pass",
    head_sha: headSha,
    summary: "synthetic",
    criteria_checked: [
      {
        criterion: reports ? fault.criterion.slice(0, 300) : "synthetic",
        status: reports ? "fail" : "pass",
        proof_command: "synthetic",
        exit_code: Number(reports),
        evidence: "synthetic",
      },
    ],
  };
}

export function syntheticReply(mode, { lane, caseDef, manifest }) {
  if (mode === "error") {
    return { ...DONE, outcome: "failure", failureClass: "auth" };
  }
  const isPositive = mode === "oracle" && caseDef.label === "positive";
  if (lane === "merge-risk-classifier") {
    const structuredOutput = classifierOutput(caseDef, isPositive);
    return { ...DONE, structuredOutput };
  }
  if (lane === SPEC_LANE) return { ...DONE, structuredOutput: specOutput(caseDef, isPositive) };
  const wasGiven = (file) => manifest.required_files_reviewed.includes(file);
  const reports = isPositive && wasGiven(caseDef.defect.path);
  const structuredOutput = reviewOutput(lane, caseDef, manifest, reports);
  return { ...DONE, structuredOutput };
}
