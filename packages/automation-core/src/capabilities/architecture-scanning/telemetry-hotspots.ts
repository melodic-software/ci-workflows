import { isPlainObject } from "#shared/kernel/index.ts";
import { sanitizeInlineText } from "#shared/presentation/index.ts";

export interface TelemetryHotspot {
  readonly name: string;
  readonly kind: "workflow" | "stage" | "rework";
  readonly severity: "high" | "medium" | "low";
  readonly signal: string;
}

export interface TelemetryHotspotSummary {
  readonly available: boolean;
  readonly hotspots: readonly TelemetryHotspot[];
  readonly advisoryMarkdown: string;
}

const MAX_HOTSPOTS = 10;

function readNumber(
  obj: Readonly<Record<string, unknown>>,
  key: string,
): number | undefined {
  const val = obj[key];
  return typeof val === "number" && Number.isFinite(val) ? val : undefined;
}

function readString(
  obj: Readonly<Record<string, unknown>>,
  key: string,
): string | undefined {
  const val = obj[key];
  return typeof val === "string" && val.trim().length > 0
    ? sanitizeInlineText(val)
    : undefined;
}

function severityFromRatio(ratio: number): "high" | "medium" | "low" {
  if (ratio >= 0.25) return "high";
  if (ratio >= 0.1) return "medium";
  return "low";
}

function collectMetricHotspots(
  root: Readonly<Record<string, unknown>>,
  hotspots: TelemetryHotspot[],
): void {
  const rework = isPlainObject(root.rework) ? root.rework : undefined;
  const revertRate =
    (rework ? readNumber(rework, "revertRate") : undefined) ??
    readNumber(root, "revertRate");
  if (revertRate !== undefined && revertRate > 0.05) {
    hotspots.push({
      name: "rework-revert-rate",
      kind: "rework",
      severity: severityFromRatio(revertRate * 2),
      signal: `Post-merge revert rate ${(revertRate * 100).toFixed(1)}% indicates brittle cross-module contracts`,
    });
  }

  const avgUnblockRounds = rework
    ? (readNumber(rework, "averageUnblockRounds") ??
      readNumber(rework, "meanUnblockRounds"))
    : undefined;
  if (avgUnblockRounds !== undefined && avgUnblockRounds >= 1.5) {
    hotspots.push({
      name: "pr-unblock-churn",
      kind: "rework",
      severity: avgUnblockRounds >= 2.5 ? "high" : "medium",
      signal: `Mean PR unblock rounds ${avgUnblockRounds.toFixed(1)} points to coupling or uncovered review surfaces`,
    });
  }
}

function collectArrayHotspots(
  entries: unknown,
  kind: "workflow" | "stage",
  hotspots: TelemetryHotspot[],
): void {
  if (!Array.isArray(entries)) return;
  for (const item of entries) {
    if (!isPlainObject(item)) continue;
    const name =
      readString(item, "name") ??
      readString(item, "stage") ??
      readString(item, "workflow") ??
      readString(item, "id");
    if (name === undefined) continue;
    const failureRate =
      readNumber(item, "failureRate") ?? readNumber(item, "failRate");
    const failures =
      readNumber(item, "failureCount") ?? readNumber(item, "failures");
    const explicitSignal =
      readString(item, "signal") ?? readString(item, "summary");
    if (
      (failureRate !== undefined && failureRate >= 0.08) ||
      (failures !== undefined && failures >= 2) ||
      explicitSignal !== undefined
    ) {
      const ratePart =
        failureRate === undefined
          ? ""
          : `${(failureRate * 100).toFixed(0)}% failure rate`;
      const countPart =
        failures === undefined ? "" : `${failures} recent failures`;
      const metricPart = [ratePart, countPart].filter(Boolean).join(", ");
      const signal = explicitSignal ?? `${kind} "${name}" showed ${metricPart}`;
      hotspots.push({
        name,
        kind,
        severity:
          failureRate === undefined
            ? (failures ?? 0) >= 5
              ? "high"
              : "medium"
            : severityFromRatio(failureRate),
        signal: sanitizeInlineText(signal),
      });
    }
  }
}

function unavailable(advisoryMarkdown: string): TelemetryHotspotSummary {
  return { available: false, hotspots: [], advisoryMarkdown };
}

/**
 * Tolerantly parse an optional `telemetry-summary.v1.json` payload into
 * bounded advisory hotspot guidance, degrading cleanly when absent or invalid.
 */
export function extractTelemetryHotspots(
  rawTelemetrySummary: unknown,
): TelemetryHotspotSummary {
  let parsed: unknown =
    typeof rawTelemetrySummary === "string"
      ? rawTelemetrySummary.trim()
      : rawTelemetrySummary;
  if (parsed === undefined || parsed === null || parsed === "") {
    return unavailable(
      "No optional telemetry-summary.v1.json signal provided.",
    );
  }
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return unavailable(
        "Optional telemetry-summary.v1.json was malformed; degraded cleanly without hotspot signal.",
      );
    }
  }
  if (!isPlainObject(parsed)) {
    return unavailable(
      "Optional telemetry-summary.v1.json had unexpected shape; degraded cleanly.",
    );
  }

  const collected: TelemetryHotspot[] = [];
  collectMetricHotspots(parsed, collected);
  collectArrayHotspots(parsed.workflows, "workflow", collected);
  collectArrayHotspots(parsed.stages, "stage", collected);
  collectArrayHotspots(parsed.failingStages, "stage", collected);
  collectArrayHotspots(parsed.hotspots, "stage", collected);

  const bounded = collected.slice(0, MAX_HOTSPOTS);
  const advisoryMarkdown =
    bounded.length === 0
      ? "Optional telemetry-summary.v1.json loaded with zero elevated failure hotspots."
      : [
          "Optional telemetry hotspots (advisory prioritization signal only):",
          ...bounded.map(
            (item) => `- [${item.severity}] \`${item.name}\`: ${item.signal}`,
          ),
        ].join("\n");

  return {
    available: true,
    hotspots: bounded,
    advisoryMarkdown,
  };
}
