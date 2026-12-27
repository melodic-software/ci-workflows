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
  let affectedRuns = 0;
  const byStage: Record<string, number> = {};
  const groups = new Map<string, { stageId: string; summary: string; count: number }>();

  for (const sample of samples) {
    const stageId = sample.stageId.trim() || "unknown";
    const problems = sanitizeTelemetryHarnessProblems(sample.harnessProblems) ?? [];
    const sampleCount = Math.max(sample.harnessProblemsCount ?? 0, problems.length);
    if (sampleCount <= 0) continue;
    totalCount += sampleCount;
    affectedRuns += 1;
    byStage[stageId] = (byStage[stageId] ?? 0) + sampleCount;
    for (const problem of problems) {
      const fp = sha256Hex(`${stageId}\0${normalizeProblemFingerprintText(problem)}`).slice(0, 16);
      const prev = groups.get(fp);
      if (prev === undefined) {
        groups.set(fp, { stageId, summary: problem, count: 1 });
      } else {
        prev.count += 1;
      }
    }
  }

  if (totalCount === 0) return undefined;
  const topProblems: TelemetryHarnessProblemGroup[] = [...groups.entries()]
    .map(([fingerprint, entry]) => ({
      fingerprint,
      stageId: entry.stageId,
      summary: entry.summary,
      count: entry.count,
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
    affectedRuns,
    byStage,
    topProblems,
  };
}

export function buildHarnessProblemRemediations(
  summary: TelemetryHarnessProblemsSummary | undefined,
): TelemetryRemediationRecommendation[] {
  if (summary === undefined || summary.totalCount < 2) {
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
        `Recurring harness problem on ${group.stageId} (${group.count}x): ${group.summary}`.slice(
          0,
          300,
        ),
    });
    if (items.length >= 5) break;
  }
  return items;
}
