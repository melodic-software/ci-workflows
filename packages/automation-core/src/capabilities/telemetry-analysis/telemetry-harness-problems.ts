import { sanitizeTelemetryHarnessProblems, sha256Hex } from "#shared/telemetry/index.ts";

import type {
  TelemetryHarnessProblemGroup,
  TelemetryHarnessProblemsSummary,
  TelemetryRemediationRecommendation,
  TelemetrySampleExtended,
} from "./telemetry-summary-types.ts";

const MAX_TOP_HARNESS_PROBLEMS = 25;

function normalizeProblemFingerprintText(text: string): string {
  return text
    .toLowerCase()
    .replace(/\b[0-9a-f]{7,40}\b/gu, "<sha>")
    .replace(/\b\d+\b/gu, "<n>")
    .replace(/\s+/gu, " ")
    .trim();
}

export function aggregateHarnessProblems(
  samples: readonly TelemetrySampleExtended[],
): TelemetryHarnessProblemsSummary | undefined {
  let totalCount = 0;
  const affectedRunIds = new Set<string>();
  const byStage: Record<string, number> = {};
  const groups = new Map<string, { stageId: string; summary: string; runIds: Set<string> }>();

  for (const sample of samples) {
    const stageId = sample.stageId.trim() || "unknown";
    const problems = sanitizeTelemetryHarnessProblems(sample.harnessProblems) ?? [];
    const sampleCount = Math.max(sample.harnessProblemsCount ?? 0, problems.length);
    if (sampleCount <= 0) continue;
    totalCount += sampleCount;
    affectedRunIds.add(sample.runId);
    byStage[stageId] = (byStage[stageId] ?? 0) + sampleCount;
    for (const problem of problems) {
      const fp = sha256Hex(`${stageId}\0${normalizeProblemFingerprintText(problem)}`).slice(0, 16);
      const group = groups.get(fp) ?? { stageId, summary: problem, runIds: new Set<string>() };
      group.runIds.add(sample.runId);
      groups.set(fp, group);
    }
  }

  if (totalCount === 0) return undefined;
  const topProblems: TelemetryHarnessProblemGroup[] = [...groups.entries()]
    .map(([fingerprint, entry]) => ({
      fingerprint,
      stageId: entry.stageId,
      summary: entry.summary,
      count: entry.runIds.size,
    }))
    .sort(
      (a, b) =>
        b.count - a.count ||
        a.stageId.localeCompare(b.stageId) ||
        a.summary.localeCompare(b.summary),
    )
    .slice(0, MAX_TOP_HARNESS_PROBLEMS);

  return {
    totalCount,
    affectedRuns: affectedRunIds.size,
    byStage,
    topProblems,
  };
}

export function buildHarnessProblemRemediations(
  summary: TelemetryHarnessProblemsSummary | undefined,
): TelemetryRemediationRecommendation[] {
  if (summary === undefined || summary.affectedRuns < 2) {
    return [];
  }
  const items: TelemetryRemediationRecommendation[] = [];
  for (const group of summary.topProblems) {
    if (group.count < 2) continue;
    items.push({
      id: `rem-harness-problem-${group.fingerprint}`,
      stageId: group.stageId,
      remediationKind: "harness-fix",
      severity: group.count >= 5 ? "high" : "medium",
      triggerMetric: "harnessProblems",
      observedValue: group.count,
      thresholdValue: 2,
      summary:
        `Recurring harness problem on ${group.stageId} (${group.count} runs): ${group.summary}`.slice(
          0,
          300,
        ),
    });
    if (items.length >= 5) break;
  }
  return items;
}
