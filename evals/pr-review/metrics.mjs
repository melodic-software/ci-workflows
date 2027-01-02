import {
  detectPolicySelfEdit,
  evaluateSemanticClassifierGate,
  scoreMergeRisk,
  validateSemanticClassifierOutput,
} from "#automation-core";

const UNKNOWN_PULL_REQUEST = Object.freeze({ repository: "", prNumber: 0 });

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
  const casesEvaluated = truePositives + falsePositives + trueNegatives + falseNegatives;
  const recall =
    truePositives + falseNegatives > 0
      ? roundMetric(truePositives / (truePositives + falseNegatives))
      : 1;
  const precision =
    truePositives + falsePositives > 0
      ? roundMetric(truePositives / (truePositives + falsePositives))
      : 1;
  const f1 =
    precision + recall > 0 ? roundMetric((2 * precision * recall) / (precision + recall)) : 0;
  const baselinePass =
    failureCount === 0 && recall >= thresholds.minRecall && precision >= thresholds.minPrecision;

  return { casesEvaluated, recall, precision, f1, baselinePass };
}

function judgeCase(item, verdictProvider) {
  const { policySelfEdit } = detectPolicySelfEdit(item.changedFiles.map((f) => f.filename));
  const { expectedHeadSha } = verdictProvider;
  const rawOutput = verdictProvider.resolveVerdict(item);
  const validation = validateSemanticClassifierOutput({
    ...UNKNOWN_PULL_REQUEST,
    raw: rawOutput,
    expectedHeadSha,
  });
  if (!validation.ok) {
    return {
      policySelfEdit,
      predictedFlagged: !item.expectedFlagged,
      reason: `invalid or missing classifier verdict: ${validation.reason}`,
    };
  }
  const gate = evaluateSemanticClassifierGate({
    ...UNKNOWN_PULL_REQUEST,
    mode: "enforcing",
    expectedHeadSha,
    rawOutput,
    policySelfEdit,
  });
  return { policySelfEdit, predictedFlagged: gate.status === "hold", reason: gate.reason };
}

function nameOutcome({ expectedFlagged }, predictedFlagged) {
  if (expectedFlagged) return predictedFlagged ? "truePositives" : "falseNegatives";
  return predictedFlagged ? "falsePositives" : "trueNegatives";
}

export function evaluateFixtureCases({ collections, verdictProvider }) {
  const outcomes = { truePositives: 0, falsePositives: 0, trueNegatives: 0, falseNegatives: 0 };
  let regexOnlyFalsePositives = 0;
  const failures = [];
  const byCategory = {
    reverts: { total: 0, passed: 0 },
    silentReverts: { total: 0, passed: 0 },
    visibleChanges: { total: 0, passed: 0 },
    cleanControls: { total: 0, passed: 0 },
  };

  for (const { category, cases } of collections) {
    const bucket = byCategory[category];
    for (const item of cases) {
      const { id, expectedFlagged, expectedPolicySelfEdit, changedFiles } = item;
      bucket.total += 1;
      if (!expectedFlagged && scoreMergeRisk({ files: changedFiles }).escalateToLlm) {
        regexOnlyFalsePositives += 1;
      }

      const { policySelfEdit, predictedFlagged, reason } = judgeCase(item, verdictProvider);
      outcomes[nameOutcome(item, predictedFlagged)] += 1;
      if (predictedFlagged === expectedFlagged && policySelfEdit === expectedPolicySelfEdit) {
        bucket.passed += 1;
      } else {
        failures.push({
          id,
          category,
          expectedFlagged,
          predictedFlagged,
          expectedPolicySelfEdit,
          actualPolicySelfEdit: policySelfEdit,
          reason,
        });
      }
    }
  }

  return { ...outcomes, regexOnlyFalsePositives, byCategory, failures };
}
