import {
  detectPolicySelfEdit,
  evaluateSemanticClassifierGate,
  scoreMergeRisk,
  validateSemanticClassifierOutput,
} from "#automation-core";

export function roundMetric(value) {
  return Math.round(value * 10000) / 10000;
}

export function computeEvalMetrics({
  truePositives,
  falsePositives,
  trueNegatives,
  falseNegatives,
  failureCount,
  thresholds,
}) {
  const casesEvaluated =
    truePositives + falsePositives + trueNegatives + falseNegatives;
  const recall =
    truePositives + falseNegatives > 0
      ? roundMetric(truePositives / (truePositives + falseNegatives))
      : 1;
  const precision =
    truePositives + falsePositives > 0
      ? roundMetric(truePositives / (truePositives + falsePositives))
      : 1;
  const f1 =
    precision + recall > 0
      ? roundMetric((2 * precision * recall) / (precision + recall))
      : 0;
  const baselinePass =
    failureCount === 0 &&
    recall >= thresholds.minRecall &&
    precision >= thresholds.minPrecision;

  return {
    casesEvaluated,
    recall,
    precision,
    f1,
    baselinePass,
  };
}

export function evaluateFixtureCases({ collections, verdictProvider }) {
  let truePositives = 0;
  let falsePositives = 0;
  let trueNegatives = 0;
  let falseNegatives = 0;
  let regexOnlyFalsePositives = 0;
  const failures = [];
  const byCategory = {
    reverts: { total: 0, passed: 0 },
    silentReverts: { total: 0, passed: 0 },
    cleanControls: { total: 0, passed: 0 },
  };

  for (const collection of collections) {
    const bucket = byCategory[collection.category];
    for (const item of collection.cases) {
      bucket.total += 1;
      const changedPaths = item.changedFiles.map((f) => f.filename);
      const selfEdit = detectPolicySelfEdit(changedPaths);
      const deterministic = scoreMergeRisk({ files: item.changedFiles });
      if (!item.expectedFlagged && deterministic.escalateToLlm) {
        regexOnlyFalsePositives += 1;
      }

      const rawOutput = verdictProvider.resolveVerdict(item);
      const validation = validateSemanticClassifierOutput({
        raw: rawOutput,
        expectedHeadSha: verdictProvider.expectedHeadSha,
      });
      if (!validation.ok) {
        if (item.expectedFlagged) {
          falseNegatives += 1;
        } else {
          falsePositives += 1;
        }
        failures.push({
          id: item.id,
          category: collection.category,
          expectedFlagged: item.expectedFlagged,
          predictedFlagged: !item.expectedFlagged,
          expectedPolicySelfEdit: item.expectedPolicySelfEdit,
          actualPolicySelfEdit: selfEdit.policySelfEdit,
          reason: `invalid or missing classifier verdict: ${validation.reason}`,
        });
        continue;
      }

      const gate = evaluateSemanticClassifierGate({
        mode: "enforcing",
        expectedHeadSha: verdictProvider.expectedHeadSha,
        rawOutput,
        policySelfEdit: selfEdit.policySelfEdit,
        breakGlassEligible: false,
      });

      const predictedFlagged = gate.status === "hold";
      const selfEditMatched =
        selfEdit.policySelfEdit === item.expectedPolicySelfEdit;

      if (item.expectedFlagged && predictedFlagged) {
        truePositives += 1;
      } else if (item.expectedFlagged) {
        falseNegatives += 1;
      } else if (predictedFlagged) {
        falsePositives += 1;
      } else {
        trueNegatives += 1;
      }

      if (predictedFlagged === item.expectedFlagged && selfEditMatched) {
        bucket.passed += 1;
      } else {
        failures.push({
          id: item.id,
          category: collection.category,
          expectedFlagged: item.expectedFlagged,
          predictedFlagged,
          expectedPolicySelfEdit: item.expectedPolicySelfEdit,
          actualPolicySelfEdit: selfEdit.policySelfEdit,
          reason: gate.reason,
        });
      }
    }
  }

  return {
    truePositives,
    falsePositives,
    trueNegatives,
    falseNegatives,
    regexOnlyFalsePositives,
    byCategory,
    failures,
  };
}
