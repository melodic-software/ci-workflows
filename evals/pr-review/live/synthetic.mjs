const DONE = Object.freeze({
  outcome: "success",
  failureClass: "",
  modelsUsed: [],
  usage: {},
  turnsUsed: 0,
  transcriptPath: "",
  durationMs: 0,
});

function classifierOutput(headSha, flagged) {
  return {
    head_sha: headSha,
    humanReviewRequired: flagged,
    axis: flagged ? "design-change" : "none",
    confidence: 1,
    scopeDeltaChanged: false,
    breakGlassApproved: false,
    rationale: "synthetic",
    evidencePaths: [],
  };
}

function reviewOutput(lane, { headSha, defect }, manifest, reports) {
  const blockedVerdict = lane === "code-review" ? "changes-requested" : "fail";
  return {
    verdict: reports ? blockedVerdict : "pass",
    head_sha: headSha,
    coverage_mode: manifest.coverage_mode,
    files_reviewed: manifest.required_files_reviewed,
    summary: "synthetic",
    findings: reports
      ? [
          {
            severity: "error",
            path: defect.path,
            line: defect.lineStart,
            message: defect.summary,
          },
        ]
      : [],
  };
}

/** Stands in for the model: right on every case, blind to every defect, or broken. */
export function syntheticReply(mode, { lane, caseDef, manifest }) {
  if (mode === "error") {
    return { ...DONE, outcome: "failure", failureClass: "auth" };
  }
  const isPositive = mode === "oracle" && caseDef.label === "positive";
  if (lane === "merge-risk-classifier") {
    const structuredOutput = classifierOutput(caseDef.headSha, isPositive);
    return { ...DONE, structuredOutput };
  }
  const wasGiven = (file) => manifest.required_files_reviewed.includes(file);
  const reports = isPositive && wasGiven(caseDef.defect.path);
  const structuredOutput = reviewOutput(lane, caseDef, manifest, reports);
  return { ...DONE, structuredOutput };
}
